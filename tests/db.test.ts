import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openGraphDb } from "../src/db";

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
});
