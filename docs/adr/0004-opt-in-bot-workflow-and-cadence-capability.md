# ADR 0004: Opt-in Bot Workflow Binding and Mechanical Cadence Capability

- Status: Accepted
- Date: 2026-12-17

## Context
External auto-advance loops calling Forge MCP can fall into local detail-polishing loops without stepping back for requirement analysis, problem framing, or outcome review. At the same time, Forge follows a Thin Forge principle: core MCP execution must remain workflow-neutral and must never impose a default development methodology or mandatory guidance on ordinary tool calls.

## Decision
1. **Pure Opt-in Capability (`bot.control`)**: Expose runtime Bot execution profiles and mechanical phase-cadence sessions through `capability_execute` (`capability_id: "bot.control"`). Forge ships with **zero built-in bots, zero default workflows, and zero default guidance**.
2. **Bot as Configuration & Binding Shell**: A runtime `BotExecutionProfile` stored under `<controllerHome>/config/bots/profiles.json` (automatically included in controller settings backup/restore) holds only `botId`, display `name`, optional `roleSummary`, `systemInstructions`, `defaultRepoId`, optional `workflowId` binding to a first-class Workflow asset, and optional `cadencePolicy`.
3. **Mechanical Thin-Forge Cadence Engine**: When a Bot opts into a `cadencePolicy`, Forge tracks objective turn counters, phase elapsed time, periodic cadence intervals, and consecutive same-target churn (anti-spin) in `<controllerHome>/bots/runs/<runId>.json`. When a budget or trigger fires—or when an explicit/Scheduler `session_shift` arrives—Forge deterministically advances `activePhase` and emits the next phase directive while leaving all semantic reasoning to the caller model.
4. **Zero Global Pollution**: Ordinary MCP calls without `bot.control` remain 100% unchanged, and the top-level MCP tool surface remains fixed at 18 tools.

## Consequences
- External MCP sessions and native clients can share custom Bot profiles and bound Workflows through one canonical runtime boundary.
- Users can configure personal or team-specific Bots (such as a product-development Bot with personal rules and forced direction shifts) in instance data without contaminating Forge's generic runtime.
