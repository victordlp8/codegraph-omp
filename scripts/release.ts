import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RELEASE_DIR = ".release";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface PackageManifest {
	name?: string;
	version?: string;
	omp?: { version?: string; [key: string]: unknown };
	[key: string]: unknown;
}

export interface RunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type RunFn = (
	cmd: string[],
	options?: { inherit?: boolean; allowFail?: boolean },
) => RunResult;

export function resolveTargetVersion(current: string, rawArg = ""): string {
	const cur = current.trim();
	if (!SEMVER_RE.test(cur)) {
		throw new Error(`Invalid package.json version: ${cur}`);
	}

	const arg = rawArg.trim().replace(/^v/, "");
	if (!arg) return cur;

	if (arg === "patch" || arg === "minor" || arg === "major") {
		const [maj = 0, min = 0, pat = 0] = cur.split("-")[0]!.split(".").map(Number);
		if (arg === "major") return `${maj + 1}.0.0`;
		if (arg === "minor") return `${maj}.${min + 1}.0`;
		return `${maj}.${min}.${pat + 1}`;
	}

	if (!SEMVER_RE.test(arg)) {
		throw new Error(`Invalid version argument: ${arg}`);
	}
	return arg;
}

export function parseRemoteTagCommit(lsRemoteOutput: string, tag: string): string {
	const lines = lsRemoteOutput
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	for (const suffix of [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]) {
		for (const line of lines) {
			const [sha, ref] = line.split(/\s+/);
			if (ref === suffix && sha) return sha;
		}
	}
	return "";
}

export function parseOriginRepoSlug(remoteUrl: string): string {
	const trimmed = remoteUrl.trim().replace(/\/+$/, "");
	const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/);
	if (sshMatch?.[1]) return sshMatch[1];

	const httpsMatch = trimmed.match(/^(?:https?|ssh):\/\/(?:[^@]+@)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
	if (httpsMatch?.[1]) return httpsMatch[1];

	throw new Error(`Unsupported origin remote URL (expected GitHub): ${trimmed}`);
}

function readPackageJson(): PackageManifest {
	const pkg = JSON.parse(readFileSync("package.json", "utf8")) as PackageManifest;
	const cur = String(pkg.version ?? "").trim();
	if (!SEMVER_RE.test(cur)) {
		throw new Error(`Invalid package.json version: ${cur}`);
	}
	if (pkg.omp && typeof pkg.omp === "object" && pkg.omp.version !== undefined && pkg.omp.version !== cur) {
		throw new Error("package.json and omp versions do not match");
	}
	return pkg;
}

function defaultRun(
	cmd: string[],
	options: { inherit?: boolean; allowFail?: boolean } = {},
): RunResult {
	const proc = Bun.spawnSync(cmd, {
		stdin: "inherit",
		stdout: options.inherit ? "inherit" : "pipe",
		stderr: options.inherit ? "inherit" : "pipe",
	});
	const stdout = proc.stdout ? new TextDecoder().decode(proc.stdout) : "";
	const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr) : "";
	if (proc.exitCode !== 0 && !options.allowFail) {
		const detail = stderr.trim() || stdout.trim();
		throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}${detail ? `\n${detail}` : ""}`);
	}
	return { exitCode: proc.exitCode, stdout, stderr };
}

function runChecks(run: RunFn): void {
	run(["bun", "run", "typecheck"], { inherit: true });
	run(["bun", "run", "build"], { inherit: true });
	run(["bun", "test"], { inherit: true });
}

export function packRelease(run: RunFn = defaultRun): { tgzPath: string; shaPath: string } {
	const pkg = readPackageJson();
	const pkgName = String(pkg.name ?? "").trim();
	if (!pkgName) throw new Error("Missing package.json name");
	const expectedTgz = `${pkgName.replace(/^@/, "").replace(/\//g, "-")}-${String(pkg.version).trim()}.tgz`;

	const tgzPath = join(RELEASE_DIR, expectedTgz);
	const shaPath = `${tgzPath}.sha256`;
	if (existsSync(tgzPath)) {
		throw new Error(`Refusing to overwrite existing release artifact: ${tgzPath}`);
	}
	if (existsSync(shaPath)) {
		throw new Error(`Refusing to overwrite existing release artifact: ${shaPath}`);
	}

	mkdirSync(RELEASE_DIR, { recursive: true });
	run(["bun", "pm", "pack", "--destination", RELEASE_DIR], { inherit: true });
	if (!existsSync(tgzPath)) {
		throw new Error(`Missing expected packed tarball ${RELEASE_DIR}/${expectedTgz}`);
	}
	const tgz = expectedTgz;
	const hash = new Bun.CryptoHasher("sha256").update(readFileSync(tgzPath)).digest("hex");
	writeFileSync(shaPath, `${hash}  ${tgz}\n`);
	console.log(`Packed ${RELEASE_DIR}/${tgz} (sha256: ${hash})`);
	return { tgzPath, shaPath };
}

export function publishRelease(
	versionArg = "",
	deps: { run?: RunFn; pack?: (run: RunFn) => { tgzPath: string; shaPath: string } } = {},
): void {
	const run = deps.run ?? defaultRun;
	const pack = deps.pack ?? packRelease;

	if (run(["git", "status", "--porcelain"]).stdout.trim() !== "") {
		throw new Error("Working tree is not clean. Commit or stash changes first.");
	}

	const branchRes = run(["git", "symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true });
	const branch = branchRes.stdout.trim();
	if (branchRes.exitCode !== 0 || !branch) {
		throw new Error("Refusing to publish from detached HEAD. Checkout a branch first.");
	}

	const originUrl = run(["git", "remote", "get-url", "origin"]).stdout.trim();
	const repoSlug = parseOriginRepoSlug(originUrl);

	if (run(["gh", "auth", "status"], { allowFail: true }).exitCode !== 0) {
		throw new Error("gh CLI is not authenticated. Run 'gh auth login' first.");
	}

	const pkg = readPackageJson();
	const currentVer = String(pkg.version).trim();
	const targetVer = resolveTargetVersion(currentVer, versionArg);
	const tag = `v${targetVer}`;

	let localTagCommit = "";
	const localTagCheck = run(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}`], { allowFail: true });
	if (localTagCheck.exitCode === 0) {
		localTagCommit = run(["git", "rev-parse", `${tag}^{commit}`]).stdout.trim();
		const headCommit = run(["git", "rev-parse", "HEAD"]).stdout.trim();
		if (currentVer !== targetVer || localTagCommit !== headCommit) {
			throw new Error(
				`Local tag ${tag} already exists and is not a resumable publish.\nTo inspect: git show --no-patch ${tag}; git status --short; git log -1 --oneline.`,
			);
		}
	}

	const remoteTags = run(["git", "ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
		allowFail: true,
	});
	if (remoteTags.exitCode !== 0) {
		throw new Error(
			`Could not check origin tags; refusing to modify package.json.\nRestore connectivity and rerun: just publish ${targetVer}`,
		);
	}
	if (remoteTags.stdout.trim() !== "") {
		const remoteTagCommit = parseRemoteTagCommit(remoteTags.stdout, tag);
		if (!localTagCommit || remoteTagCommit !== localTagCommit) {
			throw new Error(
				`Remote tag ${tag} already exists and does not match the local resumable tag.\nInspect with: git ls-remote --tags origin 'refs/tags/${tag}*'; do not overwrite the remote tag.`,
			);
		}
	}
	const releaseView = run(["gh", "release", "view", tag, "--repo", repoSlug, "--json", "tagName"], {
		allowFail: true,
	});
	if (releaseView.exitCode === 0) {
		throw new Error(`Release ${tag} already exists on ${repoSlug}. Inspect it before uploading or replacing assets.`);
	}
	const viewDetail = (releaseView.stderr || releaseView.stdout).trim();
	if (!/release not found/i.test(viewDetail)) {
		throw new Error(
			`Could not check existing GitHub release ${tag} on ${repoSlug}: ${viewDetail || `exit code ${releaseView.exitCode}`}`,
		);
	}

	const origPkgRaw = readFileSync("package.json", "utf8");
	const hasLock = existsSync("bun.lock");
	const origLockRaw = hasLock ? readFileSync("bun.lock", "utf8") : "";

	const releaseFiles = ["package.json", ...(hasLock ? ["bun.lock"] : [])];
	let stagedReleaseFiles = false;
	try {
		if (currentVer !== targetVer) {
			pkg.version = targetVer;
			if (pkg.omp && typeof pkg.omp === "object" && pkg.omp.version !== undefined) {
				pkg.omp.version = targetVer;
			}
			writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
			if (hasLock) {
				run(["bun", "install", "--lockfile-only"], { inherit: true });
			}
		}

		const dirtyFiles = run(["git", "status", "--porcelain", ...releaseFiles]).stdout.trim();
		if (dirtyFiles !== "") {
			runChecks(run);
			run(["git", "add", ...releaseFiles], { inherit: true });
			stagedReleaseFiles = true;
			run(["git", "commit", "-m", `chore(release): ${tag}`], { inherit: true });
		} else {
			runChecks(run);
		}
	} catch (err) {
		if (stagedReleaseFiles) {
			run(["git", "reset", "-q", "HEAD", "--", ...releaseFiles], { allowFail: true });
		}
		writeFileSync("package.json", origPkgRaw);
		if (hasLock) writeFileSync("bun.lock", origLockRaw);
		throw err;
	}

	let createdTgz = "";
	let createdSha = "";
	try {
		const { tgzPath, shaPath } = pack(run);
		createdTgz = tgzPath;
		createdSha = shaPath;

		if (!localTagCommit) {
			run(["git", "tag", "-a", tag, "-m", `Release ${tag}`], { inherit: true });
		}
		run(["git", "push", "origin", branch], { inherit: true });
		run(["git", "push", "origin", tag], { inherit: true });

		run(["gh", "release", "create", tag, tgzPath, shaPath, "--repo", repoSlug, "--title", tag, "--generate-notes"], {
			inherit: true,
		});
	} finally {
		if (createdTgz) rmSync(createdTgz, { force: true });
		if (createdSha) rmSync(createdSha, { force: true });
	}
}

if (import.meta.main) {
	const [subcommand, arg = ""] = process.argv.slice(2);
	try {
		if (subcommand === "pack") {
			packRelease();
		} else if (subcommand === "publish") {
			publishRelease(arg);
		} else {
			throw new Error("Usage: bun scripts/release.ts <pack|publish> [version]");
		}
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
