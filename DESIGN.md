---
version: "2.0"
name: Forge Native Workstation
description: A quiet, dual-theme native macOS workstation combining a minimalist Bot companion with an on-demand Codex-style Agent workbench.
colors:
  canvas: "#F7F7F5"
  surface: "#FFFFFF"
  surface-subtle: "#F1F1EE"
  surface-strong: "#E8E8E4"
  rail: "#F3F3F0"
  rail-hover: "#EAEAEE"
  rail-selected: "#E2E2E7"
  text: "#18181B"
  text-secondary: "#5C5C63"
  text-tertiary: "#8B8B94"
  text-inverse: "#F7F7F8"
  border: "#E4E4E0"
  border-strong: "#D1D1CC"
  primary: "#584EE3"
  accent: "#5E54E8"
  accent-hover: "#5046D9"
  accent-subtle: "#EFEEFF"
  success: "#237A57"
  success-subtle: "#EAF5EF"
  warning: "#946200"
  warning-subtle: "#FFF4D8"
  danger: "#B44444"
  danger-subtle: "#FBECEC"
  info: "#3567B7"
  focus: "#786FF7"
typography:
  page-title:
    fontFamily: "SF Pro Display, -apple-system, BlinkMacSystemFont, PingFang SC, sans-serif"
    fontSize: 18px
    fontWeight: 620
    lineHeight: 1.25
    letterSpacing: -0.015em
  section-title:
    fontFamily: "SF Pro Text, -apple-system, BlinkMacSystemFont, PingFang SC, sans-serif"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "SF Pro Text, -apple-system, BlinkMacSystemFont, PingFang SC, sans-serif"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
  body-strong:
    fontFamily: "SF Pro Text, -apple-system, BlinkMacSystemFont, PingFang SC, sans-serif"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.45
  meta:
    fontFamily: "SF Pro Text, -apple-system, BlinkMacSystemFont, PingFang SC, sans-serif"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.35
rounded:
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  full: 999px
spacing:
  1: 4px
  2: 8px
  3: 12px
  4: 16px
  5: 20px
  6: 24px
  8: 32px
  10: 40px
  12: 48px
  rail: 236px
  content-max: 1280px
components:
  app-canvas:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text}"
  sidebar:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.text}"
  sidebar-hover:
    backgroundColor: "{colors.rail-hover}"
    textColor: "{colors.text}"
  sidebar-selected:
    backgroundColor: "{colors.rail-selected}"
    textColor: "{colors.text}"
  secondary-surface:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.text-secondary}"
  segmented-track:
    backgroundColor: "{colors.surface-strong}"
    textColor: "{colors.text-secondary}"
  strong-divider:
    backgroundColor: "{colors.border-strong}"
    height: "1px"
  accent-selection:
    backgroundColor: "{colors.accent}"
    textColor: "#FFFFFF"
    rounded: "{rounded.sm}"
  accent-subtle-surface:
    backgroundColor: "{colors.accent-subtle}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
  accent-hover-state:
    backgroundColor: "{colors.accent-hover}"
    textColor: "#FFFFFF"
  tertiary-text:
    textColor: "{colors.text-tertiary}"
  success-notice:
    backgroundColor: "{colors.success-subtle}"
    textColor: "{colors.success}"
  primary-button:
    backgroundColor: "{colors.primary}"
    textColor: "#FFFFFF"
    rounded: "{rounded.sm}"
    padding: "{spacing.2}"
  secondary-button:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    padding: "{spacing.2}"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.4}"
  selected-row:
    backgroundColor: "{colors.accent-subtle}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    padding: "{spacing.3}"
  divider:
    backgroundColor: "{colors.border}"
    height: "1px"
  status-success:
    backgroundColor: "{colors.success}"
    rounded: "{rounded.full}"
    size: "7px"
  status-warning:
    backgroundColor: "{colors.warning}"
    rounded: "{rounded.full}"
    size: "7px"
  status-danger:
    backgroundColor: "{colors.danger}"
    rounded: "{rounded.full}"
    size: "7px"
  status-info:
    backgroundColor: "{colors.info}"
    rounded: "{rounded.full}"
    size: "7px"
  notice-warning:
    backgroundColor: "{colors.warning-subtle}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.3}"
  notice-danger:
    backgroundColor: "{colors.danger-subtle}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.3}"
  focus-ring:
    backgroundColor: "{colors.focus}"
    rounded: "{rounded.sm}"
    size: "2px"
---

# Forge Native Workstation

> This file is the repository-level design index validated by `bun run check:design`.
> For the authoritative SwiftUI implementation contract, tokens, and automated governance gates of `apps/desktop-native`, see [`apps/desktop-native/DESIGN_SYSTEM.md`](apps/desktop-native/DESIGN_SYSTEM.md).

## Overview
Forge ships a native macOS workstation (`apps/desktop-native`, **ForgeNative**) backed by a thin Rust IPC/Keychain bridge (`apps/desktop-native/bridge`) and the local-first Bun/TypeScript MCP runtime (`src/`, `packages/`, `adapters/`).

The client operates as a **single unified Mission surface** inside one window:
- **Unified Mission stream**: minimalist conversational companion (inspired by Dot and Grok Bot) with borderless header, inline interactive decision cards, unified status surface, and progress surfaced in the menu bar — with zero dual-mode (`bot`/`agent`) switching.
- **On-demand depth (`⌘]` Inspector & disclosure rows)**: reasoning traces, activity timelines, file diffs, and runtime diagnostics stay folded behind progressive disclosure or the collapsible trailing Inspector (`⌘]`).

The legacy React web console referenced in earlier revisions of this document has been superseded by `ForgeNative`.

## Core Principles
1. **Detailless by default, depth on demand.** Show outcomes, current stage, blockers, and actionable decisions first; fold plans, timelines, and diagnostics into `ForgeDisclosureRow` or the `⌘]` Inspector.
2. **De-SaaS-ification & interaction over copy.** Avoid multi-line SaaS headers, explanatory subtitles, and nested card walls inside pages or modals. Communicate through hover tooltips (`.help(...)`), status dots, `ForgeMetaBadge`, and direct UI state.
3. **Dual-theme symmetry.** `Precision Porcelain` (Light) and `Precision Graphite` (Dark) consume semantic tokens from `ForgeTheme` only; zero hardcoded ad-hoc palettes.
4. **Rounded Lucide icon family.** All UI icons in `Sources/ForgeNative/UI/` render through `ForgeIcon` (`lucide-react` 24x24 viewBox, rounded caps/joins, ~1.04x optical icon-to-text ratio). No raw `Image(systemName:)` in UI views.
5. **Unified short-thin-light scrollbar.** Vertical scroll regions use `ForgeScrollView` to hide native thick macOS scrollers and render an appearance-aware translucent capsule thumb.
6. **Multi-Bot isolation.** Each `ForgeBotProfile` isolates its conversation stream, mascot style, instructions, and optional default model/workspace, with unified create/manage entries across the header switcher, sidebar, Spotlight launcher, and `⌘K` palette.

## Single Router & Shell Grammar
- **Primary destinations (`DetaillessDestination`, 8 total)**: `对话` (`bot`), `任务` (`requirements`), `自动化` (`workflows`) (pending decisions surface inline in Bot chat stream and Task detail; task runtime observation is embedded in `TaskDetailPaneView` while global live runs stay accessible in the right-rail `ActivityCornerPanelView`).
- **Secondary resources**: `工作区` (`project`), `浏览器` (`browser`), `知识` (`knowledge`), `扩展` (`plugins`), and pinned footer `设置` (`settings`).
- **Domain-store separation**: `NativeWorkspace` delegates Knowledge, Schedules, Git changes, and Workflow Governance RPC/state transitions to dedicated `@MainActor` store operation modules (`KnowledgeWorkspaceStore`, `AutomationWorkspaceStore`, `GitContextStore`, `WorkflowGovernanceStore`).
- **Modular Rust bridge & backend persistence**: `apps/desktop-native/bridge/src/main.rs` is a thin entry/command dispatcher delegating to cohesive domain submodules (`recovery`, `semantic_projects`, `agent_extensions`, `local_api_config`, `brokered_credentials`, `security_scan`, `git_tools`, `local_tool_harness`, `llm_stream`, `codex_turn`, `local_api_turn`); backend workflow schedules live canonically under `src/runtime/workflows/schedules/`, and SQLite persistence is split into `sqlite-connection.ts`, `sqlite-records.ts`, and `sqlite-maintenance.ts` behind `sqlite-store.ts`.
- **44pt single-row top bar (`ForgePageShell`)**: consistent height and spacing across every destination; top-left sidebar toggle stays fixed.
- **Component-adapted previews**: preview modals size dynamically to fit full component content without clipping and place close/action controls outside the frame.

## Automated Design Governance
`ForgeNative` enforces its visual contract via `ForgeDesignGovernanceTests` in `apps/desktop-native/Tests/ForgeNativeTests/`:
- Zero `ForgePalette` references (100% `ForgeTheme`).
- Zero `ForgeSurfaceCard` / `ForgeDisclosureCard` card-wall containers.
- Zero legacy beveled AppKit button/picker/toggle styles or raw SwiftUI material slabs.
- Zero legacy dual routers (`detaillessSurfaceOverride`, `ForgeSidebarDestination`).
