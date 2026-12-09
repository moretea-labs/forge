# Operations

Use this page to choose the right operational path. Avoid replaying writes merely because a request timed out; first inspect Process, WorkflowRun, Job/Run, and runtime effect state.

## Normal checks

1. Confirm the selected repository and checkout.
2. Check Controller and repository readiness.
3. Inspect the exact Process, WorkflowRun, Job/Run, or external-effect receipt before retrying an operation.
4. Run the smallest focused validation first.
5. Record exact evidence before finalizing or releasing.

## Runtime incidents

- Primary MCP unavailable but Recovery reachable: use the independent Recovery channel to verify the Forge Runtime service, local endpoint, authenticated MCP flow, and external tunnel separately.
- External 502/503: distinguish tunnel transport, local Runtime health, and authenticated MCP failures before restarting anything.
- Release drift: stop activation and compare source commit, immutable whole-release manifest, service definition, release authority, SQLite backup binding, and running Runtime revision.
- Stuck work: use watchdog and maintenance diagnostics before deleting state or killing processes.

## Operational policy defaults & safe overrides

Forge keeps lifecycle governance **local-first**, **bounded**, and **provider/transport neutral** across all MCP, CLI, and client surfaces.

| Domain | Supported Default | Safe Override Scope | Non-Negotiable Invariant |
| --- | --- | --- | --- |
| Volume headroom | Warning `< 50 GiB`, Critical `< 30 GiB`; maintenance state write reserve `16 MiB` | Controlled test probe via `withStorageCapacityProbeOverride` / `statfsReader` | Fail closed (`FORGE_STORAGE_HEADROOM_LOW`) before multi-step mutations when proven insufficient; never fill host disk in tests |
| Direct MCP & command output | Inline externalization `64 KiB`, preview `4,096` UTF-16 code units; command output default `128 KiB` (`1 KiB`–`1 MiB`) | Per-call `maxOutputBytes`, `result_read` `cursor`/`limit` (`1..500`), `result_search` `limit` | UTF-8/UTF-16 boundary safe; explicit truncation marker; tampered payloads fail closed (`OUTPUT_HANDLE_FINGERPRINT_MISMATCH`) |
| Result Store retention | TTL `7 days`, `maxRemovals=1,000`, `maxScan=20,000` | `ttlMs` (`>= 60s`), `maxRemovals`, `maxScan`, `protectedResultIds` | Active/protected references are never evicted; cross-session/principal reads fail closed (`RESULT_ACCESS_DENIED`) |
| Generated cache & browser artifacts | Checkout cache grace `6h`, iOS/Xcode cache `1h`, browser uploads `24h`, screenshots `7d`; scan `1,000`, removals `8` (browser `16`) | `graceMs`, `maxEntries`, `maxRemovals` per maintenance pass | Active caches and release evidence remain protected; unknown occupancy skips deletion |
| Quarantine retention | `30 days`, max `200` entries, max `256 MiB` | Bounded retention options per pass | Only explicitly quarantined paths are eligible; never deletes unowned user files |
| Control-plane SQLite (`control-plane-sqlite-maintenance-v2`) | Passive WAL checkpoint (`PASSIVE`), audit prune chunks `500` rows, offline vacuum threshold `64 MiB` or `20%` reclaimable | `allowVacuum: false` (live default), `minimumReclaimableBytes`, `minimumReclaimableRatio`, `compactControlPlaneDatabaseOffline` | No live exclusive `VACUUM`; backup (`VACUUM INTO`) and restore verify `integrity: 'ok'` and reset reusable readers |
| Progress authority & Issue sync | Compact `current_contract_only` reads; explicit `includeComments: true` opt-in; evidence-only comments | Opt-in comment readback; per-project authority (e.g. GitHub Issue/Project vs Forge Requirement/Plan + Markdown) | Remote body writes require CAS precondition (`expectedUpdatedAt` / `expectedBodySha256`) and post-write readback |

## Canonical owner mapping

Cross-cutting operational governance delegates to existing canonical substrate owners rather than creating parallel schedulers, ledgers, or databases:

| Concern | Canonical Code Owner | Related Issue Family |
| --- | --- | --- |
| Storage headroom, baseline & low-disk probe | `src/runtime/shared/storage-capacity.ts` | `#742`, `#731`, `#736` |
| Bounded maintenance, cleanup & quarantine | `src/runtime/recovery/maintenance-executor.ts`, `src/runtime/maintenance/cleanup.ts`, `src/runtime/recovery/quarantine-retention.ts` | `#742` |
| Generated cache & iOS build retention | `src/runtime/control-plane/generated-cache-retention.ts` | `#742`, `#741` |
| Control-plane SQLite maintenance & backup/restore | `src/runtime/control-plane/persistence/sqlite-store.ts` | `#742`, `#377` |
| Result Store, Unicode slicing & externalization | `src/runtime/evidence/result-store.ts`, `adapters/mcp/runtime-gateway/bounded-result-runtime.ts`, `src/runtime/repositories/command-process.ts` | `#742`, `#732`, `#734` |
| Delivery identity receipts & read-only status | `src/runtime/release/delivery-identity-receipts.ts`, `adapters/mcp/runtime-gateway/project-capability.ts` | `#741` |
| GitHub Issue CAS sync & compact contract reads | `src/runtime/plugins/github-client.ts`, `src/runtime/plugins/github-adapter.ts` | `#742`, `#740` |
| Concurrency & resource arbitration | `src/runtime/control-plane/execution/` | `#725` |
| Events, plugins, autopilot & client consumption | `src/runtime/events/`, `src/runtime/plugins/`, `src/runtime/autopilot/` | `#718`, `#744`, `#723`, `#743` |

## Detailed runbooks

Operational incidents, recovery evidence, and unresolved defects are tracked on the relevant GitHub Issue/Project. This page keeps only stable operator-facing behavior.
- [Troubleshooting](Troubleshooting)
- [Release process](Releases-and-Upgrades)
