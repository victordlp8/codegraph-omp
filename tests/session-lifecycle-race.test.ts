import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dbModule from "../src/db";
import codegraphOmpExtension from "../src/index";
import type { OmpExtensionAPI, OmpToolContext } from "../src/omp-types";
import * as syncModule from "../src/sync";

function createMockPi() {
  const handlers = new Map<string, Array<(event: unknown, ctx: OmpToolContext) => unknown>>();
  const warnings: string[] = [];
  const infos: string[] = [];

  const pi = {
    setLabel: () => {},
    registerTool: () => {},
    zod: new Proxy(
      {},
      {
        get: () => {
          const chain = (): unknown =>
            new Proxy(() => chain(), {
              get: () => () => chain(),
            });
          return chain;
        },
      },
    ),
    on: (event: string, handler: (event: unknown, ctx: OmpToolContext) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    logger: {
      info: (msg: string) => infos.push(msg),
      warn: (msg: string) => warnings.push(msg),
      error: () => {},
      debug: () => {},
    },
  } as unknown as OmpExtensionAPI;

  const emit = async (eventName: string, event: unknown, ctx: OmpToolContext) => {
    const list = handlers.get(eventName) ?? [];
    let lastResult: unknown;
    for (const handler of list) {
      lastResult = await handler(event, ctx);
    }
    return lastResult;
  };

  return { pi, emit, warnings, infos };
}

describe("before_agent_start timeout and session lifecycle race", () => {
  const tempDirs: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];
  const origSetTimeout = globalThis.setTimeout;

  afterEach(() => {
    globalThis.setTimeout = origSetTimeout;
    for (const s of spies.splice(0)) s.mockRestore();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stale before_agent_start run() mutates workspaceActive after budget timeout + session_shutdown", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cg-race-"));
    tempDirs.push(cwd);

    const deferredSync = Promise.withResolvers<syncModule.SyncOutcome>();
    spies.push(
      spyOn(syncModule, "resolveCodeGraphCli").mockResolvedValue({
        kind: "available",
        command: "codegraph",
        version: "1.0.0",
      }),
    );
    spies.push(
      spyOn(syncModule, "createSyncCoordinator").mockReturnValue({
        awaitPreRequestSync: () => deferredSync.promise,
        schedulePostEditSync: () => {},
        dispose: () => {},
      } as unknown as syncModule.SyncCoordinator),
    );
    const withActiveSpy = spyOn(
      { withActive: () => undefined },
      "withActive",
    );
    spies.push(
      spyOn(dbModule, "createGraphDbStore").mockReturnValue({
        hasActiveNodes: () => false,
        withActive: withActiveSpy,
        closeAll: () => {},
      } as unknown as dbModule.GraphDbStore),
    );
    spies.push(withActiveSpy);

    // Accelerate the 25_000ms handler budget timer to 10ms
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const effectiveDelay = delay === 25_000 ? 10 : delay;
      return origSetTimeout(fn, effectiveDelay, ...args);
    }) as typeof setTimeout;

    const { pi, emit, warnings } = createMockPi();
    codegraphOmpExtension(pi);

    const ctx: OmpToolContext = { cwd };
    await emit("session_start", {}, ctx);

    // before_agent_start hits the 10ms (accelerated 25s) budget and returns fail-open
    await emit("before_agent_start", {}, ctx);
    expect(warnings.some((w) => w.includes("exceeded 25000ms budget"))).toBe(true);

    // Session shuts down while the old run() is still in-flight
    await emit("session_shutdown", {}, ctx);

    // Now the stale run() resolves with "synced"
    deferredSync.resolve({ kind: "synced", durationMs: 50 });
    const tick = Promise.withResolvers<void>();
    origSetTimeout(tick.resolve, 10);
    await tick.promise;

    // Trigger tool_call(edit) to observe whether workspaceActive was mutated to true
    await emit("tool_call", { toolName: "edit", input: { path: "foo.ts" } }, ctx);
    expect(withActiveSpy).not.toHaveBeenCalled();
  });

  test("stale before_agent_start run() does not mutate workspaceActive after budget timeout + session_switch", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cg-race-switch-"));
    tempDirs.push(cwd);

    const deferredSync = Promise.withResolvers<syncModule.SyncOutcome>();
    let cliAvailable = true;
    spies.push(
      spyOn(syncModule, "resolveCodeGraphCli").mockImplementation(async () =>
        cliAvailable
          ? { kind: "available", command: "codegraph", version: "1.0.0" }
          : { kind: "missing", reason: "missing" },
      ),
    );
    spies.push(
      spyOn(syncModule, "createSyncCoordinator").mockReturnValue({
        awaitPreRequestSync: () => deferredSync.promise,
        schedulePostEditSync: () => {},
        dispose: () => {},
      } as unknown as syncModule.SyncCoordinator),
    );
    const withActiveSpy = spyOn({ withActive: () => undefined }, "withActive");
    spies.push(
      spyOn(dbModule, "createGraphDbStore").mockReturnValue({
        hasActiveNodes: () => false,
        withActive: withActiveSpy,
        closeAll: () => {},
      } as unknown as dbModule.GraphDbStore),
    );
    spies.push(withActiveSpy);

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const effectiveDelay = delay === 25_000 ? 10 : delay;
      return origSetTimeout(fn, effectiveDelay, ...args);
    }) as typeof setTimeout;

    const { pi, emit, warnings } = createMockPi();
    codegraphOmpExtension(pi);

    const ctx: OmpToolContext = { cwd };
    await emit("session_start", {}, ctx);
    await emit("before_agent_start", {}, ctx);
    expect(warnings.some((w) => w.includes("exceeded 25000ms budget"))).toBe(true);

    // Switch to a session where CLI is unavailable (workspaceActive must stay false)
    cliAvailable = false;
    await emit("session_switch", {}, ctx);

    // Stale run() from previous session resolves with "synced"
    deferredSync.resolve({ kind: "synced", durationMs: 50 });
    const tick = Promise.withResolvers<void>();
    origSetTimeout(tick.resolve, 10);
    await tick.promise;

    await emit("tool_call", { toolName: "edit", input: { path: "foo.ts" } }, ctx);
    expect(withActiveSpy).not.toHaveBeenCalled();
  });

  test("successful normal sync activates workspace without budget warning", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cg-normal-sync-"));
    tempDirs.push(cwd);

    spies.push(
      spyOn(syncModule, "resolveCodeGraphCli").mockResolvedValue({
        kind: "available",
        command: "codegraph",
        version: "1.0.0",
      }),
    );
    spies.push(
      spyOn(syncModule, "createSyncCoordinator").mockReturnValue({
        awaitPreRequestSync: async () => ({ kind: "synced", durationMs: 5 }),
        schedulePostEditSync: () => {},
        dispose: () => {},
      } as unknown as syncModule.SyncCoordinator),
    );
    const withActiveSpy = spyOn({ withActive: () => undefined }, "withActive");
    spies.push(
      spyOn(dbModule, "createGraphDbStore").mockReturnValue({
        hasActiveNodes: () => false,
        withActive: withActiveSpy,
        closeAll: () => {},
      } as unknown as dbModule.GraphDbStore),
    );
    spies.push(withActiveSpy);

    const { pi, emit, warnings } = createMockPi();
    codegraphOmpExtension(pi);

    const ctx: OmpToolContext = { cwd };
    await emit("session_start", {}, ctx);
    await emit("before_agent_start", {}, ctx);

    expect(warnings.some((w) => w.includes("exceeded 25000ms budget"))).toBe(false);
    await emit("tool_call", { toolName: "edit", input: { path: "foo.ts" } }, ctx);
    expect(withActiveSpy).toHaveBeenCalledTimes(1);
  });

  test("timeout during CLI resolution in before_agent_start does not mutate state or notify after budget", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cg-cli-timeout-"));
    tempDirs.push(cwd);

    const deferredCli = Promise.withResolvers<syncModule.CliResolution>();
    spies.push(
      spyOn(syncModule, "resolveCodeGraphCli").mockImplementation(() => deferredCli.promise),
    );

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const effectiveDelay = delay === 25_000 ? 10 : delay;
      return origSetTimeout(fn, effectiveDelay, ...args);
    }) as typeof setTimeout;

    const { pi, emit, warnings, infos } = createMockPi();
    codegraphOmpExtension(pi);

    const ctx: OmpToolContext = { cwd };
    // Trigger before_agent_start directly while cliChecked is false
    await emit("before_agent_start", {}, ctx);
    expect(warnings.some((w) => w.includes("exceeded 25000ms budget"))).toBe(true);

    // Late CLI resolution settles as unavailable
    deferredCli.resolve({ kind: "missing", reason: "missing" });
    const tick = Promise.withResolvers<void>();
    origSetTimeout(tick.resolve, 10);
    await tick.promise;

    expect(infos.some((m) => m.includes("codegraph-omp inactive"))).toBe(false);
  });

  test("late timeout from older concurrent before_agent_start does not overwrite newer successful sync", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cg-concurrent-"));
    tempDirs.push(cwd);

    const deferredSync1 = Promise.withResolvers<syncModule.SyncOutcome>();
    let syncCall = 0;
    spies.push(
      spyOn(syncModule, "resolveCodeGraphCli").mockResolvedValue({
        kind: "available",
        command: "codegraph",
        version: "1.0.0",
      }),
    );
    spies.push(
      spyOn(syncModule, "createSyncCoordinator").mockReturnValue({
        awaitPreRequestSync: async () => {
          syncCall++;
          if (syncCall === 1) return deferredSync1.promise;
          return { kind: "synced", durationMs: 5 };
        },
        schedulePostEditSync: () => {},
        dispose: () => {},
      } as unknown as syncModule.SyncCoordinator),
    );
    const withActiveSpy = spyOn({ withActive: () => undefined }, "withActive");
    spies.push(
      spyOn(dbModule, "createGraphDbStore").mockReturnValue({
        hasActiveNodes: () => false,
        withActive: withActiveSpy,
        closeAll: () => {},
      } as unknown as dbModule.GraphDbStore),
    );
    spies.push(withActiveSpy);

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const effectiveDelay = delay === 25_000 ? 15 : delay;
      return origSetTimeout(fn, effectiveDelay, ...args);
    }) as typeof setTimeout;

    const { pi, emit } = createMockPi();
    codegraphOmpExtension(pi);

    const ctx: OmpToolContext = { cwd };
    await emit("session_start", {}, ctx);

    // Start older before_agent_start (#1) which stalls on deferredSync1
    const p1 = emit("before_agent_start", {}, ctx);
    // Start newer before_agent_start (#2) which succeeds immediately
    await emit("before_agent_start", {}, ctx);
    // Wait for #1 to hit its 15ms budget timeout
    await p1;
    deferredSync1.resolve({ kind: "skipped", reason: "not-initialized" });

    // workspaceActive must remain true from #2
    await emit("tool_call", { toolName: "edit", input: { path: "foo.ts" } }, ctx);
    expect(withActiveSpy).toHaveBeenCalledTimes(1);
  });
});
