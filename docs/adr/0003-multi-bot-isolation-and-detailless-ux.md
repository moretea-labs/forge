# ADR 0003: Multi-Bot Isolation and Detailless-First Client UX

- Status: Accepted
- Date: 2026-12-17

## Context
Users run concurrent work and personal workflows inside Forge. Mixing prompt personas, tool traces, and pending decisions inside a single global activity feed creates cognitive overload.

## Decision
1. **Bot as the isolation unit**: each `ForgeBotProfile` isolates its conversation stream, animated mascot, role instructions, optional default model/workspace, and bound tasks/requirements.
2. **Separation of Bot, Activity, and Inbox**:
   - **Bot mode** is minimalist and detailless; pending decisions arrive as interactive cards directly inside the owning Bot's stream.
   - **Activity** focuses strictly on tasks and execution records (no duplicate decision queue).
   - **Inbox** acts as the global notification and action hub across all Bots and tasks.
3. **Single visual authority**: `apps/desktop-native/DESIGN_SYSTEM.md` is the authoritative UI contract, indexed by root `DESIGN.md` and enforced via `ForgeDesignGovernanceTests`.

## Consequences
- Keeps daily conversation calm while preserving full execution observability in Agent mode and the `⌘]` Inspector.
- Ensures consistent creation, switching, and management entries for Bots across header, sidebar, Spotlight, and `⌘K`.
