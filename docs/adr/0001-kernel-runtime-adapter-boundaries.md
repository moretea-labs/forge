# ADR 0001: Kernel / Runtime / Adapters Boundary and Commercial Decoupling

- Status: Accepted
- Date: 2026-12-17

## Context
Forge is evolving into a general-purpose, local-first commercial MCP runtime. Historically, domain logic, transport adapters, and CLI helpers grew inside `src/` and `adapters/mcp/`, producing cross-layer coupling and oversized dispatchers.

## Decision
1. **Strict layer direction**:
   - `packages/protocols/*`: transport- and platform-neutral wire contracts (no Node/Bun host runtime imports).
   - `packages/kernel/*`: pure domain models, state transitions, and public `api/index.ts` boundaries. Sibling Kernel modules and external callers must consume `api/index.ts`, never internal `domain/`, `application/`, or `infrastructure/` paths.
   - `packages/plugin-runtime/*`: provider-neutral registries and ports (no concrete adapters or `src/runtime/*` imports).
   - `src/runtime/*`: control plane, persistence owners, process runtime, and composition roots.
   - `adapters/*`: transport and external provider implementations (MCP, Computer, Browser).
2. **Commercial decoupling**: never hardcode personal paths, personal accounts, local project IDs, or private API profiles inside Forge source code.
3. **Zero-cycle & shrinking-debt enforcement**: production TypeScript must maintain 0 file-level import cycles, enforced by `scripts/check-runtime-architecture.mjs` and `scripts/check-candidate-architecture.ts`. Legacy debt ledgers (`Kernel -> src`, `Runtime -> CLI`, `Adapter -> CLI`) may only shrink and are currently at zero.

## Consequences
- High-complexity MCP gateway routers are decomposed into cohesive operation handlers behind declarative dispatch maps (starting with `rh-project-requirement-operations.ts`).
- Remaining composition-root edges (`src/runtime/root/computer-*` -> `adapters/computer/*`) are tracked as explicit future inversion work to clear the last layer-level cycle.
