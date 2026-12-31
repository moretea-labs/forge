# ADR 0005: Model-Owned Conductor, Pluggable Playbooks, and Unified Delegation Envelope

- Status: Accepted
- Date: 2026-12-31

## Context
As Forge evolved to support autonomous multi-stage software delivery (product discovery, design, implementation, verification, release convergence, and growth/ASO), strategic mode selection accumulated inside `src/runtime/bots/lane-scheduler.ts` via hardcoded role IDs (`product-planner`, `product-discoverer`, `qa-hardener`, `growth-operator`), magic priority scores, and fixed stage state machines. This inverted Forge's core principle ("the model decides intent; Forge owns deterministic execution, safety boundaries, and evidence") and fragmented autonomy boundaries across repository policy, release policy, growth flags, and desktop client `UserDefaults`.

## Decision
1. **Pluggable Playbook Catalog (`src/runtime/bots/playbooks.ts` + `assets/playbooks/*.json`)**:
   - Work modes (`discover`, `design`, `triage`, `implement`, `verify`, `release`, `grow.learn`, `grow.act`, `maintain`, plus custom user/plugin playbooks) are defined as data assets with `effectClass`, `resourceProfile`, `suitableWhen`, `exitEvidence`, `parallelizableWith`, and `guidance`.
   - Override precedence is deterministic: built-in neutral assets < `<controllerHome>/config/playbooks/*.json` < `<repoRoot>/.forge/playbooks/*.json`.
   - Bot profiles declare `playbooks` capabilities instead of binding runtime dispatch to hardcoded role IDs (legacy IDs remain only as backward-compatible fallback).
2. **Unified Delegation Envelope (`src/runtime/bots/delegation-envelope.ts`)**:
   - `BotRepoPolicy.delegationEnvelope` becomes the single canonical authority for autonomy boundaries: `mode` (`supervised | bounded_auto | full_delegation`), `maxEffectClass` (`readonly | workspace_write | remote_write`), `allowedPlaybooks` / `deniedPlaybooks`, `allowParallelUnits` / `maxParallelUnits`, `releasePolicy` (synced with `releaseSubmitPolicy`), `growthPolicy`, `autopilotPolicy` (synced with Desktop Client), `escalationTriggers`, and `expiresAt` (fail-closed degradation to `readonly` on expiry).
3. **Model-Owned Conductor & Deterministic Admission (`src/runtime/bots/conductor.ts`)**:
   - Expose `orchestration_snapshot`, `list_playbooks`, `upsert_playbook`, `delete_playbook`, `conductor_decide`, `conductor_outcome`, `conductor_history`, `get_delegation_envelope`, and `set_delegation_envelope` via `bot.control` (zero new top-level MCP tools).
   - The LLM reads World State (`orchestration_snapshot`) and submits structured decisions (`conductor_decide`) choosing work modes, targets, and parallel work units. Forge deterministically checks the Delegation Envelope, host pressure, and claim/requirement conflicts, emitting structured escalations when user approval is needed and recording real outcome verdicts (`conductor_outcome`) to close the feedback loop.
   - In `model_owned_auto` mode (no explicit `stage` lock), active admitted Conductor units take dispatch precedence (`promptSource: 'forge_conductor'`). Existing `lane-scheduler` remains strictly as deterministic fallback when `stage` is locked or no active Conductor decision exists.
4. **Native Desktop Client Alignment**:
   - `ProjectAutopilotPopover` hydrates from and syncs `delegation_envelope` to Runtime so ChatGPT, Codex, CLI, and Desktop Client share one authority.
   - `ProjectStageGovernanceSection` surfaces Model Auto switching (`stage: null`), effective Delegation Envelope badges, and the latest Conductor decision + outcome metrics.

## Consequences
- Models can genuinely switch between product design, implementation, verification, release, and growth — or run disjoint units concurrently — within explicit user-authorized boundaries.
- Methodology and workflows stay pluggable and project-customizable without editing Forge runtime code.
- Deterministic safety, resource protection, unknown-effect reconciliation, and human escalation remain intact.
