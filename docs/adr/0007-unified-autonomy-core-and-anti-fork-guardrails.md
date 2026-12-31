# ADR 0007: Unified Autonomy Core and Anti-Fork Architecture Guardrails

- Status: Accepted
- Date: 2026-12-31

## Context
Forge supports multiple entry surfaces (ChatGPT MCP, Codex/Claude MCP, Native Desktop Client, built-in `AutopilotRunner`, and multi-account external executors). As autonomy evolved, four structural forks emerged:
1. **Parallel unit dispatch gap in `Conductor`**: `findActiveConductorDispatchUnit` counted only `peerLanes` without tracking per-unit claims (`unitId`), causing duplicate assignment when multiple parallel units shared a lane, and `recordConductorOutcome` lived only at the decision level so the first finished unit invalidated sibling parallel units.
2. **Split-brain in `AutopilotRunner`**: `src/runtime/autopilot/runner.ts` hardcoded a single-checkout, implementation-only system prompt forbidding remote writes, contradicting `DelegationEnvelope` and `Playbooks`.
3. **Regex-based safety classification**: `src/runtime/autopilot/capability-guard.ts` inferred `readonly` / `remote_write` / `destructive` risk from action-name regexes rather than explicit Capability and Plugin Manifest metadata.
4. **Vertical business coupling in core code**: site/app-specific operations (such as `agent-device-jd-search.ts` inside the generic iOS device driver) accumulated inside `src/runtime/`, violating Forge's Thin Core / Detailless Platform architecture.

## Decision
1. **One Unified Autonomy Core across every entry surface**:
   - **World State + Pluggable Playbooks** (`orchestration_snapshot`, `assets/playbooks/*.json`, `<controllerHome>/config/playbooks/`, `<repoRoot>/.forge/playbooks/`).
   - **Unit-Level Parallel Conductor** (`src/runtime/bots/conductor.ts`): every admitted work unit carries an independent lifecycle (`status: pending | claimed | completed | failed`, `claimedBy`, `claimedAt`, `outcome`). Concurrent workers receive distinct `unitId`s via `activeUnitIds` / `claimConductorUnit`, and `recordConductorOutcome(..., { unitId })` records per-unit outcomes and seals the parent `decision.outcome` only once all admitted units reach a terminal state.
   - **Mode-Agnostic `AutopilotRunner` (`src/runtime/autopilot/runner.ts`)**: hydrates the repository's canonical `DelegationEnvelope` and active `Conductor` unit into its system prompt so local API runs, external MCP sessions, and multi-account dispatchers obey one unified authority and can autonomously switch work modes (`discover`, `design`, `implement`, `verify`, `release`, `grow.learn`, `grow.act`, etc.) within user-authorized boundaries.
   - **Manifest-Driven Effect Guard (`src/runtime/autopilot/capability-guard.ts`)**: resolves risk strictly from explicit `getCoreCapabilityExecutionSchema(...)` and `getFirstPartyPluginAdapter(...)` manifest metadata, failing closed (`remote_write` or denied for undeclared/destructive actions) with zero action-name regex heuristics.
2. **Physical Deletion of Vertical Core Coupling**:
   - Physically delete `src/runtime/plugins/ios/agent-device-jd-search.ts` and remove `agent_device_jd_search` from `ios-agent-device.ts` and `agent-device-manifest.ts`.
3. **Permanent CI-Blocking Anti-Fork Guardrails (`scripts/check-runtime-architecture.mjs`)**:
   - Enforce deletion of `agent-device-jd-search.ts` and forbid vertical e-commerce/social-app filenames inside `src/runtime/plugins/` and `src/runtime/bots/`.
   - Forbid regex-based action-risk heuristics (`READONLY_PLUGIN_ACTION_RE`, `REMOTE_WRITE_CAPABILITY_ACTION_RE`, `DESTRUCTIVE_PLUGIN_ACTION_RE`) in `capability-guard.ts`.
   - Require `AutopilotRunner` to consume `resolveEffectiveDelegationEnvelope` and forbid regressing to the hardcoded implementation-only prompt.
   - Require `claimConductorUnit` and `activeUnitIds` in `conductor.ts` to protect unit-level parallel dispatch.

## Remaining Migration Ratchet
Legacy vertical or deterministic fallback modules that still have active callers or concurrent Writer work are tracked for subsequent deletion-first extraction into external MCP servers, Playbooks, Workflow Packages, or Micro-Apps:
- `src/runtime/bots/growth-learning.ts` (extract to growth Playbook / external MCP)
- `src/runtime/workflows/first-party/release-growth.ts` (extract to installable Workflow Package)
- `src/runtime/extensions/presets/investment-tracker.ts` (move to external Micro-App template / test fixture)
- `src/runtime/bots/lane-scheduler.ts` & `src/runtime/bots/stage.ts` (retain strictly as deterministic fallback until full Conductor takeover retires static scoring)
- `apps/desktop-native/Sources/ForgeNative/ProjectAutopilotPolicyStore.swift` (converge local `UserDefaults` cache onto Runtime `DelegationEnvelope` as sole writer)
