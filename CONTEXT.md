# codegraph-omp

Deterministic structural intelligence extension package for OhMyPi (OMP) backed by CodeGraph.

## Language

**codegraph-omp**:
The standalone cross-platform OMP extension package that injects CodeGraph structural context into native OMP workflows.
_Avoid_: enforcer, pi-codegraph, condegraph

**Interceptor**:
A `tool_call` or `tool_result` event hook attached to a native OMP tool without overriding its built-in registration.
_Avoid_: wrapper, override, patcher

**Structural Augmentation**:
Compact, deduplicated AST relationship metadata (callers, callees, symbol bounds, dynamic edges) injected into the agent turn without dumping source bodies.
_Avoid_: prompt injection, code dump, context blob

**Impact Guardrail**:
A pre-edit check on `edit` or `ast_edit` that surfaces or gates uninspected external callers of targeted symbols.
_Avoid_: edit blocker, lint gate

**Session Ledger**:
Per-session in-memory state tracking inspected files and `(nodeId -> content_hash)` pairs already delivered in the session.
_Avoid_: cache, tracker, state map

**Pre-Request Sync**:
Blocking incremental graph synchronization triggered automatically before each agent request so graph queries reflect current disk state.
_Avoid_: watcher fallback, lazy reindex

**Graceful Degradation**:
Automatic fast no-op fallback that keeps native OMP tools free of added latency, errors, or noise when `codegraph` is absent or provides no useful signal in a repository.
_Avoid_: silent failure, broken mode
