import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createGraphDbStore, openGraphDb } from "../src/db";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("openGraphDb (bun:sqlite readonly)", () => {
  test("returns null when .codegraph/codegraph.db does not exist", () => {
    const dir = makeTempDir("cg-db-missing-");
    expect(openGraphDb(dir)).toBeNull();
  });

  test("queries nodes, files, external callers/callees, between-file edges, and FTS fallback on a real indexed repo", () => {
    const dir = makeTempDir("cg-db-real-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      path.join(dir, "src", "repo.ts"),
      [
        "export interface User { id: string }",
        "export function fetchUserById(id: string): User {",
        "  return { id };",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(dir, "src", "service.ts"),
      [
        "import { fetchUserById } from './repo';",
        "export function loadUserProfile(id: string): string {",
        "  const user = fetchUserById(id);",
        "  return user.id;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(dir, "src", "controller.ts"),
      [
        "import { loadUserProfile } from './service';",
        "export function handleGetProfile(id: string): string {",
        "  return loadUserProfile(id);",
        "}",
      ].join("\n"),
    );

    const cg = Bun.which("codegraph");
    expect(cg).toBeTruthy();
    const init = Bun.spawnSync([cg!, "init", "-y"], { cwd: dir });
    expect(init.exitCode).toBe(0);

    const db = openGraphDb(dir);
    expect(db).not.toBeNull();
    if (!db) return;

    try {
      expect(db.isActive()).toBe(true);
      expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(11);

      const serviceFile = db.getFileRecord("src/service.ts");
      expect(serviceFile).not.toBeNull();
      expect(serviceFile!.nodeCount).toBeGreaterThan(0);

      const serviceNodes = db.getNodesInFile("src/service.ts");
      const loadFn = serviceNodes.find((n) => n.name === "loadUserProfile");
      expect(loadFn).toBeDefined();

      const rangeNodes = db.getNodesInRange("src/service.ts", 2, 4);
      expect(rangeNodes.some((n) => n.name === "loadUserProfile")).toBe(true);

      const callers = db.getExternalCallers(loadFn!.id, "src/service.ts");
      expect(callers.some((c) => c.filePath === "src/controller.ts" && c.name === "handleGetProfile")).toBe(true);

      const callees = db.getExternalCallees(loadFn!.id, "src/service.ts");
      expect(callees.some((c) => c.filePath === "src/repo.ts" && c.name === "fetchUserById")).toBe(true);

      const defs = db.getDefinitionsByName("fetchUserById");
      expect(defs.length).toBe(1);
      expect(defs[0]!.filePath).toBe("src/repo.ts");

      const between = db.getBetweenFileEdges(["src/controller.ts", "src/service.ts", "src/repo.ts"]);
      expect(between.length).toBeGreaterThanOrEqual(2);

      const fallback = db.searchFallbackSymbols(["profile", "user"]);
      expect(fallback.some((n) => n.name === "loadUserProfile")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("GraphDbStore caches active handles across reads, invalidates cleanly, and computes multi-hop impact", () => {
    const dir = makeTempDir("cg-db-store-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "repo.ts"), "export function fetchUserById(id: string) { return { id }; }\n");
    writeFileSync(
      path.join(dir, "src", "service.ts"),
      "import { fetchUserById } from './repo';\nexport function loadUserProfile(id: string) { return fetchUserById(id); }\n",
    );
    writeFileSync(
      path.join(dir, "src", "controller.ts"),
      "import { loadUserProfile } from './service';\nexport function handleGetProfile(id: string) { return loadUserProfile(id); }\n",
    );

    const cg = Bun.which("codegraph")!;
    expect(Bun.spawnSync([cg, "init", "-y"], { cwd: dir }).exitCode).toBe(0);

    const store = createGraphDbStore();
    try {
      const first = store.get(dir);
      const second = store.get(dir);
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(second!.db).toBe(first!.db);
      expect(store.hasActiveNodes(dir)).toBe(true);

      const impact = store.withActive(dir, (db) => db.getImpactSummary("fetchUserById", "src/repo.ts"));
      expect(impact).not.toBeNull();
      expect(impact!.length).toBe(1);
      expect(impact![0]!.depths.some((d) => d.depth === 1 && d.callers.some((c) => c.name === "loadUserProfile"))).toBe(
        true,
      );
      expect(impact![0]!.depths.some((d) => d.depth === 2 && d.callers.some((c) => c.name === "handleGetProfile"))).toBe(
        true,
      );

      store.invalidate(dir);
      const reopened = store.get(dir);
      expect(reopened).not.toBeNull();
      expect(reopened!.db).not.toBe(first!.db);
    } finally {
      store.closeAll();
    }
  });
});
