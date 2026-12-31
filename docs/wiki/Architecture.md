# Architecture

Forge is organized around one rule: **the client decides intent; Forge owns deterministic local execution state and safety boundaries.** ChatGPT can choose how much reasoning or planning a task needs, while Forge keeps repository identity, execution, evidence, and Runtime authority coherent.

## System map

```text
ChatGPT / CLI / local UI
        |
        v
Authenticated MCP transport
        |
        v
Gateway + bounded 19-tool controller surface
        |
        +---- Direct reads / Direct Edit / explicit ephemeral workspace
        |
        +---- Managed Process Runtime ---- commands / checks
        |            |
        |            +---- Process record + output + completion receipt
        |            +---- Claims / Leases / exact process identity
        |
        +---- Scheduler / WorkflowRun ---- long-lived or dependency-aware execution
        |            |
        |            +---- Process/resource coordination
        |            +---- optional isolated workers where a real boundary requires them
        |
        v
Controller Home + repository state + evidence

One Canonical Forge Runtime
        |
        +---- whole-release authority
        +---- Runtime ownership / readiness / MCP
        +---- independent standalone Recovery outside the primary failure domain
```

## Major boundaries

### Client and tool surface

The public controller `tools/list` is a bounded 19-tool surface. Atomic repository, Git, plugin, browser, iOS, artifact, recovery, credential, Autopilot, and maintenance handlers may remain registered internally, but model-facing access goes through the stable direct tools, `capability_execute`, `plugin_action_execute`, or the `rh_*` facades instead of adding top-level choices. Managed credential authorization is routed through `rh_access.credential_*`; Requirement Autopilot is routed through `rh_project.autopilot_*`. Truly obsolete aliases are still retired at their source definitions rather than merely hidden.

### Repository identity

Every registered-repository execution is bound to a stable `repoId` and an explicit `checkoutId`. The current working directory cannot silently override that identity. Explicit unregistered workspace execution is a separate authority and does not create a repository registration behind the user's back.

### Direct versus scheduled execution

A small, understood action can stay Direct. Long-running or dependency-aware execution uses the Scheduler, WorkflowRun, and Process Runtime; isolated workers or worktrees are mechanisms for real execution or Git boundaries, never a second task/progress authority.

### Process Runtime

Repository commands and checks have one managed process lifecycle. Starting a command creates one Process identity; later status, wait, log, and cancel calls attach to that same process instead of spawning it again. Resource claims and leases protect conflicting writes without globally serializing unrelated repositories.

### Verification and evidence

Evidence is bound to repository identity, checkout, revision, command/check definition, and environment where applicable. Equivalent checks may coalesce or reuse valid evidence. A content or environment change invalidates stale evidence rather than silently reusing it.

### MCP session lifecycle

A client session is a transport boundary, not a work owner. If the canonical tool schema changes, a stale session receives a bounded `MCP_TOOL_SURFACE_CHANGED` reinitialization signal while its transport remains alive long enough for the host to initialize the replacement session. The replacement initialize then supersedes the old session. A schema fence must not make the entire Forge namespace disappear from the host conversation.

### Runtime and release authority

One Canonical Runtime owns the active local execution authority and one whole-release identity. Runtime source, release manifest, service definition, process ownership, and readiness must agree. Standalone Recovery is intentionally separate so the primary MCP process cannot be its own only recovery mechanism.

## Autonomous orchestration (Model-Owned Conductor)

In autonomous operation, **the LLM owns strategic decisions** (switching between discovery, design, triage, implementation, verification, release convergence, growth learning/action, or running disjoint units in parallel), while **Forge owns deterministic World State, Playbook asset loading, Delegation Envelope enforcement, and resource admission**:

- **World State snapshot** (`bot.control` `orchestration_snapshot`): projects requirement funnel, active/stale runs, host pressure, release facts, available Playbooks, effective Delegation Envelope, and Conductor decision/outcome history.
- **Pluggable Playbook catalog** (`assets/playbooks/*.json`, `<controllerHome>/config/playbooks/*.json`, `<repoRoot>/.forge/playbooks/*.json`): defines work modes, effect classes, resource profiles, exit evidence, and methodology guidance as replaceable data assets rather than hardcoded runtime rules.
- **Unified Delegation Envelope** (`get_delegation_envelope` / `set_delegation_envelope` / `set_repo_policy`): single authority for autonomy mode (`supervised` / `bounded_auto` / `full_delegation`), effect ceiling (`readonly` / `workspace_write` / `remote_write`), parallel unit cap, release policy, growth external-action permission, autopilot budget, and expiry (degrading fail-closed to `readonly`).
- **Deterministic Admission & Fallback** (`conductor_decide` / `conductor_outcome`): admits parallel disjoint work units, rejects conflicting path/requirement claims or overloaded heavy-local units, escalates policy-boundary requests for user approval, and keeps deterministic lane scheduling only as an advisory/offline fallback.

## Extensibility & Micro-App Subsystems

Forge converges extensibility around two clear pillars (see [ADR 0006](../adr/0006-micro-app-subsystems-and-extension-convergence.md)):

- **Core host bridges + external MCP/CLI**: Forge Core focuses on irreplaceable local physical capabilities (Git, Process, Browser, iOS, Desktop), credential brokering, Delegation Envelopes, and durable receipts. External SaaS integrations use external MCP servers or standard CLIs rather than growing core adapters.
- **Capability-backed Micro-Apps & Generative UI**: Subsystems run strictly as `sdui` or `sandboxed_web` (no `native_bundle` stub) and each action binds to one governed backend: isolated SQLite (`sqlTemplate`), a granted Forge capability (`capability`), or a governed Workflow (`workflowId`). Saved Generative UI components promote into standalone sidebar Micro-Apps in one click via `pin_component_as_subsystem`.

## Concurrency model

- Different repositories can run independently under global capacity limits.
- Multiple model Writers may work concurrently in the canonical checkout via semantic-intent concurrency: read latest source and diff before writing, preserve compatible/unrelated edits, and reconcile overlaps semantically rather than serializing on checkout-wide dirty markers.
- Concrete mutation boundaries (path claims, Git index/refs, build/test caches, device locks, and external side effects) are coordinated via native Resource Claims, Leases, Git CAS, and Conductor admission control.
- Shared checks can single-flight and reuse evidence rather than repeat physical execution for each session.

## Authority

Current source, public Kernel/domain APIs, static architecture checks, and focused tests define executable behavior. Product requirements, progress, and acceptance evidence live in Forge-native Requirements. Git history is the archive; this public page is explanatory, not a second engineering authority.
