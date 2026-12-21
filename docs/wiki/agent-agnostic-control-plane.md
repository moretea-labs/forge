# Forge Agent-agnostic Control Plane

Status: proposed / implementation in progress. Canonical progress: [#739](https://github.com/moretea-labs/forge/issues/739). This document describes architecture, not a second progress ledger. Latest Issue decisions and AGENTS.md govern execution.

## Objectives and observed baseline

Any authorized agent (ChatGPT, Gemini, AWS Quick, Forge Client) can discover capabilities, resolve a project, resume unfinished work and deliver evidence without a mandatory repository picker or relying on its chat history. The model owns intent and planning; Forge owns deterministic execution, permission, resource coordination and recovery.

Observed 2026-12-06: current source and the connected installed Runtime both expose the frozen 18-tool public controller schema with fingerprint `444941fe1ce958f4`, but matching schema does not imply matching handler generation. The connected installed Runtime is an older immutable generation sourced from commit `51915ceb19e8cb109f9f51cfb5db159134464a82`; it reports self-coherent source/release state yet still returns `REPOSITORY_AMBIGUOUS` for unscoped `rh_context` discovery. An isolated Runtime started from current source passes the same request through a real MCP client with instance-scoped read-only discovery, Top1 `controller.status`, and a bounded `rh_status.runtimeGeneration` projection. Treat this as installed-generation/cutover skew, not a second schema authority, and do not activate a Runtime merely to make behavior converge. Earlier broad execution-intent search ranked unrelated phone/mail actions and one plugin reported degraded despite global readiness; source-level ranking regressions now cover English/Chinese core execution and recovery intent. External Quick calls to `list_tasks` / `inspect_task` previously failed, but their exact endpoint/cache was not verified; hosted Quick/Gemini/ChatGPT acceptance remains required after an authorized Runtime cutover. No claim that all proposed subsystems are missing.

## Boundaries and authority

| Layer            | Ownership                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| Client/Agent     | user goal, product judgement, code and review                                                             |
| Gateway          | authenticated transport, stable contract, discovery and target routing                                    |
| Semantic context | Project/Requirement/Plan optional context; Forge-native Requirements sole development progress authority          |
| Execution        | native Process/Job, Scheduler/Workflow, resource claims, Git CAS and external-effect reconciliation       |
| Infrastructure   | Mac current execution target; other nodes only by explicit routing decision; plugins, devices and storage |
| Evidence         | Git, actual check results, native execution receipts; derived views, no new authority                     |

Retired Work/WorkHandle must not return. Do not add task tables, a second scheduler, mandatory Plan gates, or per-action progress receipts. Do not activate a new runtime merely because source is changed.

## P0 — discovery, routing and continuation

1. Instance-scoped read-only capability search and exact schema lookup without selecting an arbitrary repository. Discover controller/core contracts; repository-local plugin capabilities require a resolved target. Explicit invalid repo/checkout fails closed. Discovery never grants execution rights. Preserve contract identities; do not resurrect unknown tool names.
2. Improve intent ranking with exact IDs, word/phrase matches, bounded domain aliases (including Chinese), evidence-based evaluation; avoid broad plugin/display-name terms dominating. Start deterministic; measure top-3 precision and recall before considering embeddings. Preserve existing Apple/browser intent and exact schema behavior. See #732 for schema completeness.
3. Resolve Project -> Source -> Repository -> Checkout -> branch using registered aliases/tags, explicit scope, and advisory PKS/history. Read-only ambiguous requests may return candidates and reasons; effects require unique policy-allowed identity. Never auto-switch execution nodes or branches. Project is not necessarily a repository.
4. Continuation is a bounded read-only projection of existing facts: owning Issue/latest decision, optional requirement revision, resolved checkout, current HEAD, active Process/Job handles, verified receipts, remaining work/blockers and next decision. No new task ID or lifecycle. On timeout/EOF inspect original handle/request identity and reconcile unknown effects before retry. Continue independent work when safe. Use native process get/wait/logs rather than fabricated task APIs.
5. Stable facade/schema manifest, useful typed errors and client-side rediscovery; distinguish transport, dispatch, execution, validation and remote delivery. `rh_status` projects a bounded Runtime generation identity (generation/revision, source commit/release revision, no source path) so a stable schema fingerprint is not mistaken for proof that two clients are on the same handler generation. Client E2E across actual authorized endpoints is required before claiming live closure.

Acceptance: multi-repository unscoped discovery works; invalid explicit target fails closed; exact ID and schema still work; unrelated plugin does not crowd out core execution/status in top 3; Chinese/English cases and Apple/browser regression pass; ambiguous write fails closed; interrupted agent reattaches without duplicate effect; GitHub delivery evidence matches actual commit/remote HEAD. Track acceptance in #739 and linked specialist Issues, not this document.

## P1 — runtime convergence

- Concurrency (#725): native resource-specific claims for paths, Git index/ref, caches, device and runtime; CAS and fencing at real mutation boundaries, lease recovery, resource admission and starvation monitoring. No coarse lock for unrelated work; preserve existing policy and validate overlap.
- Autonomous progression (#723, #313, #718): use existing scheduler/workflow/event owners; events wake bounded work after dependency/review/receipt/resource release; periodic patrol is fallback, not another dispatcher. Provider/session replacement preserves native identities. Human inbox only for real decisions. Transport failure is distinct from execution failure.
- Product quality: derive acceptance from latest Issue and project rules. For repeated UI defects inspect shared components and related screens; preview and adjust rather than defaulting to UI automation. Preserve deliberate exceptions and user constraints.
- Cognitive/PKS: separate current facts from product constraints and reusable lessons. Store provenance, scope, confidence, revision, negative feedback and expiration; retrieval advisory, never write permission. PKS readable knowledge, not duplicate execution truth.
- Observability (#300): correlate Issue, request/trace, process/job, result and commit. Separate runtime, database, scheduler, plugin, device and transport health; expose evidence freshness and affected scope. Track first-write time, delivery latency, calls/tokens per delivery, recovery time, duplicate effects, human intervention and blocked-time ratio. Baseline before targets.
- Resource lifecycle: owner/TTL/quota for Forge-created temporary files, builds, previews and logs; only reclaim inactive, unreferenced, safe resources. Preserve uncommitted code, active sessions and unknown effects.
- Release: retain independent Recovery and exact-source Candidate/Stable gates, schema compatibility and rollback. Source delivery does not imply deployment.

## P2 — client experience

Client surfaces user tasks: Chat, Projects, Activity, Inbox, Settings; internal handles visible in diagnostics rather than mandatory choices. Default no selected project where operation permits. Existing #649 owns client integration/acceptance. Avoid client-specific runtime forks or scheduler duplication.

## Implementation order

P0 global discovery/ranking and regression tests -> target resolution -> continuation projection -> actual cross-client acceptance. P1/P2 remain coordinated with existing specialist issues (#723 #725 #718 #313 #300 #732 #649). Work on independently deliverable slices; do not duplicate their specifications or progress. Record exact source commit and check results in owning Issue.
