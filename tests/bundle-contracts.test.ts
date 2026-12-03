import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { OmpExtensionAPI, OmpToolCallEvent, OmpToolContext, OmpToolResultEvent } from "../src/omp-types";
import { createOmpHarness } from "./harness";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}


afterEach(() => {
  delete process.env.CODEGRAPH_OMP_BIN;
  delete process.env.CODEGRAPH_OMP_GUARDRAIL;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("dist/index.js compiled bundle contracts", () => {
  test("auto-inits on >=5 code files, syncs external edits, blocks Strict until codegraph_callers unlocks, and keeps tools essential", async () => {
    const distPath = path.resolve("dist/index.js");
    expect(existsSync(distPath)).toBe(true);
    // Exception: intentionally loads the built dist/index.js bundle artifact at runtime.
    const mod = (await import(distPath)) as { default: (pi: OmpExtensionAPI) => void };
    const dir = makeTempDir("cg-bundle-strict-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      path.join(dir, "src", "core.ts"),
      [
        "export function computeTax(amount: number): number {",
        ...Array.from({ length: 30 }, (_, i) => `  const step${i} = amount + ${i};`),
        "  return amount * 0.21;",
        "}",
      ].join("\n"),
    );
    for (let i = 1; i <= 4; i++) {
      writeFileSync(
        path.join(dir, "src", `consumer-${i}.ts`),
        `import { computeTax } from './core';\nexport const tax${i} = computeTax(${i * 10});\n`,
      );
    }

    process.env.CODEGRAPH_OMP_GUARDRAIL = "strict";
    const { api, tools, notices, emit } = createOmpHarness();
    mod.default(api);

    expect(Array.from(tools.keys())).toEqual([
      "codegraph_explore",
      "codegraph_impact",
      "codegraph_callers",
    ]);
    for (const tool of tools.values()) {
      expect(tool.loadMode).toBe("essential");
    }

    const ctx: OmpToolContext = { cwd: dir, ui: { notify: (m) => notices.push(m) } };
    await emit("session_start", {}, ctx);
    try {
    await emit("before_agent_start", {}, ctx);

    // Cold auto-init happened automatically (>=5 files)
    expect(existsSync(path.join(dir, ".codegraph", "codegraph.db"))).toBe(true);

    // External edit adds a new symbol; next before_agent_start syncs it blocking
    writeFileSync(
      path.join(dir, "src", "consumer-4.ts"),
      "import { computeTax } from './core';\nexport const tax4 = computeTax(40);\nexport function externalAddedSymbol(): number { return 1; }\n",
    );
    const bumped = new Date(Date.now() + 5000);
    utimesSync(path.join(dir, "src", "consumer-4.ts"), bumped, bumped);
    await emit("before_agent_start", {}, ctx);

    // Verify synced symbol via essential codegraph_callers
    const extRes = await tools.get("codegraph_callers")!.execute("c0", { symbol: "externalAddedSymbol" }, undefined, undefined, ctx);
    expect(extRes.content[0]?.text).toContain("src/consumer-4.ts");

    // Read core.ts -> triggers Structural Augmentation via additionalContext
    const readOut = (await emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "r1",
        input: { path: "src/core.ts" },
        content: [{ type: "text", text: Array.from({ length: 34 }, (_, i) => `${i + 1}: line`).join("\n") }],
        details: undefined,
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx,
    )) as { additionalContext?: string; content?: unknown } | undefined;
    expect(readOut?.additionalContext).toContain("computeTax");
    expect(readOut?.content).toBeUndefined();

    // Grep computeTax -> triggers Structural Augmentation via additionalContext
    const grepOut = (await emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "grep",
        toolCallId: "g1",
        input: { pattern: "computeTax" },
        content: [{ type: "text", text: "src/core.ts:1: export function computeTax" }],
        details: undefined,
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx,
    )) as { additionalContext?: string; content?: unknown } | undefined;
    expect(grepOut?.additionalContext).toContain("computeTax");
    expect(grepOut?.additionalContext).toContain("consumer-1.ts");
    expect(grepOut?.content).toBeUndefined();

    // Find computeTax -> triggers Structural Augmentation via additionalContext
    const findOut = (await emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "find",
        toolCallId: "f1",
        input: { query: "computeTax" },
        content: [{ type: "text", text: "src/core.ts:1-4 0.9 computeTax" }],
        details: {
          coverage: "complete",
          hits: [
            { rel: "src/core.ts", ranges: [{ start: 1, end: 4 }] },
            { rel: "src/consumer-1.ts", ranges: [{ start: 1, end: 5 }] },
          ],
        },
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx,
    )) as { additionalContext?: string; content?: unknown } | undefined;
    expect(findOut?.additionalContext).toContain("computeTax");
    expect(findOut?.additionalContext).toContain("consumer-1.ts");
    expect(findOut?.content).toBeUndefined();

    // Strict blocks signature edit before callers are inspected
    const blocked = (await emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "e1",
        input: { input: "[src/core.ts#A1B2]\nPUT 1.=1:\n+export function computeTax(amount: number, rate: number): number {" },
      } satisfies OmpToolCallEvent,
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);

    // Calling codegraph_callers on computeTax unlocks Strict mode cleanly
    const callersOut = await tools.get("codegraph_callers")!.execute("c1", { symbol: "computeTax" }, undefined, undefined, ctx);
    expect(callersOut.content[0]?.text).toContain("consumer-1.ts");

    const unblocked = (await emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "e2",
        input: { input: "[src/core.ts#A1B2]\nPUT 1.=1:\n+export function computeTax(amount: number, rate: number): number {" },
      } satisfies OmpToolCallEvent,
      ctx,
    )) as { block?: boolean } | undefined;
    expect(unblocked?.block).not.toBe(true);
    } finally {
      await emit("session_shutdown", {}, ctx);
    }
  });

  test("Graceful Degradation on Markdown-only repo and one-time notice fail-open when CLI missing", async () => {
    const distPath = path.resolve("dist/index.js");
    const mod = (await import(distPath)) as { default: (pi: OmpExtensionAPI) => void };

    // 1. Markdown-only repo -> does NOT create .codegraph/ and emits zero augmentation
    const docsDir = makeTempDir("cg-bundle-docs-");
    writeFileSync(path.join(docsDir, "README.md"), "# Notes\n");
    writeFileSync(path.join(docsDir, "GUIDE.md"), "# Guide\n");

    const h1 = createOmpHarness();
    mod.default(h1.api);
    const ctx1: OmpToolContext = { cwd: docsDir, ui: { notify: (m) => h1.notices.push(m) } };
    await h1.emit("session_start", {}, ctx1);
    await h1.emit("before_agent_start", {}, ctx1);
    expect(existsSync(path.join(docsDir, ".codegraph"))).toBe(false);

    const readDoc = await h1.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "r1",
        input: { path: "README.md" },
        content: [{ type: "text", text: "# Notes\n" }],
        details: undefined,
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx1,
    );
    expect(readDoc).toBeUndefined();

    // 2. Missing CLI -> single notice per session, fail-open on all turns & tools
    process.env.CODEGRAPH_OMP_BIN = path.join(docsDir, "missing-codegraph-bin");
    const h2 = createOmpHarness();
    mod.default(h2.api);
    const ctx2: OmpToolContext = { cwd: docsDir, ui: { notify: (m) => h2.notices.push(m) } };
    await h2.emit("session_start", {}, ctx2);
    await h2.emit("before_agent_start", {}, ctx2);
    await h2.emit("before_agent_start", {}, ctx2);
    expect(h2.notices.length).toBe(1);

    const missingToolRes = await h2.tools.get("codegraph_explore")!.execute("e1", { query: "test" }, undefined, undefined, ctx2);
    expect(missingToolRes.content[0]?.text).toContain("inactive");
  });
});
