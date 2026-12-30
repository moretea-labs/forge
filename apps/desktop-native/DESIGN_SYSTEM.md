# Forge Client V4 Design System

## 1. Product Positioning & Differentiation
Forge Client is an **autonomous multi-Bot command center**, not a generic single-thread chat wrapper. First glance immediately communicates three unique capabilities:
1. **Multi-Bot Autonomous Team & Live Outcome Stream (`Mission` / 指挥台)**: Active Bot team switcher with live running/decision status, progressive multi-bubble conversational feedback (short/ordinary replies are never wrapped into MD document cards), inline decision cards, and an on-demand Inspector (`⌘⌥I`).
2. **Goals & Delivery Pipeline (`Goals` / 目标与交付)**: Unified requirements, delivery stages, and verification status.
3. **Automation & Memory Flywheel (`Flywheel` / 飞轮)**: Workflows, schedules, and memory→workflow promotion.

## 2. 3-Space Information Architecture (`DetaillessDestination`)
- **Primary spaces (`primaryCases`, 3)**:
  - `Mission` (`.bot`, `⌘1`) — multi-Bot command center & live outcome stream
  - `Goals` (`.requirements`, `⌘2`) — requirements & delivery pipeline
  - `Flywheel` (`.workflows`, `⌘3`) — automation, schedules & memory promotion
- **Contextual takeover**: Browser runs as a right-rail live takeover drawer (`⌘⇧B`) or popout window (`⌘⌥B`), never as a cluttered top-level nav row.
- **Secondary destinations (`secondaryCases`)**: `Workspaces` (`.project`), `Knowledge` (`.knowledge`), and `Extensions` (`.plugins`) are converged into `⌘K` Command Palette, the `More Tools` menu, and `Settings`.
- **System (`utilityCases`)**: `Settings` (`.settings`, `⌘,`).

## 3. Surface, Typography & Motion Rules
- **Dual-theme symmetry**: `Precision Porcelain` (Light) and `Precision Graphite` (Dark), 100% `ForgeTheme` tokens.
- **Flat open-canvas Chrome**: Avoid SaaS card walls, stacked `ForgeSurfaceCard` boxes, and legacy AppKit bordered controls/materials.
- **Conversational multi-bubble replies**: `BotMarkdownReaderSheet.shouldPromoteToDocumentCard(_:)` promotes only genuinely long structured documents; ordinary replies render directly as concise progressive bubbles.
- **Unified icon family**: Rounded Lucide vector icons (`ForgeIcon` / `ForgeLucideIcon`) proportional to text (`ForgeRhythm`), zero raw `Image(systemName:)` in `UI/`.
- **Unified custom scrollbar**: `ForgeScrollView` with short, thin, theme-aware capsule thumbs.

## 4. Automated Governance Gates (`ForgeDesignGovernanceTests`)
- Zero hardcoded dark-only locks, zero legacy `ForgePalette`/`ForgeSurfaceCard`/`ForgeGlyph`/material tokens.
- Enforces the 3-space IA (`primaryCases == [.bot, .requirements, .workflows]`, `libraryCases.isEmpty`).
- Enforces `MissionCommandStripView` presence on the Mission landing screen (`BotChatView`).
- Enforces conservative MD document card promotion (no wrapping short replies).
- Enforces `ForgeIcon` usage and zero `.menuStyle(.borderlessButton)` in `UI/`.
