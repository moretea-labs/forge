# ADR 0002: Thin Rust Bridge and Domain-Isolated Desktop Client

- Status: Accepted
- Date: 2026-12-17

## Context
The native macOS client (`apps/desktop-native`) pairs a SwiftUI UI (`ForgeNative`) with a Rust bridge (`apps/desktop-native/bridge`). Over rapid iteration, `bridge/src/main.rs` grew to ~9,000 lines and began duplicating projection merging and validation logic already owned by the TypeScript Runtime, while `NativeWorkspace` accumulated 26 extension files sharing mutable state.

## Decision
1. **Rust Bridge as thin host proxy**: `apps/desktop-native/bridge` owns IPC/JSON-RPC transport, macOS Keychain access, local encrypted vault operations, and native host capabilities. Semantic projection merging and business validation belong solely in the TypeScript Runtime.
2. **Incremental modular decomposition**: as modules in `bridge/src/main.rs` are touched, extract cohesive submodules (`local_vault`, `managed_keychain`, `native_bridge/*`, `runtime_rpc`, `project_semantics`) under existing file-budget ratchets.
3. **Domain Store isolation in SwiftUI**: high-frequency state domains (Execution, LiveActivity, Inbox, Bot conversation streams) migrate from shared `NativeWorkspace` `@Published` fields into dedicated domain stores to minimize view invalidation and improve testability.

## Consequences
- Prevents drift between Rust bridge behavior and canonical Runtime semantics.
- Reduces SwiftUI rebuild fan-out when background tasks or streams update.
