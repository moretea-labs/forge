## Problem

<!-- What user or maintainer problem does this solve? -->

## Change

<!-- Keep this bounded. Explain important compatibility and safety decisions. -->

## Verification

<!-- List exact commands and outcomes. Do not write only “tests pass”. -->

- [ ] Focused tests
- [ ] `npm run check:type`
- [ ] Documentation/release checks when applicable

## Risk and rollback

<!-- Note migrations, remote/destructive effects, release impact, or why none apply. -->

## Checklist

- [ ] No secrets, private source, runtime state, local jobs, logs, generated worktrees, or personal paths are included.
- [ ] No personal usernames, signing identities, private/portfolio repo names, commercial provider presets, or vendor-locked provider checks are hardcoded in shared code (`node scripts/check-oss-generalizability.mjs` passes).
- [ ] User-facing behavior and documentation agree.
- [ ] Tests cover behavior changes.
- [ ] The change does not weaken authorization or repository-scope boundaries.
