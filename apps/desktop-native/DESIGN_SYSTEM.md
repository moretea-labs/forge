# Forge Client Design System (Single Authority)

Authority: #743 (Detailless Task-first Autonomous Work System) & #649.
This document is the **sole** UI & visual contract for `apps/desktop-native`.

## 1. Core Principles
- **Detailless Bot vs. On-Demand Agent.** `Bot` mode (`clientMode == .bot`) is a Dot/Grok-inspired pure conversational surface (borderless header, greeting & starter pills, hover-only message actions, zero tool/token/activity clutter; background progress lives in the menu bar). `Agent` mode (`clientMode == .agent`) exposes full execution traces, `inlineActivityStrip`, and `⌘]` Inspector. Show L0/L1 outcomes, current stage, blockers, and direct decisions first; fold L2–L4 plans, timelines, and diagnostics into `ForgeDisclosureRow` or on-demand Inspector.
- **Cursor / Linear-class macOS native chrome.** Content-first, quiet, flat, dual-theme symmetric (`Precision Porcelain` Light + `Precision Graphite` Dark), Canvas-on-Glass (translucent sidebar + clean matte workspace canvas).
- **Craft / Amie surface tactility, zero SaaS card walls.** Flat open-canvas lists by default; floating composers, popovers, and inline decision cards use `forgeElevatedSurface` (hairline + top-edge inner highlight + calibrated ambient shadow). No stacked `ForgeSurfaceCard` boxes, no double tab bars, no legacy beveled AppKit buttons/pickers.
- **Single language & single rounded icon family.** Unified Chinese UI copy across navigation, headers, and controls; Lucide `24x24` rounded-stroke vector icons (`ForgeIcon` / `ForgeLucideIcon`, `.round` caps & joins) calibrated to Leafspan's icon-to-text proportions.

## 2. Shell & Navigation Invariants
- **Single router (`DetaillessDestination`)**:
  - 核心工作区：`对话` (`bot`)、`任务` (`requirements`)、`自动化` (`workflows`)（待处理决策直接内嵌于 Bot 对话流与任务详情）
  - 任务作为统一进展主视图（支持树形/看板双视图与右侧详情分栏，内置运行时观测与 Autopilot 状态），实时活动流作为右侧滑出面板（`ActivityCornerPanelView`）。自动化包含工作流和定时任务，命令面板与 Bot 卡片直接打开对应分栏。
  - 更多资源：`工作区` (`project`)、`浏览器` (`browser`)、`知识` (`knowledge`)、`扩展` (`plugins`)（用量统计已收敛至 `设置 -> 用量`）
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

## 5. 去 SaaS 化、组件预览与全局滚动条规范
- **UI 交互代替多文字标题文案介绍**：禁止在弹窗、卡片或页面头部堆砌多行 SaaS 标题、副标题与操作说明文案；优先使用悬浮提示（`.help(...)`）、状态点、紧凑微徽标（`ForgeMetaBadge`）与直接交互反馈承载说明。
- **组件预览完全自适应 + 外部悬浮操作**：`ForgeInstalledComponentPreview` 按声明式组件实际渲染高度自适应展开（不固定小弹窗截断内容），关闭/操作按钮统一悬浮置于组件容器外部。
- **全局统一短细浅色滚动条（`ForgeScrollView`）**：所有垂直滚动区域统一使用 `ForgeScrollView`，隐藏 macOS 原生粗滚动条（即使系统开启“始终显示滚动条”），以短比例（最高 36% 视口）、细胶囊（`3pt` 静息 / `4.5pt` 悬停）、浅色半透明渲染，并通过 `ForgeTheme.scrollThumb` / `scrollThumbHover` 严格区分亮色（`Precision Porcelain`）与暗色（`Precision Graphite`）模式。

## 6. 圆润图标与图标-文字比例对齐规范（对标 Leafspan）
- **开源圆润图标体系（Lucide Icons）**：`ForgeIcon` 统一基于 `lucide-react`（ISC 协议、`24x24` viewBox、`lineCap = .round`、`lineJoin = .round`、`strokeWidth = 1.85`）渲染为 Retina `NSImage` 模板图，替代生硬直角几何图标；`Sources/ForgeNative/UI/` 禁止直接使用裸 `Image(systemName:)`。
- **图标与文字比例（`ForgeRhythm`）**：参照 Leafspan `HorizontalRhythm`（约 `1.04x` 黄金比例），侧栏导航图标 `13.5pt` 配 `13.0pt` 文字（固定 `16pt` 光学槽位、`8pt` 间距），紧凑图标 `12.5pt` 配 `12.0pt` 文字，工具栏图标 `14.5pt`（`28pt` 命中目标），折叠/下拉箭头 `10.0pt`。
- **单图标光学微调与居中对齐**：通过 `ForgeLucideIcon.opticalSize(for:base:)` 与 `opticalVerticalOffset` 对密度偏高或重心偏下的图标（如 `x`、`plus`、`zap`、`alertTriangle`、方向箭头）做 `0.5–1.0pt` 光学缩放与垂直基线补偿，保持外层布局框对齐且视觉重心一致。

## 7. 多 Bot 隔离、新建与管理入口规范
- **按 Bot 严格隔离**：每个 `ForgeBotProfile` 拥有独立的 `botId`、形象动效（`mascotStyle`）、定位标签（`roleSummary`）、专属提示词（`systemInstructions`）、可选默认模型/工作区（`defaultProvider` / `defaultModel` / `defaultRepoId`）以及归属对话列表（`threads(forBot:)`）。切换对话时自动同步归属 Bot；删除非默认 Bot 时自动清理空白草稿并把非空历史对话归入默认助手。
- **统一的新建与管理入口**：
  - **Bot 模式顶栏切换器**：提供当前 Bot 快速切换、每行 `Bot` 编辑入口、`+ 新建 Bot`（弹出 `BotEditorSheet`）以及 `管理 Bot 实例`（直达 `设置 -> Bot 协作`），同时顶栏保留单手 `新对话 (⌘N)` 入口。
  - **Agent 模式侧栏头部**：在「最近对话」顶部提供当前 Bot 切换菜单（仅展示当前 Bot 对话）、`+` 新建 Bot 与 `slidersHorizontal` 管理入口。
  - **设置 -> Bot 协作（管理中心）**：采用无卡片墙的 `ForgeListContainer` 统一管理全部 Bot 实例（切换、配置、删除）与新建入口。
  - **Spotlight 与命令面板（⌘K）**：底部与命令列表同步支持 Bot 切换、新建与管理深链。
