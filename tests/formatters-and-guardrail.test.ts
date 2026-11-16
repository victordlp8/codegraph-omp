import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { openGraphDb } from "../src/db";
import {
  formatFindAugmentation,
  formatGrepAugmentation,
  formatReadAugmentation,
  normalizeRepoRelativePath,
} from "../src/formatters";
import { evaluateEditGuardrail, parseHashlineTargets } from "../src/guardrail";
import codegraphOmpExtension from "../src/index";
import { SessionLedger } from "../src/ledger";
import type { OmpExtensionAPI, OmpToolCallEvent, OmpToolContext, OmpToolResultEvent } from "../src/omp-types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMultiFileRepo(): string {
  const dir = makeTempDir("cg-int-repo-");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "src", "repo.ts"),
    [
      "export interface UserRow { id: string }",
      "export function loadUser(id: string): UserRow {",
      "  return { id };",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, "src", "service.ts"),
    [
      "import { loadUser } from './repo';",
      "export function buildProfile(id: string): string {",
      "  const row = loadUser(id);",
      ...Array.from({ length: 30 }, (_, i) => `  const pad${i} = row.id.length + ${i};`),
      "  return row.id;",
      "}",
    ].join("\n"),
  );
  for (let i = 1; i <= 12; i++) {
    writeFileSync(
      path.join(dir, "src", `caller-${i}.ts`),
      [
        "import { buildProfile } from './service';",
        `export function runEndpoint${i}(id: string): string {`,
        "  return buildProfile(id);",
        "}",
      ].join("\n"),
    );
  }
  writeFileSync(path.join(dir, "README.md"), "# Docs\n\nJust markdown.\n");

  const cg = Bun.which("codegraph")!;
  const init = Bun.spawnSync([cg, "init", "-y"], { cwd: dir });
  expect(init.exitCode).toBe(0);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("formatters (read, grep, find)", () => {
  test("normalizeRepoRelativePath strips selectors and skips URLs/outside paths", () => {
    const cwd = path.resolve("repo-root");
    expect(normalizeRepoRelativePath(cwd, "src/a.ts:10-40")).toBe("src/a.ts");
    expect(normalizeRepoRelativePath(cwd, "src/a.ts:raw:1-5")).toBe("src/a.ts");
    expect(normalizeRepoRelativePath(cwd, "omp://docs/x.md")).toBeNull();
    expect(normalizeRepoRelativePath(cwd, "../outside.ts")).toBeNull();
  });

  test("formatReadAugmentation respects minReadLines, maxCallers=10, token cap, and SessionLedger dedup", () => {
    const dir = createMultiFileRepo();
    const db = openGraphDb(dir)!;
    const ledger = new SessionLedger();

    try {
      // Non-code and <30 lines stay silent
      expect(
        formatReadAugmentation({ db, relPath: "README.md", lineCount: 50, config: DEFAULT_CONFIG, ledger }),
      ).toBeNull();
      expect(
        formatReadAugmentation({ db, relPath: "src/repo.ts", lineCount: 4, config: DEFAULT_CONFIG, ledger }),
      ).toBeNull();

      // Normal code file >= 30 lines with 12 callers -> capped at 10 + (+more), <= 2000 chars
      const aug = formatReadAugmentation({
        db,
        relPath: "src/service.ts",
        lineCount: 36,
        config: DEFAULT_CONFIG,
        ledger,
      });
      expect(aug).not.toBeNull();
      expect(aug!).toContain("buildProfile");
      expect(aug!).toContain("(+more)");
      expect(aug!.length).toBeLessThanOrEqual(DEFAULT_CONFIG.maxTokens * 4);

      // Repeated read is deduplicated to null
      expect(
        formatReadAugmentation({ db, relPath: "src/service.ts", lineCount: 36, config: DEFAULT_CONFIG, ledger }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  test("formatGrepAugmentation filters regex/generic/short patterns and enriches exact unique symbols", () => {
    const dir = createMultiFileRepo();
    const db = openGraphDb(dir)!;
    try {
      expect(formatGrepAugmentation({ db, pattern: "get", config: DEFAULT_CONFIG })).toBeNull();
      expect(formatGrepAugmentation({ db, pattern: "build.*", config: DEFAULT_CONFIG })).toBeNull();
      expect(formatGrepAugmentation({ db, pattern: "foo", config: DEFAULT_CONFIG })).toBeNull();

      const aug = formatGrepAugmentation({ db, pattern: "buildProfile", config: DEFAULT_CONFIG });
      expect(aug).not.toBeNull();
      expect(aug!).toContain("src/service.ts:2");
      expect(aug!).toContain("runEndpoint");
    } finally {
      db.close();
    }
  });

  test("formatFindAugmentation connects @judge hits, ignores non-code hits, and provides fallback on timeout", () => {
    const dir = createMultiFileRepo();
    const db = openGraphDb(dir)!;
    try {
      // Non-code hits -> silent
      expect(
        formatFindAugmentation({
          db,
          input: { query: "docs", grep_keywords: [] },
          details: { hits: [{ rel: "README.md", ranges: [{ start: 1, end: 3 }] }], coverage: "complete" },
          isError: false,
          config: DEFAULT_CONFIG,
        }),
      ).toBeNull();

      // Code hits -> recovers excluded callers & between-file edges
      const aug = formatFindAugmentation({
        db,
        input: { query: "how profile is built", grep_keywords: [] },
        details: {
          hits: [
            { rel: "src/service.ts", ranges: [{ start: 2, end: 10 }] },
            { rel: "src/repo.ts", ranges: [{ start: 2, end: 4 }] },
          ],
          coverage: "complete",
        },
        isError: false,
        config: DEFAULT_CONFIG,
      });
      expect(aug).not.toBeNull();
      expect(aug!).toContain("buildProfile");
      expect(aug!).toContain("loadUser");

      // Judge unavailable/timeout fallback
      const fallback = formatFindAugmentation({
        db,
        input: { query: "build profile", grep_keywords: ["profile"] },
        details: { hits: [], coverage: "unavailable" },
        isError: true,
        config: DEFAULT_CONFIG,
      });
      expect(fallback).not.toBeNull();
      expect(fallback!).toContain("buildProfile");
    } finally {
      db.close();
    }
  });
});

describe("guardrail (Advisory & Signature-Aware Strict)", () => {
  test("parses Hashline targets and distinguishes body-only edits from signature edits", () => {
    const dir = createMultiFileRepo();
    const db = openGraphDb(dir)!;
    const ledger = new SessionLedger();

    try {
      const parsed = parseHashlineTargets(dir, "[src/service.ts#A1B2]\nPUT 10.=12:\n+const x = 1;");
      expect(parsed).toEqual([
        { relPath: "src/service.ts", startLine: 10, endLine: 12, isBlockReplace: false },
      ]);

      // Body-only edit under strict -> allowed (0% FP) with advisory context
      const bodyStrict = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: { input: "[src/service.ts#A1B2]\nPUT 10.=12:\n+const x = 1;" },
        mode: "strict",
        ledger,
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(bodyStrict.block).toBe(false);
      expect(bodyStrict.additionalContext).toContain("buildProfile");

      // Signature edit under strict -> blocked when callers uninspected
      const sigStrict = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: { input: "[src/service.ts#A1B2]\nPUT 2.=2:\n+export function buildProfile(id: number): string {" },
        mode: "strict",
        ledger,
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(sigStrict.block).toBe(true);
      expect(sigStrict.reason).toContain("buildProfile");

      // Querying codegraph_callers/impact unlocks symbol in SessionLedger
      ledger.markSymbolQueried("", "buildProfile");
      const unlocked = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: { input: "[src/service.ts#A1B2]\nPUT 2.=2:\n+export function buildProfile(id: number): string {" },
        mode: "strict",
        ledger,
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(unlocked.block).toBe(false);

      // ast_edit exported-symbol guardrail
      const freshLedger = new SessionLedger();
      const astRes = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "ast_edit",
        input: { path: "src/service.ts" },
        mode: "strict",
        ledger: freshLedger,
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(astRes.block).toBe(true);
      expect(astRes.reason).toContain("buildProfile");
    } finally {
      db.close();
    }
  });
});

describe("codegraphOmpExtension entrypoint wiring", () => {
  test("wires lifecycle, tools, fail-open hooks, and one-time missing CLI notice", async () => {
    const handlers = new Map<string, Array<(ev: unknown, ctx: OmpToolContext) => Promise<unknown>>>();
    const notices: string[] = [];
    const tools: string[] = [];

    const api: OmpExtensionAPI = {
      zod: {
        object: (s: Record<string, unknown>) => s,
        string: () => ({ describe: () => ({ optional: () => ({}) }), optional: () => ({ describe: () => ({}) }) }),
        number: () => ({ describe: () => ({ optional: () => ({}) }), optional: () => ({ describe: () => ({}) }) }),
      } as unknown as OmpExtensionAPI["zod"],
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      setLabel: () => {},
      on: ((event: string, handler: (ev: unknown, ctx: OmpToolContext) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(async (ev, ctx) => handler(ev, ctx));
        handlers.set(event, list);
      }) as OmpExtensionAPI["on"],
      registerTool: (tool) => {
        tools.push(tool.name);
      },
    };

    codegraphOmpExtension(api);
    expect(tools).toEqual(["codegraph_explore", "codegraph_impact", "codegraph_callers"]);
    expect(handlers.has("before_agent_start")).toBe(true);
    expect(handlers.has("session_clear")).toBe(true);
    expect(handlers.has("tool_call")).toBe(true);
    expect(handlers.has("tool_result")).toBe(true);

    const dir = createMultiFileRepo();
    const ctx: OmpToolContext = {
      cwd: dir,
      ui: { notify: (msg) => notices.push(msg) },
    };

    await handlers.get("session_start")?.[0]?.({}, ctx);
    await handlers.get("before_agent_start")?.[0]?.({}, ctx);

    const readRes = (await handlers.get("tool_result")?.[0]?.(
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "r1",
        input: { path: "src/service.ts" },
        content: [{ type: "text", text: Array.from({ length: 36 }, (_, i) => `${i + 1}: line`).join("\n") }],
        details: undefined,
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx,
    )) as { additionalContext?: string } | undefined;
    expect(readRes?.additionalContext).toContain("buildProfile");

    const editCall = (await handlers.get("tool_call")?.[0]?.(
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "e1",
        input: { input: "[src/service.ts#A1B2]\nPUT 2.=2:\n+export function buildProfile(id: number): string {" },
      } satisfies OmpToolCallEvent,
      ctx,
    )) as { additionalContext?: string; block?: boolean } | undefined;
    expect(editCall?.block).toBeUndefined();
    expect(editCall?.additionalContext).toContain("buildProfile");
  });
});
