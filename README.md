# codegraph-omp

A CodeGraph structural intelligence extension for OhMyPi (OMP >=18.20.2 on Bun >=1.4.4).

`codegraph-omp` syncs the workspace graph before each turn, attaches compact AST topology to native `read`, `grep`, and `find` results via `additionalContext`, protects `EditStore` / Hashline (`enforceSeenLines`), enforces an impact guardrail on `edit` and `ast_edit`, and registers three `essential` tools (`codegraph_explore`, `codegraph_impact`, `codegraph_callers`). On small or non-code repositories, it degrades to a no-op.

## Features

**Pre-request sync (`before_agent_start`).** Checks session edit state, `.git/index`, and indexed file `mtime` values before running `codegraph sync -q` (or `codegraph init -y` on eligible unindexed repos) when files changed.

**Graceful degradation.** Skips auto-initialization below `autoInitThreshold` (default `5` supported symbol-extracting source files; excludes `.md`, `.yaml`, `.xml`, and similar non-code formats). Workspaces with `nodeCount === 0` stay inactive with zero hooks and zero extra tokens. If `codegraph` is missing from `PATH`, the extension emits one session notice and skips sync/CLI calls.

**Structural augmentation (`tool_result.additionalContext`).**
- `read` attaches incoming callers and outgoing callees for files with at least 30 lines, capped at `maxCallers=10`, `maxCallees=8`, and `maxTokens<=500`. Results are deduplicated per session by `(nodeId, content_hash)` without modifying `EditStore` `[PATH#TAG]` lines.
- `grep` adds AST definition and caller disambiguation for exact unique identifiers (`>= 4` chars, 1 to 3 definitions), ignoring regexes, literals, and generic names like `get` or `run`.
- `find` (`jfind`) connects `@judge` `event.details.hits` through CodeGraph, recovering callers and imports excluded by `PASSAGE_CRITERIA.no`, and falls back to `name_segment_vocab` / `nodes_fts` if `judge` times out.

**Impact guardrail (`edit` and `ast_edit`).**
- `advisory` (default) allows edits and delivers uninspected external callers via `tool_call.additionalContext`.
- `strict` (opt-in) is signature-aware so body-only edits are allowed, while signature, full-block, or exported-symbol edits are blocked until callers are inspected via `read`, `codegraph_callers`, or `codegraph_impact`.

**Three `essential` tools (`loadMode: "essential"`).**
- `codegraph_explore` (daemon pipe or socket, falling back to `Bun.spawn` CLI)
- `codegraph_impact` (`bun:sqlite` transitive caller lookup; unlocks `strict` guardrail)
- `codegraph_callers` (`bun:sqlite` read-only lookup; unlocks `strict` guardrail)
## Prerequisites

- OhMyPi (OMP) `>= 18.20.2` (Bun `>= 1.4.4`)
- CodeGraph CLI (`@colbymchenry/codegraph` `>= 1.6.x`) on `PATH`, or configured via `codegraphBin` / `CODEGRAPH_OMP_BIN`

## Installation and usage

Clone the repository and build the bundle:

```bash
git clone https://github.com/victordlp8/codegraph-omp.git
cd codegraph-omp
bun install
bun run build
```

Load the extension in OMP using `-e`:

```bash
omp -e /path/to/codegraph-omp
```

`package.json` declares `"omp": { "extensions": ["./dist/index.js"] }`.

### Disable external `codegraph` MCP servers

If you have an external `codegraph` MCP server in `.mcp.json` or OMP's global MCP config, disable or remove it when using `codegraph-omp`:

1. `codegraph-omp` already registers `codegraph_explore`, `codegraph_impact`, and `codegraph_callers` natively with `loadMode: "essential"`, so external `xd://mcp__codegraph_*` tools are redundant.
2. On Windows, OMP's native MCP launcher (`uv_spawn`) fails on `codegraph.cmd` (`EFTYPE: inappropriate file type or format`) and can add ~30s of startup delay per run. `codegraph-omp` avoids this by using `Bun.spawn` and direct `bun:sqlite` read-only queries.

## Configuration

No configuration is required. Precedence (highest wins):

1. Environment variables (`CODEGRAPH_OMP_*`)
2. Project config: `<cwd>/.omp/codegraph.json`
3. Global config: `~/.omp/agent/codegraph.json` (or `$PI_CODING_AGENT_DIR/codegraph.json`)
4. Built-in defaults

| Key | Env Override | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `CODEGRAPH_OMP_ENABLED` | `true` | Enable or disable `codegraph-omp` |
| `codegraphBin` | `CODEGRAPH_OMP_BIN` | `"auto"` | Path to `codegraph` binary (`"auto"` uses `Bun.which`) |
| `autoInitThreshold` | `CODEGRAPH_OMP_AUTO_INIT_THRESHOLD` | `5` | Minimum supported code files before auto-running `codegraph init -y` |
| `guardrailMode` | `CODEGRAPH_OMP_GUARDRAIL` | `"advisory"` | `"advisory"` or `"strict"` |
| `maxCallers` | `CODEGRAPH_OMP_MAX_CALLERS` | `10` | Max callers per symbol |
| `maxCallees` | `CODEGRAPH_OMP_MAX_CALLEES` | `8` | Max callees per symbol |
| `maxTokens` | `CODEGRAPH_OMP_MAX_TOKENS` | `500` | Max estimated tokens per `additionalContext` block |
| `minReadLines` | `CODEGRAPH_OMP_MIN_READ_LINES` | `30` | Minimum line count before `read` augmentation triggers |
| `syncTimeoutMs` | `CODEGRAPH_OMP_SYNC_TIMEOUT_MS` | `15000` | Timeout (ms) for blocking CLI `init` / `sync` |

## Development and verification

Run `bun run build` before `bun test` because `tests/bundle-contracts.test.ts` tests the compiled `dist/index.js` bundle.

```bash
bun run typecheck               # Strict TypeScript check (tsc --noEmit)
bun run build                   # Bundle dist/index.js for Bun/OMP
bun test                        # Unit and compiled dist/index.js contract tests
bun run tests/live-omp-smoke.ts # Live omp.exe integration smoke (3 cases)
bun run tests/ab-benchmark.ts   # 3-scenario A/B evaluation against baseline
```

## Maintainers

Release automation lives in `justfile` and `scripts/release.ts` (GitHub Releases only; this package is not published to npm):

```bash
just pack             # Run typecheck, build, test, and pack tarball into .release/
just publish [version] # Tag and publish a GitHub Release (requires clean working tree and authenticated gh CLI)
```
