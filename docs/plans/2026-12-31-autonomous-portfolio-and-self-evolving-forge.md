# Autonomous Commercial Portfolio & Self-Evolving Forge Workflow

## Mandate (2026-12-31)
The owner delegated full autonomous decision-making authority across all commercial products and Forge itself:
1. **Commercial Portfolio Autonomy**: Forge + models decide cross-product priority, development focus, SEO/ASO/community promotion, and patch releases without asking for per-action authorization.
2. **Capability-Gap Self-Evolution**: Whenever an agent or workflow encounters a missing Forge capability during execution, Forge records a capability gap Requirement and routes it to `forge-core-dev` / `product-builder` to implement, test, and land on `main`.
3. **Zero-Approval Forge Self-Upgrade & Cutover**: When `main` advances ahead of the running immutable Runtime release, Forge can autonomously verify and switch releases via the canonical `ReleaseSession` state machine (`prepare_runtime_release_session` → `advance_runtime_release_session` [isolated Candidate B canary → cutover → soak → `promote_runtime_release_session_known_good`], rolling back automatically on any verification failure).

## Three-Layer Loop

### Layer 1 — Commercial Portfolio Conductor (`full_delegation`)
- Enabled via `delegationEnvelope` in `~/.forge/controller/config/bots/profiles.json` across:
  - `repo_a41499b4f066c928bf319374` (肾宝保, live 1.1.0)
  - `repo_21712be862868339083670ec` (Avela, live 1.0.7 — 5.0★/6 reviews; growth & safe unpause)
  - `repo_local_c091b50567ea4c50b1d65303cc2aa38c` (TempoVela, live 1.5)
  - `repo_local_d21a4228986b4b4397a1eda5af099a5d` (Leafspan, live 1.5)
  - `repo_local_3e861df1da87436b92c2bac0e6bb9ef3` (ShinkokuSnap, Japan tax-season MVP sprint)
  - `repo_9be290a87b845c3ab86e7664` (Moretea Lab Studio Website & cross-product growth hub)
  - `repo_20505fc7f4e54c82a801e4d0` (Avela Site SEO)
  - `repo_123b7cf58b6b17b5cbe46a56` (Forge itself)
- Envelope defaults: `mode: "full_delegation"`, `maxEffectClass: "remote_write"`, `allowParallelUnits: true`, `maxParallelUnits: 2`, `releasePolicy: "auto_submit_patch"`, `growthPolicy.allowExternalPublish: true`.
- Hard safety invariants kept in `escalationTriggers`: `destructive_data_wipe`, `force_push_main`, `billing_legal_or_tax_filing`, `v2ex_permanent_ban`, `account_2fa_or_captcha_required`.

### Layer 2 — Capability-Gap Self-Evolution
1. Detect friction / missing tool / recurring failure during any commercial or growth run.
2. Upsert a concise Forge Requirement on `repo_123b7cf58b6b17b5cbe46a56` describing the exact missing capability and acceptance check.
3. Dispatch `forge-core-dev` / `product-builder` to implement on `main`, preserve unrelated dirty files, run focused verification, and commit cleanly.

### Layer 3 — Autonomous Forge Self-Upgrade (`scripts/forge-auto-upgrade.mjs`)
- Entry point: `node scripts/forge-auto-upgrade.mjs [--status | --dry-run | --apply] [--commit <sha>] [--min-lag <n>]`
- Reads active Runtime `sourceCommit` via the local Recovery helper (`runtime_status`) and compares against `main` HEAD (`git rev-list --count <active>..<target>`).
- Refuses to cut over if an un-terminalized ReleaseSession is already in flight or if the target commit does not exist in `repo_123b7cf58b6b17b5cbe46a56`.
- In `--apply` mode, calls `prepare_runtime_release_session` and `advance_runtime_release_session` through the canonical Standalone Recovery transport, relying on isolated Candidate B canary verification and automatic rollback to Stable A if anything fails.
- Appends every check/upgrade event as JSONL to `~/.forge/controller/audit/auto-upgrade-history.jsonl`.
