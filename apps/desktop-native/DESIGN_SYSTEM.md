# Forge Client Design System (Single Authority)

Authority: #743 (Detailless Task-first Autonomous Work System) & #649.
This document is the **sole** UI & visual contract for `apps/desktop-native`.

## 1. Core Principles
- **Detailless by default, observable on demand.** Show L0/L1 outcomes, current stage, blockers, and direct decisions first; fold L2–L4 plans, timelines, and diagnostics into `ForgeDisclosureRow` or on-demand Inspector.
- **Cursor / Linear-class macOS native chrome.** Content-first, quiet, flat, dual-theme symmetric (`Precision Porcelain` Light + `Precision Graphite` Dark), Canvas-on-Glass (translucent sidebar + clean matte workspace canvas).
- **Zero SaaS card walls.** No stacked `ForgeSurfaceCard` boxes, no drop shadows on layout containers, no double tab bars, no legacy beveled AppKit buttons/pickers.
- **Single language & single icon family.** Unified Chinese UI copy across navigation, headers, and controls; native macOS SF Symbols (`12.5–13pt`, `.regular`/`.medium`) exclusively.

## 2. Shell & Navigation Invariants
- **Single router (`DetaillessDestination`)**:
  - 核心工作区：`对话` (`bot`)、`活动` (`activity`)、`工作流` (`workflows`)、`待我确认` (`inbox`)
  - 更多资源：`工作区` (`project`)、`知识` (`knowledge`)、`扩展` (`plugins`)、`用量` (`usage`)
  - 底部固定：`设置` (`settings`)
- **Unified 44pt single-row top bar (`ForgePageShell`)** across **every** destination including `对话` — left page/thread title + optional single neutral badge or task pill, right compact actions. Zero two-row breadcrumb headers.
- **On-demand Inspector (`⌘]`)** on `对话`: closed by default, trailing split only when opened (`进度` / `附件` / `改动` / `记忆` / `能力`).

## 3. Five Golden Primitives (`Sources/ForgeNative/DesignSystem/`)
1. `ForgePageShell` — unified 44pt single-row header + matte `canvasOpaque` container.
2. `ForgeListContainer` + `ForgeListRow` + `ForgeSectionHeader` — hairline-separated open-canvas rows.
3. `ForgeOpenSection` — borderless, cardless form/settings section.
4. `ForgeDisclosureRow` — hairline-separated L0/L1 row with inline L2–L4 expansion.
5. `ForgeMetaBadge` (non-task metadata) / `ForgeStatusPill` (task execution only) + `ForgeInlineEmptyNotice`.

## 4. Automated Governance Gates (`ForgeDesignGovernanceTests`)
- Zero `ForgePalette` references (100% `ForgeTheme`).
- Zero `ForgeSurfaceCard` / `ForgeDisclosureCard` containers.
- Zero `ForgeGlyph` / Tabler SVG split.
- Zero legacy `.buttonStyle(.bordered/.borderedProminent/.borderless/.link)`, `.pickerStyle(.segmented)`, `.toggleStyle(.checkbox)`, `.textFieldStyle(.roundedBorder)`, or SwiftUI `.ultraThinMaterial`/`.regularMaterial` slabs.
- Zero legacy dual routers (`detaillessSurfaceOverride`, `ForgeSidebarDestination`).
