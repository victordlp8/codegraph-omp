# codegraph-omp

Deterministic **CodeGraph** structural intelligence extension for **OhMyPi (OMP)** (`>=18.20.2` on Bun `>=1.4.4`).

Instead of relying on an LLM to remember passive MCP calls, `codegraph-omp` automatically syncs the workspace graph before each turn, attaches compact AST topology to native `read` / `grep` / `find` results via `additionalContext`, protects `EditStore` / Hashline (`enforceSeenLines`), enforces an **Impact Guardrail** on `edit` / `ast_edit`, and exposes three `essential` tools (`codegraph_explore`, `codegraph_impact`, `codegraph_callers`) while degrading silently to a zero-overhead no-op on small or non-code repositories.

---

## Features

- **Smart Blocking Pre-Request Sync (`before_agent_start`)**: Checks session edit state, `.git/index`, and indexed file `mtime`s in `<5 ms`. Only runs blocking `codegraph sync -q` (or `codegraph init -y` on eligible unindexed repos) when files actually changed.
- **Graceful Degradation**:
  - Skips auto-initialization below `autoInitThreshold` (default: `5` supported symbol-extracting source files; excludes `.md`, `.yaml`, `.xml`, etc.).
  - Treats `nodeCount === 0` workspaces as inactive (zero hooks, zero tokens, zero noise).
  - If `codegraph` is not on `PATH`, emits a single session notice and fails open cleanly.
- **Structural Augmentation (`tool_result.additionalContext`)**:
  - `read`: Compact incoming callers & outgoing callees for files `>= 30` lines, capped at `maxCallers=10`, `maxCallees=8`, `maxTokens<=500`, deduplicated per session by `(nodeId, content_hash)` without touching `EditStore` `[PATH#TAG]` lines.
  - `grep`: AST definition + caller disambiguation for exact unique identifiers (`>= 4` chars, `1–3` definitions); ignores regexes, literals, and generic names (`get`, `run`, etc.).
  - `find` (`jfind`): Connects `@judge` `event.details.hits` via CodeGraph (recovering callers/imports intentionally excluded by `PASSAGE_CRITERIA.no`) and provides deterministic `name_segment_vocab`/`nodes_fts` fallback when `judge` times out.
- **Impact Guardrail (`edit` & `ast_edit`)**:
  - `advisory` (default): Allows edits and delivers uninspected external callers via `tool_call.additionalContext`.
  - `strict` (opt-in): Signature-aware (`0%` false positives on body-only edits); blocks signature/full-block/exported-symbol edits until callers are inspected via `read` or `codegraph_callers` / `codegraph_impact`.
- **Three `essential` Tools (`loadMode: "essential"`)**:
  - `codegraph_explore` (daemon pipe/socket → `Bun.spawn` CLI fallback)
  - `codegraph_impact` (sub-2 ms `bun:sqlite` transitive caller lookup; unlocks `Strict` guardrail)
  - `codegraph_callers` (sub-2 ms `bun:sqlite` read-only lookup; unlocks `Strict` guardrail)

---

## Prerequisites

- **OhMyPi (OMP)** `>= 18.20.2` (Bun `>= 1.4.4`)
- **CodeGraph CLI** (`@colbymchenry/codegraph` `>= 1.6.x`) available on `PATH` (or set `codegraphBin` / `CODEGRAPH_OMP_BIN`)

---

## Installation & Usage

Build the package:

```bash
bun install
bun run build
```

Load in OMP via `-e` (extension package directory) or install/link as an OMP package:

```bash
# Run OMP with this package directory
omp -e /path/to/codegraph-omp

# Or link/install via OMP's plugin manager
omp plugin link /path/to/codegraph-omp
```

> **Note for OMP `18.20.2`:** `package.json` declares `"omp": { "extensions": ["./dist/index.js"] }`, which OMP loads via `-e <packageDir>` or `omp plugin install`/`link` (whereas `--plugin-dir` is reserved for Claude-style `plugin.json` manifests).

### Disable External `codegraph` MCP Servers

If you previously configured an external `codegraph` MCP server in `.mcp.json` or OMP's global MCP config, **disable or remove it** when using `codegraph-omp`:

1. `codegraph-omp` already registers `codegraph_explore`, `codegraph_impact`, and `codegraph_callers` natively with `loadMode: "essential"`, so external `xd://mcp__codegraph_*` tools are redundant.
2. On Windows, OMP's native MCP launcher (`uv_spawn`) fails on `codegraph.cmd` (`EFTYPE: inappropriate file type or format`) and can add ~30s of startup delay per run; `codegraph-omp` avoids this via `Bun.spawn` and direct `bun:sqlite` read-only queries.

---

## Configuration

Zero configuration is required. Precedence (highest wins):

1. Environment variables (`CODEGRAPH_OMP_*`)
2. Project config: `<cwd>/.omp/codegraph.json`
3. Global config: `~/.omp/agent/codegraph.json` (or `$PI_CODING_AGENT_DIR/codegraph.json`)
4. Built-in defaults

| Key | Env Override | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `CODEGRAPH_OMP_ENABLED` | `true` | Enable/disable `codegraph-omp` |
| `codegraphBin` | `CODEGRAPH_OMP_BIN` | `"auto"` | Path to `codegraph` binary (`"auto"` uses `Bun.which`) |
| `autoInitThreshold` | `CODEGRAPH_OMP_AUTO_INIT_THRESHOLD` | `5` | Minimum supported code files before auto-running `codegraph init -y` |
| `guardrailMode` | `CODEGRAPH_OMP_GUARDRAIL` | `"advisory"` | `"advisory"` or `"strict"` |
| `maxCallers` | `CODEGRAPH_OMP_MAX_CALLERS` | `10` | Max callers per symbol |
| `maxCallees` | `CODEGRAPH_OMP_MAX_CALLEES` | `8` | Max callees per symbol |
| `maxTokens` | `CODEGRAPH_OMP_MAX_TOKENS` | `500` | Max estimated tokens per `additionalContext` block |
| `minReadLines` | `CODEGRAPH_OMP_MIN_READ_LINES` | `30` | Minimum line count before `read` augmentation triggers |
| `syncTimeoutMs` | `CODEGRAPH_OMP_SYNC_TIMEOUT_MS` | `15000` | Timeout (ms) for blocking CLI `init` / `sync` |

---

## Development & Verification

```bash
bun test              # Unit & compiled dist/index.js contract tests
bun run typecheck     # Strict TypeScript check (tsc --noEmit)
bun run build         # Bundle dist/index.js for Bun/OMP
bun run tests/live-omp-smoke.ts   # Live omp.exe integration smoke (3 cases)
bun run tests/ab-benchmark.ts     # 3-scenario A/B evaluation against baseline
```
