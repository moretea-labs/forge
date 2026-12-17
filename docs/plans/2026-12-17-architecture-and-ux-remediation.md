# Forge 全栈产品设计、架构与实现深度重构需求登记（2026-12-17）

> 本文件登记 2026-12-17 全栈四维审计发现的全部 P0 / P1 / P2 问题及其可验证验收目标，并同步本次重构与静态验证的真实状态。

## 需求总览与验收目标

### Wave 1 — P0 高危安全、数据完整性、死锁与核心交互断点

#### REQ-01（P0 · 产品设计与交互）：Bot ↔ Agent 模式切换显性化与顶栏 Popover/新对话修复
- **范围**：`BotChatView+Header.swift`, `BotComposerPanel+Routing.swift`, `AgentSessionView.swift`, `ForgeShellView.swift`
- **验收目标**：
  - [x] Bot 模式下对话顶栏常驻低噪音 `Bot / Agent` `ForgeSegmentedControl`（`bot.header.modeToggle`），与 `routingPopoverCard` 解耦；Agent → Bot 返回胶囊始终可用。
  - [x] `新对话 (⌘N)` 提升为 `BotChatView+Header` 顶栏独立 `ForgeFlatIconButton`（`bot.header.newThread`）。
  - [x] 消除同一按钮链式挂载双 `.popover` 的冲突，`历史对话` 使用独立锚点按钮（`bot.header.threadHistory`）。
  - [x] `sidebarCollapsed` 使用 `@SceneStorage("forge.v4.sidebarCollapsed")` 持久化。

#### REQ-02（P0 · 产品设计与交互）：统一 `浏览器` 全局右侧栏工作台模型与顶栏精简
- **范围**：`ForgeShellView.swift`, `ForgeShellView+Navigation.swift`, `ForgeSidebarContextList.swift`, `ForgeSidebarNavigationSections.swift`, `BrowserSplitDrawerSlot.swift`, `BrowserWorkspaceView.swift`, `BrowserPageToolsMenu.swift`
- **验收目标**：
  - [x] 统一 `isBrowserOpen` 高亮与 `lastNonBrowserDestination` 返回状态，关闭或切换浏览器工作台时恢复先前页面而非强行跳回 `.bot`。
  - [x] `BrowserWorkspaceView` 44pt 顶栏将书签/历史/下载/Profile/缩放等工具收敛至 `BrowserPageToolsMenu` 单 Popover 溢出菜单。

#### REQ-03（P0 · Swift 持久化）：消除静默清零、100 条截断孤儿与 `persistDurable()` 丢脏标记
- **范围**：`ThreadStorageEngine.swift`, `NativeWorkspace.swift`, `NativeWorkspace+Persistence.swift`
- **验收目标**：
  - [x] `conversations.json` 解码失败时隔离备份为 `conversations.corrupt-<timestamp>.json` 并向 `NativeWorkspace.error` 透出恢复提示。
  - [x] 提取共用 `restoreDirtyState(from:)`，`persistDurable()` 与 `enqueuePersistenceSnapshot` 失败路径完整恢复 `dirtyThreadIds` 与 `deletedThreadIds`。
  - [x] `threadFileURL` 通过 `sanitizedThreadFilenameComponent(_:)` 拒绝 `/`、`\\`、`\0`、`..` 路径穿越。
  - [x] 统一 `ThreadStorageEngine.maxRetainedThreads`（200），淘汰的溢出线程 ID 写入 `deletedThreadIds` 保持磁盘与 SQLite 一致。

#### REQ-04（P0 · Swift IPC 与并发）：修复 `runLaunchctl` 死锁、`ForgeApiTurn` 线程池饥饿与 `send()` 竞态
- **范围**：`ForgeBridge.swift`, `ForgeBridgeApiTurn.swift`, `ForgeBridgeTransport.swift`, `NativeWorkspace+Execution.swift`, `ExecutionSessionRegistry.swift`, `ForgeNativeApp.swift`
- **验收目标**：
  - [x] `runLaunchctl` 在 `waitUntilExit()` 前并行排空 `stdout` 与 `stderr` 并强制 5s 超时（`terminate()` → `SIGKILL`）。
  - [x] `ForgeApiTurn` 将阻塞 I/O 与 `waitUntilExit()` 迁至专用串行 `DispatchQueue`，增加 4 MB 单行上限、空闲/整体超时与 `SIGTERM`→`SIGKILL` 升级强杀。
  - [x] `ForgeBridgePersistentWorker` 增加连续超时熔断（2 次重启）与指数退避（0.25s–5.0s）；`ForgeBridgeReadCoalescer.invalidateAll()` 取消所有在途 `Task`。
  - [x] `NativeWorkspace.send()` 在每次 `await` 后按 `id` 重查线程下标；`BotExecutionSession` 持有 `activeTurnTask` 实现全阶段可取消。
  - [x] 应用退出时调用 `cancelAllSessions()` 与 `ForgeBridgePersistentWorker.shared.shutdown()`。

#### REQ-05（P0 · Rust 安全与可靠性）：修复 `path_within` 穿越、安全扫描自豁免、工具会话错位、凭证竞态与子进程泄漏
- **范围**：`apps/desktop-native/bridge/src/main.rs`, `security_scan.rs`, `local_tool_harness.rs`, `local_api_config.rs`, `brokered_credentials.rs`, `codex_turn.rs`, `workflows.rs`
- **验收目标**：
  - [x] `path_within` 拒绝 `Component::ParentDir` 并对目标与根目录做 `fs::canonicalize`；`main()` 返回 `ExitCode`。
  - [x] `security_scan.rs` 移除仓库内 `.ai/harness/policy.json` 白名单读取，仅信任 `~/.forge/config.json`。
  - [x] `LocalToolSession::call()` 改用有界读取（128 KB）与 `callId` 校验，出错立即 kill 并重置会话；子进程配置 `process_group(0)`。
  - [x] `local_api_config.rs` `delete` 在远端撤销 `.await` 后重新加载注册表再过滤落盘；`local_api_config.rs`、`brokered_credentials.rs`、`workflows.rs` 统一改为 `create_new(true)` + `sync_all()` + `fs::rename`。
  - [x] 新增 `shutdown_warm_codex_app_server()`，`start_kill()` 替换为 `kill().await`，在 `worker.rs` 与 `api_turn.rs` 退出前显式回收。
  - [x] 在 `main.rs` 实现零额外依赖的跨进程原子锁文件 RAII 守卫 `LocalJsonFileLock`（`O_EXCL`/`create_new(true)` + `0o600` + 30s 过期锁回收），并接入 `local_api_config.rs`、`brokered_credentials.rs`、`workflows.rs` 全部 JSON 持久化写路径。

#### REQ-06（P0 · 后端运行时）：修复 ESM `require()` 必崩、1,000 条需求硬悬崖与认证/OAuth 安全缺陷
- **范围**：`src/runtime/control-plane/persistence/requirement-lifecycle.ts`, `sqlite-maintenance.ts`, `src/cli/local-bridge/server.ts`, `adapters/mcp/oauth.ts`, `requirement-store.ts`, `requirement-hierarchy.ts`
- **验收目标**：
  - [x] `requirement-lifecycle.ts` 移除裸 `require('./sqlite-errors')`，改用 `sqlite-maintenance.ts` 静态导出的 `vacuumControlPlaneDatabase()`（`VACUUM` 前关闭缓存读连接）。
  - [x] `src/cli/local-bridge/server.ts` 本地控制器 Token 校验改用 `crypto.timingSafeEqual`（SHA-256 摘要等长比对）。
  - [x] `adapters/mcp/oauth.ts` 每次 `flush()` 前清理过期 `accessTokens` / 孤儿 `refreshTokens` 并限制未引用 `clients` 上限（256）。
  - [x] 新增 `src/runtime/control-plane/persistence/requirement-indexes.ts` 实现 `requirement_audit_ref_index` 与 `requirement_hierarchy_index` 二级索引表（含懒加载一次性回填与 `WITH RECURSIVE` CTE 环路保护），接入 `requirement-store.ts`、`requirement-hierarchy.ts` 与 `requirement-lifecycle.ts`，彻底消除 1,000 条需求扫描悬崖与全表扫描。

---

### Wave 2 — P1 核心架构重构、设计系统统一与性能瓶颈治理

#### REQ-07（P1 · Rust 桥接层并发与资源安全）：消除 Tokio 异步阻塞、Keychain 竞态与 Release 路径劫持
- **范围**：`local_tool_harness.rs`, `managed_keychain.rs`, `native_bridge/api_turn.rs`, `native_bridge/worker.rs`, `local_api_turn.rs`
- **验收目标**：
  - [x] `local_tool_harness.rs` 优先使用 `host.packaged_tool_script()`，`CARGO_MANIFEST_DIR` 回退严格限定 `#[cfg(debug_assertions)]`。
  - [x] `managed_keychain.rs` 以 `KEYCHAIN_LOCK` 串行化 `disable_user_interaction()` 并补充 `/Applications/Forge.app` 回退路径。
  - [x] `native_bridge/api_turn.rs` 改用有界 stdin 首行读取（1 MiB）；`native_bridge/worker.rs` 改用有界 `mpsc::channel(64)`。
  - [x] `local_api_turn.rs` 通过 `OnceLock` 复用共享 `reqwest::Client`。
  - [x] `native_bridge.rs` 全部 9 处同步 I/O / Keychain 分发分支封装为 `tokio::task::spawn_blocking`，内联单测拆分至 `apps/desktop-native/bridge/src/native_bridge/tests.rs`（同步更新安全扫描白名单断言以验证仅信任 `~/.forge/config.json`）。

#### REQ-08（P1 · Swift 架构与主线程减负）：清理双路由/Zen 死代码、消除 `@MainActor` 同步 I/O 与扩展宿主崩溃白屏
- **范围**：`WorkspaceDomainStores.swift`, `NativeWorkspace*.swift`, `ZenChangeProposal.swift`, `LocalControlPlaneStore.swift`, `ExecutionSessionRegistry.swift`, `ForgeExtensionHost/SandboxedWebHostView.swift`, `ForgeNativeApp.swift`
- **验收目标**：
  - [x] 删除 0 引用的 `ZenChangeProposal.swift` 与 `sendZenRefinement`；核实保留测试仍直接引用的 `ZenGitHubBoardStore` 与 `ForgeBridgeChildProcess`。
  - [x] `SandboxedWebHostView` 在 `webViewWebContentProcessDidTerminate` 清空全部输入缓存并触发重载，`dismantleNSView` 取消所有在途 `activeInvokeTasks`，`invokeHost` 默认 payload 对齐 `{}`。
  - [x] `GitContextStore.checkoutRoot` 移除 `@MainActor` `didSet` 同步磁盘检查；`LocalControlPlaneStore` / `ForgeBridge` 复用 `ForgeISO8601`；`LocalControlPlaneStore` SQL `IN (?, ...)` 参数化。
  - [x] `NativeWorkspace+ThreadManagement` 淘汰内存对话时同步调用 `removeIdleStreamState(for:)`。
  - [x] `ForgeNativeApp.swift` 菜单快捷键重排为连续 `⌘1–⌘6`，移除重复 `⌘8`/`⌘9` 并统一 `⌘⌥I` Inspector 快捷键。

#### REQ-09（P1 · 产品设计与设计系统一致化）：单行 44pt 顶栏统一、双 Tab 收口、术语一致与孤儿视图清理
- **范围**：`ForgeTheme.swift`, `ForgeSurfacePrimitives.swift`, `RequirementsWorkspaceView*.swift`, `ProjectWorkspaceView.swift`, `WorkflowsWorkspaceView.swift`, `KnowledgeWorkspaceView.swift`, `LibraryWorkspaceViews.swift`, `SettingsWorkspaceView.swift`, `ForgeShellView.swift`, `ForgeSidebarNavigationSections.swift`, `ForgeNativeTests/*`
- **验收目标**：
  - [x] 全站统一 `headerHeight: 44`，6 个工作区页面标题与主操作收进 `ForgePageShell` 顶栏，去除空白顶栏 + 正文重复 22pt 标题。
  - [x] `WorkflowsWorkspaceView` 消除双层 `ForgeInlineTabBar`；`SettingsWorkspaceView` 去除 SaaS 副标题段落。
  - [x] 通过统一 `@Environment(\.forgeReserveActivityCornerSpace)` 同步悬浮活动按钮显隐与顶栏预留宽度。
  - [x] 侧栏 `ForgeSidebarProjectRow` 接入 `isHidden`、`onToggleHidden` 与 `onRemove`。
  - [x] 统一 `知识` 术语、支持 100ms 防抖实时搜索并本地化 `scope.kind` 枚举显示。
  - [x] 迁移全部 5 处 `.menuStyle(.borderlessButton)` 至 `ForgeFlatMenuTrigger`，移除硬编码 `Color.black`/`Color.white` 阴影，删除 0 引用孤儿视图 `UsageWorkspaceView.swift`（保留仍被积极引用的 `RequirementBoardView.swift`、`RequirementCanvasView.swift`、`ActivitySchedulesSection.swift`），并同步更新 `ForgeDesignGovernanceTests.swift` 与 `ForgeClientDesktopFeaturesTests.swift`。

#### REQ-10（P1 · 后端性能、边界与 MCP 协议一致化）：认知图索引优化、有界缓存、ADR 0001 封口与 MCP 错误信封统一
- **范围**：`src/runtime/control-plane/persistence/cognition-store.ts`, `src/runtime/shared/bounded-ttl-cache.ts`, `src/runtime/plugins/readiness.ts`, `src/runtime/plugins/store.ts`, `src/cli/local-bridge/server.ts`, `src/runtime/control-plane/facade/types.ts`
- **验收目标**：
  - [x] `cognition-store.ts:neighbors()` 改写为两分支索引对齐的 `UNION ALL`。
  - [x] 新增 `BoundedTtlCache<K, V>` 替换 `readiness.ts`（2 处）、`store.ts`（4 处）、`local-bridge/server.ts`（1 处）共 7 处无界 `Map`。
  - [x] 修复 `src/runtime/control-plane/facade/types.ts` 4 处绕过 `packages/kernel/engineering/api/index.ts` 的越界导入。
  - [x] 全量通过 `npx tsc --noEmit`、`check-runtime-architecture.mjs`、`check-repository-hygiene.mjs`、`check-source-duplication.mjs`。
  - [x] 核实 `src/cli/chatgpt-browser/` 仍被测试引用（`chatgpt-browser-bridge-extension.test.ts`、`platform-service-manager.test.ts`），予以保留避免破坏测试。
  - [x] `adapters/mcp/runtime-gateway/router.ts` 与 `execution-tools.ts` 移除重复本地 `result()` 定义，统一复用 `result-adapter.ts`；`src/runtime/plugins/ios/remote-xpc-hid.ts` 清理全部静默 `catch {}`，仅忽略预期的 `ENOENT`/`ESRCH` 并对非预期错误输出告警日志。
