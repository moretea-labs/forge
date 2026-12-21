# Runtime Architecture

## One Runtime authority

The Canonical Forge Runtime is one local MCP application and one lifecycle owner. Its Runtime Root owns MCP transport, Controller services, persistent control-plane state, Process Runtime coordination, readiness, and the active whole-release identity. There is no second active Daemon/Gateway authority, blue-green runtime slot, or component-by-component rollout authority.

## Request path

Authenticated MCP requests enter the in-process transport and Gateway adapter. The Gateway validates schema and repository targeting, returns bounded results, and chooses the shortest valid path:

- bounded read or eligible ephemeral action -> Direct completion;
- repository command or check -> Unified Process Runtime;
- genuinely long-lived/dependency-aware execution -> Scheduler/WorkflowRun/Process path;
- hard external/destructive boundary -> explicit authorization or refusal.

The HTTP request does not become the owner of long-running execution.

## Stable client surface

The normal ChatGPT connector exposes 19 tools, including five preferred facades. Internal atomic handlers and the exhaustive compatibility profile remain available to Forge itself without widening normal discovery.

Tool schema is fenced by a fingerprint. When a connected client carries a stale fingerprint, Forge returns a bounded schema-change error and requests reinitialization. The stale transport is preserved until the replacement initialize supersedes it; closing the transport before the host sees the reset would turn a recoverable schema change into namespace loss.

## Process Runtime

A managed Process has one stable process record and exact process identity. The Runtime records spawn state, output paths, completion state, resource claims, and lease references. `process_get`, `process_wait`, `process_logs`, and `process_cancel` attach to the same Process and never mean “run the command again.”

Short predictable commands may finish inside a small interactive window. Known-long commands return their handle immediately. Process startup avoids duplicate persistence and identity probes on the hot path where the same evidence can be captured once.

## Repository and checkout fencing

Registered execution binds to immutable repository and checkout identity. There is no checkout-wide workspace writer (`#713` / `#725`). Claims model the exact physical resource being touched (`path:<checkoutId>:<relative>`, Git index/HEAD/refs, build caches, device UDIDs, GUI input, external sessions) through one canonical conflict authority (`src/runtime/resources/claims/conflicts.ts`): unrelated files, same-file disjoint regions, concurrent readers, and distinct hardware/external resources progress concurrently in one canonical checkout. Ephemeral unregistered workspaces use a separate bounded authority and never masquerade as a registered repository.

## Call graph and resource-claim matrix (`#725`)

All public entry paths converge on one canonical lease store (`src/runtime/resources/leases/store.ts`) and one canonical overlap authority (`src/runtime/resources/claims/conflicts.ts`):

| Domain / Entry Path | Canonical Owner | Resource Claims & Mode | Concurrency / Contention Contract |
| --- | --- | --- | --- |
| **Repository reads & context** (`read_repository_file`, `repository_get/list`, `rh_context`) | Direct read fast-path | None (read-only) | Unlimited concurrent reads (2/4/8/12+ verified) without write-lease contention or dirty-fingerprint blocking. |
| **SafePatch source edits** (`applySessionlessSafePatch`) | `src/runtime/repositories/safe-patch.ts` | `path:<checkoutId>:<relative>` (`write`) + region CAS | Independent files and same-file non-overlapping regions edit concurrently; stale same-region edits fail locally without clobbering. |
| **Unified Process Runtime** (`execute_command`, `process_get/wait/logs/cancel`) | `src/runtime/execution/process-runtime/resource-claims.ts` | Read-only → `readonly_fast_path`; path-scoped → `path:<checkoutId>:<relative>`; opaque write → `repo-content:*` | Exact paths run concurrently; terminal state transitions use bounded `process-terminal-cas` retry (`10ms` poll, `1500ms` cap) without false `LOCK_HELD` races. |
| **Check & Build observers** (`run_check`, `checkHostBuildCpu`) | `src/runtime/execution/checks/`, `host-build-admission.ts` | `effects.reads` input-bound observer; `build-cache:<repo>:xcode-derived-data:<path>`; `host-service:ios-build` | Unrelated edits do not stale scoped check evidence; distinct build caches run in parallel while ancestor/child caches serialize; CPU/memory overload returns recoverable `HOST_RESOURCE_PRESSURE`. |
| **Structured Git & Remote Refs** (`repositoryGitStatus/Diff/Commit/Branch/Merge`) | `src/runtime/repositories/structured-git.ts` | `git-index:<checkoutId>`, `git-head:<checkoutId>`, `git-refs:<repoId>`, `remote-ref:<repoId>:<remote>:<ref>`, `remote:<repoId>` | Explicit-path commits (`--only -- ...paths`) isolate staged paths; `restoreExplicitIndex()` detects concurrent `HEAD` advances and resets only requested paths instead of overwriting `.git/index`. |
| **Computer / Browser / Device & Plugins** (`plugin_action_execute`) | `src/runtime/plugins/store.ts`, `ios-device-ownership.ts` | Simulator `host-service:ios-simulator-test:udid:<UDID>`; Device `host-service:ios-physical-device:udid:<UDID>`; GUI `provider-state:desktop_operator`; Browser `provider-resource:browser:<sha256>`; Provider config `provider-state:<provider>`; Read-only device queries `repo-state: read` | Distinct Simulator UDIDs, physical device UDIDs, browser sessions/tabs, and unrelated provider actions run in parallel; `computer` and `desktop_operator` mutually fence desktop GUI input; wildcards fence all scoped children. |
| **Public Facades & Standalone Recovery** (`rh_status`, `rh_inbox`, `rh_access`, Recovery MCP) | Gateway / Standalone Recovery | Read-only facades take no write lease; Recovery uses its isolated Recovery lock | Read-only status/inbox never blocks on repository writes; Recovery never shares mutable authority with ordinary repository execution. |

## Check reuse

Check identity includes the relevant repository/check-out scope, content revision, check definition, environment/toolchain fingerprint, timeout contract, and reuse scope. Matching callers become subscribers to the same physical execution or valid result. Dirty content invalidates the reuse contract.

## Runtime service and releases

One OS-managed Forge Runtime service reads the active whole-release authority and starts exactly one Runtime Root. Candidate verification happens before an explicitly authorized activation. Runtime/source coherence is a release fact, not something ordinary repository commands are allowed to rewrite.

## Recovery path

Standalone Recovery is independent from the primary MCP endpoint. It verifies Runtime ownership, release coherence, authenticated MCP behavior, and optional external reachability. Sustained local failure can trigger bounded whole-Runtime restart attempts; if those are exhausted, an independently attested previous whole release and its SQLite backup may be restored under the Recovery lock.

## External tunnel

Cloudflare or Tailscale terminates outside the Runtime and points at the configured loopback endpoint. Tunnel health and local Runtime health are separate evidence classes. A tunnel outage alone cannot authorize Runtime rollback.

Detailed code boundaries are in [Implementation](Implementation). Normative behavior lives in current source, public APIs, static architecture checks, and focused tests; architecture decisions and acceptance evidence are tracked in Forge-native Requirements.
