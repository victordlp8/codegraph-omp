import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { openGraphDb } from "../src/db";
import {
  countLinesFast,
  formatEdgeList,
  formatFindAugmentation,
  formatGrepAugmentation,
  formatReadAugmentation,
  normalizeRepoRelativePath,
} from "../src/formatters";
import { evaluateEditGuardrail, parseHashlineTargets, parseReplaceTargets } from "../src/guardrail";
import codegraphOmpExtension from "../src/index";
import { SessionLedger } from "../src/ledger";
import type { OmpToolCallEvent, OmpToolContext, OmpToolResultEvent } from "../src/omp-types";
import { createOmpHarness } from "./harness";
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
  test("countLinesFast matches newline counts and formatEdgeList formats [dyn] and overflow cleanly", () => {
    expect(countLinesFast("")).toBe(0);
    expect(countLinesFast("single")).toBe(1);
    expect(countLinesFast("a\nb\r\nc")).toBe(3);
    expect(
      formatEdgeList(
        [
          { nodeId: "1", name: "a", kind: "function", edgeKind: "calls", filePath: "src/a.ts", line: 10, provenance: "ast" },
          { nodeId: "2", name: "b", kind: "function", edgeKind: "calls", filePath: "src/b.ts", line: 20, provenance: "heuristic" },
        ],
        1,
        true,
      ),
    ).toBe("a@src/a.ts:10 (+1 more)");
    expect(
      formatEdgeList(
        [{ nodeId: "2", name: "b", kind: "function", edgeKind: "calls", filePath: "src/b.ts", line: 20, provenance: "heuristic" }],
        2,
      ),
    ).toBe("b@src/b.ts:20[dyn]");
  });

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

  test("formatFindAugmentation inspects all disjoint ranges, deduplicates callers, and respects limits", () => {
    const dir = createMultiFileRepo();
    const db = openGraphDb(dir)!;
    try {
      // Disjoint ranges: first range has no callers, second range has external caller (loadUser -> buildProfile)
      const disjoint = formatFindAugmentation({
        db,
        input: { query: "loadUser", grep_keywords: [] },
        details: {
          hits: [
            {
              rel: "src/repo.ts",
              ranges: [
                { start: 1, end: 1 },
                { start: 2, end: 4 },
              ],
            },
          ],
          coverage: "complete",
        },
        isError: false,
        config: DEFAULT_CONFIG,
      });
      expect(disjoint).not.toBeNull();
      expect(disjoint!).toContain("callers of loadUser");
      expect(disjoint!).toContain("buildProfile");

      // Overlapping ranges -> deduplicated (loadUser appears once)
      const overlap = formatFindAugmentation({
        db,
        input: { query: "loadUser", grep_keywords: [] },
        details: {
          hits: [
            {
              rel: "src/repo.ts",
              ranges: [
                { start: 2, end: 4 },
                { start: 3, end: 4 },
              ],
            },
          ],
          coverage: "complete",
        },
        isError: false,
        config: DEFAULT_CONFIG,
      });
      expect(overlap).not.toBeNull();
      const loadUserMatches = overlap!.match(/callers of loadUser/g) ?? [];
      expect(loadUserMatches.length).toBe(1);

      // Respects maxCallers limit
      const limited = formatFindAugmentation({
        db,
        input: { query: "buildProfile", grep_keywords: [] },
        details: {
          hits: [{ rel: "src/service.ts", ranges: [{ start: 2, end: 10 }] }],
          coverage: "complete",
        },
        isError: false,
        config: { ...DEFAULT_CONFIG, maxCallers: 2 },
      });
      expect(limited).not.toBeNull();
      expect(limited!).toContain("(+more)");

      // Large input with many ranges -> bounded work, no crash/hang, output capped
      const manyRanges = Array.from({ length: 50 }, (_, i) => ({ start: i + 1, end: i + 1 }));
      const large = formatFindAugmentation({
        db,
        input: { query: "buildProfile", grep_keywords: [] },
        details: {
          hits: [{ rel: "src/service.ts", ranges: manyRanges }],
          coverage: "complete",
        },
        isError: false,
        config: DEFAULT_CONFIG,
      });
      expect(large).not.toBeNull();
      expect(large!).toContain("callers of buildProfile");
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

      // ast_edit with directory and glob patterns (plus negation)
      const astDir = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "ast_edit",
        input: { paths: ["src"] },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(astDir.block).toBe(true);
      expect(astDir.reason).toContain("src/");

      const astGlobExcluded = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "ast_edit",
        input: { paths: ["src/*.ts", "!src/service.ts", "!src/repo.ts"] },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      // Only caller-*.ts files remain, and they have 0 external callers
      expect(astGlobExcluded.block).toBe(false);

      const astBareGlob = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "ast_edit",
        input: { paths: ["*service.ts"] },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(astBareGlob.block).toBe(true);
      expect(astBareGlob.reason).toContain("buildProfile");

      // edit with _input (pre-normalized hashline)
      const underInputSig = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: { _input: "[src/service.ts#A1B2]\nPUT 2.=2:\n+export function buildProfile(id: number): string {" },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(underInputSig.block).toBe(true);
      expect(underInputSig.reason).toContain("buildProfile");

      // edit in replace mode: body-only stays allowed (advisory), signature change blocks under strict
      const replaceBody = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: {
          path: "src/service.ts",
          old_string: "  const pad10 = row.id.length + 10;",
          new_string: "  const pad10 = row.id.length + 11;",
        },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(replaceBody.block).toBe(false);
      expect(replaceBody.additionalContext).toContain("buildProfile");

      const replaceSig = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: {
          _path: "src/service.ts",
          old_string: "export function buildProfile(id: string): string {",
          new_string: "export function buildProfile(id: number): string {",
        },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(replaceSig.block).toBe(true);
      expect(replaceSig.reason).toContain("buildProfile");

      // edit in patch mode: @@ diff hunk line numbers resolve exact range
      const parsedPatch = parseReplaceTargets(dir, {
        path: "src/service.ts",
        edits: [{ op: "update", diff: "@@ -2,1 +2,1 @@\n-export function buildProfile(id: string): string {\n+export function buildProfile(id: number): string {" }],
      });
      expect(parsedPatch.targets).toEqual([
        { relPath: "src/service.ts", startLine: 2, endLine: 2, isBlockReplace: false },
      ]);

      const patchSig = evaluateEditGuardrail({
        db,
        cwd: dir,
        toolName: "edit",
        input: {
          path: "src/service.ts",
          edits: [{ op: "update", diff: "@@ -2,1 +2,1 @@\n-old\n+new" }],
        },
        mode: "strict",
        ledger: new SessionLedger(),
        maxCallers: DEFAULT_CONFIG.maxCallers,
      });
      expect(patchSig.block).toBe(true);
      expect(patchSig.reason).toContain("buildProfile");
    } finally {
      db.close();
    }
  });
});

describe("codegraphOmpExtension entrypoint wiring", () => {
  test("wires lifecycle, tools, Interceptor gating, session_switch reset, and shutdown cleanup", async () => {
    const { api, handlers, tools, emit, notices } = createOmpHarness();

    codegraphOmpExtension(api);
    expect(Array.from(tools.keys())).toEqual(["codegraph_explore", "codegraph_impact", "codegraph_callers"]);
    expect(handlers.has("before_agent_start")).toBe(true);
    expect(handlers.has("session_clear")).toBe(true);
    expect(handlers.has("session_switch")).toBe(true);
    expect(handlers.has("session_shutdown")).toBe(true);
    expect(handlers.has("tool_call")).toBe(true);
    expect(handlers.has("tool_result")).toBe(true);

    const dir = createMultiFileRepo();
    const ctx: OmpToolContext = {
      cwd: dir,
      ui: { notify: (msg) => notices.push(msg) },
    };

    await emit("session_start", {}, ctx);
    await emit("before_agent_start", {}, ctx);

    // Short read (< minReadLines) emits nothing even when active
    const shortRead = await emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "r0",
        input: { path: "src/service.ts:1-5" },
        content: [{ type: "text", text: "1: a\n2: b\n3: c" }],
        details: undefined,
        isError: false,
      } satisfies OmpToolResultEvent,
      ctx,
    );
    expect(shortRead).toBeUndefined();

    const readRes = (await emit(
      "tool_result",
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
    )) as { additionalContext?: string; content?: unknown } | undefined;
    expect(readRes?.additionalContext).toContain("buildProfile");
    expect(readRes?.content).toBeUndefined();

    const editCall = (await emit(
      "tool_call",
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

    // Switching to an inactive docs repo clears active workspace gating and ledger
    const docsDir = makeTempDir("cg-int-docs-switch-");
    writeFileSync(path.join(docsDir, "README.md"), "# Docs\n");
    const docsCtx: OmpToolContext = { cwd: docsDir, ui: { notify: (msg) => notices.push(msg) } };
    await emit("session_switch", {}, docsCtx);
    await emit("before_agent_start", {}, docsCtx);

    const gatedEdit = await emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "e2",
        input: { input: "[src/service.ts#A1B2]\nPUT 2.=2:\n+x" },
      } satisfies OmpToolCallEvent,
      docsCtx,
    );
    expect(gatedEdit).toBeUndefined();

    await emit("session_shutdown", {}, docsCtx);
  });
});
