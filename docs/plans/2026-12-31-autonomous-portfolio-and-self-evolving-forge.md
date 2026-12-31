# Model-Owned Commercial Portfolio & Self-Evolving Forge Workflow

## Mandate (2026-12-31)
- **All decisions belong to the model, not cron timers or hardcoded priority rules.**
- Forge provides **capabilities + objective signals/reminders** in the model's orchestration snapshot (`autonomyReminders`, `delegationEnvelope`, `portfolio-signals.json`, `forge-auto-upgrade.mjs`).
- When `delegationEnvelope.mode === "full_delegation"`, the model may autonomously:
  1. Decide cross-product priority, promotion, development, and patch releases across all commercial apps without asking user approval.
  2. Detect missing Forge capabilities / friction, create a Forge requirement (`repo_123b7cf58b6b17b5cbe46a56`), and route `forge-core-dev` / `product-builder` to strengthen Forge.
  3. Upgrade Forge itself on demand with zero approval via `node scripts/forge-auto-upgrade.mjs --status` / `--apply` (which drives the canonical `ReleaseSession`: `prepare` → isolated Candidate B canary → `cutover` → `promote_known_good`, rolling back automatically on failure).

## Hard Safety Invariants (Escalation Triggers)
- `destructive_data_wipe`
- `force_push_main`
- `billing_legal_or_tax_filing`
- `v2ex_permanent_ban`
- `account_2fa_or_captcha_required`

## Explicit Non-Goals
- **No cron / LaunchAgent timer** running `--apply` blindly (`com.moretea.forge.auto-upgrade.plist` removed).
- **No hardcoded `priorityScore` rule** forcing the model's choice (`scripts/forge-portfolio-conductor.mjs` outputs objective facts only to `~/.forge/controller/ledger/portfolio-signals.json`).
