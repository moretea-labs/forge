# ADR 0006: Capability-Backed Micro-App Subsystems and Extension Convergence

- Status: Accepted
- Date: 2026-12-31

## Context
Forge accumulated five overlapping extensibility concepts (built-in SaaS adapters, user HTTP plugins, external MCP servers, workflow/playbook/skill assets, and client presentation components/subsystems). Meanwhile:
1. Subsystems declared `permissions.allowedCapabilities` and a `native_bundle` UI mode, yet runtime execution (`invokeSubsystemAction`) only ran static SQL templates, and `native_bundle` had no native loader in `ForgeExtensionHost`.
2. The desktop client sidebar hid the Subsystems/Extensions entry whenever zero subsystems were enabled, and Settings contained no link to Extensions, making Extensions appear missing.
3. Generative UI components had no direct promotion path into persistent sidebar Micro-Apps.

## Decision
1. **Physical Removal of `native_bundle` Stub**:
   - Remove `native_bundle`, `nativeBundleId`, and `nativeBundleTrust` from `SubsystemUIMode` / `SubsystemUISpec` and `ForgeExtensionHost`. Supported subsystem UI modes are strictly `sdui` and `sandboxed_web`.
   - Rename `NativeBundleTrustSpec` to `ExtensionTrustSpec` for shared extension attestation.
2. **Capability- and Workflow-Backed Micro-App Execution (`src/runtime/extensions/micro-app.ts`)**:
   - `SubsystemActionSpec` supports exactly one backend per action: `sqlTemplate` (isolated SQLite), `capability` (`capabilityId` + `action` + `staticArguments`), or `workflowId`.
   - Save-time and invoke-time validation enforce `manifest.permissions.allowedCapabilities` (wildcards forbidden; self-invocation of `controller.extensions` forbidden) and `readOnly` boundaries.
   - `core-capability-adapter.ts` injects governed `executeCapability` and `executeWorkflow` executors into `query_subsystem`, `invoke_subsystem`, `query_bot_tool`, and `invoke_bot_tool`.
3. **Generative UI → Pin as Micro-App (`pin_component_as_subsystem`)**:
   - Promote any saved component into a standalone `tier1_hot` Micro-App Subsystem (`sdui` or `sandboxed_web`) via `controller.extensions` `pin_component_as_subsystem` and the desktop client's `Pin as App` button in `ForgeInstalledComponentPreview`.
4. **Always-Discoverable Client Navigation & Micro-App Context**:
   - Always render the Subsystems/Micro-Apps section in `ForgeSidebarToolsSection` (with an `Apps & Extensions…` entry even when 0 subsystems are enabled) and add a direct shortcut in `SettingsWorkspaceView` under `AI & Connections`.
   - Surface bound action kinds (`SQL` / `CAPABILITY` / `WORKFLOW`) and granted capabilities in `ForgeExtensionDetailSheet` and `SubsystemDirectWorkspaceView`, and pass structured Micro-App context when invoking the floating assistant dock.
5. **Strategic 5→2 Extension Convergence**:
   - External service integrations belong in external MCP servers and standard CLIs (not new hand-written core SaaS adapters); Forge Core owns physical host bridges (Git/Process/Browser/iOS/Desktop), credential brokering, Delegation Envelopes, and durable receipts.
   - Reusable experiences converge onto declarative assets (Playbooks/Workflows) and AI-generatable Micro-Apps (`sdui` / `sandboxed_web`).

## Consequences
- No dead `native_bundle` stubs remain in protocol, runtime, or SwiftUI host layers.
- Users and LLMs can create real capability-backed Micro-Apps (release dashboards, growth consoles, personal trackers) without modifying the native SwiftUI host.
- Extensions and Micro-Apps are always discoverable from both the main sidebar and Settings.
