import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	packRelease,
	parseOriginRepoSlug,
	parseRemoteTagCommit,
	publishRelease,
	resolveTargetVersion,
	type RunFn,
} from "../scripts/release";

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

describe("resolveTargetVersion", () => {
	test("returns current version when arg is empty", () => {
		expect(resolveTargetVersion("0.1.0")).toBe("0.1.0");
		expect(resolveTargetVersion("0.1.0", "   ")).toBe("0.1.0");
	});

	test("bumps patch, minor, and major versions", () => {
		expect(resolveTargetVersion("0.1.0", "patch")).toBe("0.1.1");
		expect(resolveTargetVersion("0.1.0", "minor")).toBe("0.2.0");
		expect(resolveTargetVersion("0.1.0", "major")).toBe("1.0.0");
	});

	test("accepts explicit semver with or without leading v", () => {
		expect(resolveTargetVersion("0.1.0", "0.2.3")).toBe("0.2.3");
		expect(resolveTargetVersion("0.1.0", "v0.2.3-rc.1")).toBe("0.2.3-rc.1");
	});

	test("rejects invalid current or target versions", () => {
		expect(() => resolveTargetVersion("bad")).toThrow("Invalid package.json version");
		expect(() => resolveTargetVersion("0.1.0", "not-a-version")).toThrow("Invalid version argument");
	});
});

describe("parseRemoteTagCommit", () => {
	test("prefers peeled annotated tag commit over tag object sha", () => {
		const out = [
			"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v0.1.0",
			"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v0.1.0^{}",
		].join("\n");
		expect(parseRemoteTagCommit(out, "v0.1.0")).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
	});

	test("falls back to lightweight tag sha when unpeeled", () => {
		const out = "cccccccccccccccccccccccccccccccccccccccc\trefs/tags/v0.1.0\n";
		expect(parseRemoteTagCommit(out, "v0.1.0")).toBe("cccccccccccccccccccccccccccccccccccccccc");
	});

	test("returns empty string when tag is absent", () => {
		expect(parseRemoteTagCommit("", "v0.1.0")).toBe("");
	});
});

describe("parseOriginRepoSlug", () => {
	test("parses https and ssh GitHub remotes", () => {
		expect(parseOriginRepoSlug("https://github.com/victordlp8/codegraph-omp.git")).toBe("victordlp8/codegraph-omp");
		expect(parseOriginRepoSlug("git@github.com:victordlp8/codegraph-omp.git")).toBe("victordlp8/codegraph-omp");
		expect(parseOriginRepoSlug("ssh://git@github.com/victordlp8/codegraph-omp")).toBe("victordlp8/codegraph-omp");
	});

	test("rejects non-GitHub remotes", () => {
		expect(() => parseOriginRepoSlug("https://gitlab.com/user/repo.git")).toThrow("Unsupported origin remote URL");
	});
});

describe("publishRelease behavioral edge cases", () => {
	test("refuses dirty working tree before any side effects", () => {
		const calls: string[][] = [];
		const run: RunFn = cmd => {
			calls.push(cmd);
			if (cmd[0] === "git" && cmd[1] === "status") {
				return { exitCode: 0, stdout: " M src/index.ts\n", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect(() => publishRelease("patch", { run })).toThrow("Working tree is not clean");
		expect(calls).toHaveLength(1);
	});

	test("refuses detached HEAD", () => {
		const run: RunFn = cmd => {
			if (cmd[0] === "git" && cmd[1] === "status") return { exitCode: 0, stdout: "", stderr: "" };
			if (cmd[0] === "git" && cmd[1] === "symbolic-ref") return { exitCode: 1, stdout: "", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect(() => publishRelease("patch", { run })).toThrow("detached HEAD");
	});

	test("restores package.json and bun.lock if checks fail after version bump", () => {
		const dir = makeTempDir("cg-rel-");
		const origCwd = process.cwd();
		const pkgContent = JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n";
		const lockContent = '{"lockfileVersion": 1}\n';
		writeFileSync(path.join(dir, "package.json"), pkgContent);
		writeFileSync(path.join(dir, "bun.lock"), lockContent);

		process.chdir(dir);
		try {
			const run: RunFn = cmd => {
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git status --porcelain" && cmd.length === 3) return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git status --porcelain") return { exitCode: 0, stdout: " M package.json\n", stderr: "" };
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "https://github.com/u/r.git\n", stderr: "" };
				if (key === "gh auth status") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				if (key === "git ls-remote --tags") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "gh release view") return { exitCode: 1, stdout: "", stderr: "release not found\n" };
				if (key === "bun run typecheck") throw new Error("typecheck failed");
				return { exitCode: 0, stdout: "", stderr: "" };
			};

			expect(() => publishRelease("patch", { run })).toThrow("typecheck failed");
			expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(pkgContent);
			expect(readFileSync(path.join(dir, "bun.lock"), "utf8")).toBe(lockContent);
		} finally {
			process.chdir(origCwd);
		}
	});

	test("passes --repo to gh and preserves unrelated .release files", () => {
		const dir = makeTempDir("cg-rel-keep-");
		const origCwd = process.cwd();
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n");
		mkdirSync(path.join(dir, ".release"), { recursive: true });
		const keepFile = path.join(dir, ".release", "unrelated.txt");
		writeFileSync(keepFile, "keep me");

		process.chdir(dir);
		try {
			const ghCalls: string[][] = [];
			const run: RunFn = cmd => {
				if (cmd[0] === "gh") ghCalls.push(cmd);
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "git@github.com:victordlp8/codegraph-omp.git\n", stderr: "" };
				if (key === "gh auth status") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				if (key === "git ls-remote --tags") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "gh release view") return { exitCode: 1, stdout: "", stderr: "release not found\n" };
				return { exitCode: 0, stdout: "", stderr: "" };
			};
			const pack = () => {
				const tgzPath = path.join(".release", "codegraph-omp-0.1.0.tgz");
				const shaPath = `${tgzPath}.sha256`;
				writeFileSync(tgzPath, "tgz");
				writeFileSync(shaPath, "sha");
				return { tgzPath, shaPath };
			};

			publishRelease("", { run, pack });
			expect(existsSync(keepFile)).toBe(true);
			expect(existsSync(path.join(dir, ".release", "codegraph-omp-0.1.0.tgz"))).toBe(false);
			expect(ghCalls.some(c => c.includes("--repo") && c.includes("victordlp8/codegraph-omp"))).toBe(true);
		} finally {
			process.chdir(origCwd);
		}
	});

	test("fails instead of creating release when gh release view errors", () => {
		const dir = makeTempDir("cg-rel-gh-err-");
		const origCwd = process.cwd();
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n");
		mkdirSync(path.join(dir, ".release"), { recursive: true });

		process.chdir(dir);
		try {
			const ghCalls: string[][] = [];
			const run: RunFn = cmd => {
				if (cmd[0] === "gh") ghCalls.push(cmd);
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "https://github.com/victordlp8/codegraph-omp.git\n", stderr: "" };
				if (key === "gh auth status") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				if (key === "git ls-remote --tags") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "gh release view") return { exitCode: 1, stdout: "", stderr: "error connecting to api.github.com\n" };
				return { exitCode: 0, stdout: "", stderr: "" };
			};
			const pack = () => {
				const tgzPath = path.join(".release", "codegraph-omp-0.1.0.tgz");
				const shaPath = `${tgzPath}.sha256`;
				writeFileSync(tgzPath, "tgz");
				writeFileSync(shaPath, "sha");
				return { tgzPath, shaPath };
			};

			expect(() => publishRelease("patch", { run, pack })).toThrow("Could not check existing GitHub release");
			expect(ghCalls.some(c => c[1] === "release" && c[2] === "create")).toBe(false);
			expect(JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version).toBe("0.1.0");
		} finally {
			process.chdir(origCwd);
		}
	});

	test("refuses an existing release before creating tags or pushing", () => {
		const dir = makeTempDir("cg-rel-exists-");
		const origCwd = process.cwd();
		const pkgContent = JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }) + "\n";
		writeFileSync(path.join(dir, "package.json"), pkgContent);
		process.chdir(dir);
		try {
			const calls: string[][] = [];
			const run: RunFn = cmd => {
				calls.push(cmd);
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "https://github.com/u/r.git\n", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				return { exitCode: 0, stdout: "", stderr: "" };
			};
			expect(() => publishRelease("patch", { run })).toThrow("Release v0.1.1 already exists");
			expect(calls.some(c => c[0] === "git" && (c[1] === "tag" || c[1] === "push"))).toBe(false);
			expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(pkgContent);
		} finally {
			process.chdir(origCwd);
		}
	});

	test("restores package.json and bun.lock if bun install --lockfile-only fails", () => {
		const dir = makeTempDir("cg-rel-install-err-");
		const origCwd = process.cwd();
		const pkgContent = JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n";
		const lockContent = '{"lockfileVersion": 1}\n';
		writeFileSync(path.join(dir, "package.json"), pkgContent);
		writeFileSync(path.join(dir, "bun.lock"), lockContent);

		process.chdir(dir);
		try {
			const run: RunFn = cmd => {
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git status --porcelain") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "https://github.com/u/r.git\n", stderr: "" };
				if (key === "gh auth status") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				if (key === "git ls-remote --tags") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "gh release view") return { exitCode: 1, stdout: "", stderr: "release not found\n" };
				if (key === "bun install --lockfile-only") throw new Error("lockfile update failed");
				return { exitCode: 0, stdout: "", stderr: "" };
			};

			expect(() => publishRelease("patch", { run })).toThrow("lockfile update failed");
			expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(pkgContent);
			expect(readFileSync(path.join(dir, "bun.lock"), "utf8")).toBe(lockContent);
		} finally {
			process.chdir(origCwd);
		}
	});

	test("unstages release files and restores package.json and bun.lock if git commit fails", () => {
		const dir = makeTempDir("cg-rel-commit-err-");
		const origCwd = process.cwd();
		const pkgContent = JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n";
		const lockContent = '{"lockfileVersion": 1}\n';
		writeFileSync(path.join(dir, "package.json"), pkgContent);
		writeFileSync(path.join(dir, "bun.lock"), lockContent);

		process.chdir(dir);
		try {
			const calls: string[][] = [];
			const run: RunFn = cmd => {
				calls.push(cmd);
				const key = cmd.slice(0, 3).join(" ");
				if (key === "git status --porcelain" && cmd.length === 3) return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git status --porcelain") return { exitCode: 0, stdout: " M package.json\n", stderr: "" };
				if (key === "git symbolic-ref --short") return { exitCode: 0, stdout: "main\n", stderr: "" };
				if (key === "git remote get-url") return { exitCode: 0, stdout: "https://github.com/u/r.git\n", stderr: "" };
				if (key === "gh auth status") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "git rev-parse -q") return { exitCode: 1, stdout: "", stderr: "" };
				if (key === "git ls-remote --tags") return { exitCode: 0, stdout: "", stderr: "" };
				if (key === "gh release view") return { exitCode: 1, stdout: "", stderr: "release not found\n" };
				if (cmd[0] === "git" && cmd[1] === "commit") throw new Error("commit failed");
				return { exitCode: 0, stdout: "", stderr: "" };
			};

			expect(() => publishRelease("patch", { run })).toThrow("commit failed");
			expect(
				calls.some(c => c[0] === "git" && c[1] === "reset" && c.includes("package.json") && c.includes("bun.lock")),
			).toBe(true);
			expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(pkgContent);
			expect(readFileSync(path.join(dir, "bun.lock"), "utf8")).toBe(lockContent);
		} finally {
			process.chdir(origCwd);
		}
	});
});

describe("packRelease", () => {
	test("never picks an unrelated old .tgz when expected tarball is missing", () => {
		const dir = makeTempDir("cg-pack-stale-");
		const origCwd = process.cwd();
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n");
		mkdirSync(path.join(dir, ".release"), { recursive: true });
		writeFileSync(path.join(dir, ".release", "codegraph-omp-0.0.9.tgz"), "old");

		process.chdir(dir);
		try {
			const run: RunFn = () => ({ exitCode: 0, stdout: "", stderr: "" });
			expect(() => packRelease(run)).toThrow("Missing expected packed tarball .release/codegraph-omp-0.1.0.tgz");
		} finally {
			process.chdir(origCwd);
		}
	});

	test("refuses before packing when expected .tgz already exists", () => {
		const dir = makeTempDir("cg-pack-exist-tgz-");
		const origCwd = process.cwd();
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n");
		mkdirSync(path.join(dir, ".release"), { recursive: true });
		const existingTgz = path.join(dir, ".release", "codegraph-omp-0.1.0.tgz");
		writeFileSync(existingTgz, "user-tgz");

		process.chdir(dir);
		try {
			const calls: string[][] = [];
			const run: RunFn = cmd => {
				calls.push(cmd);
				return { exitCode: 0, stdout: "", stderr: "" };
			};
			expect(() => packRelease(run)).toThrow("Refusing to overwrite existing release artifact");
			expect(calls).toHaveLength(0);
			expect(readFileSync(existingTgz, "utf8")).toBe("user-tgz");
		} finally {
			process.chdir(origCwd);
		}
	});

	test("refuses before packing when expected .sha256 already exists", () => {
		const dir = makeTempDir("cg-pack-exist-sha-");
		const origCwd = process.cwd();
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "codegraph-omp", version: "0.1.0" }, null, 2) + "\n");
		mkdirSync(path.join(dir, ".release"), { recursive: true });
		const existingSha = path.join(dir, ".release", "codegraph-omp-0.1.0.tgz.sha256");
		writeFileSync(existingSha, "user-sha");

		process.chdir(dir);
		try {
			const calls: string[][] = [];
			const run: RunFn = cmd => {
				calls.push(cmd);
				return { exitCode: 0, stdout: "", stderr: "" };
			};
			expect(() => packRelease(run)).toThrow("Refusing to overwrite existing release artifact");
			expect(calls).toHaveLength(0);
			expect(readFileSync(existingSha, "utf8")).toBe("user-sha");
		} finally {
			process.chdir(origCwd);
		}
	});
});
