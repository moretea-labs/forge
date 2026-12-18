# Forge Client 架构与性能

2026-12-15 · 范围涵盖 ForgeNative、ForgeExtensionHost、ForgeBrowserHost 和 Rust 桥接。界面规范见 [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md)。

## 用户任务与数据归属

用户可以直接委托任务、离开后从活动页找回、处理决策、核对交付，再继续修改。项目提供上下文，切换项目不应改变全局任务集合。

| 用户问题 | 读取与写入位置 | 异常处理 |
| --- | --- | --- |
| 我委托了什么 | GlobalActivityStore 保存完整分页快照，GlobalRequirementActivity 按 Requirement ID 获取详情 | 总数变化、重复 ID 或分页不完整时保留上次快照并提示刷新 |
| 现在是否在执行 | 结合任务修订、Runtime 观察和实际进程，历史运行单独展示 | 运行记录不能证明仍在执行。修订或 checkout 不匹配时停止使用旧观察 |
| 需要我做什么 | UserRequestsStatusStore、NativeWorkspace+Inbox 和 UserRequestDecisionActions 共享产品决策 | 登录、授权及破坏性确认回到原操作。校验提交回执与后续读取，无法确认时禁止自动重发 |
| 如何继续 | 按任务、Bot、会话、项目与仓库身份匹配线程。ThreadStorageEngine 管理会话索引与正文，ThreadPersistenceActor 负责持久化 | 独立任务不继承当前仓库。启动恢复需区分草稿、已发送和结果未知 |
| 定时任务属于哪里 | AutomationWorkspaceStore 维护列表归属、加载状态和错误。工作流、定时任务共用自动化入口 | 操作前核对仓库、任务 ID、更新时间和启用状态，操作后重新读取。跨仓库同名任务不可混用 |

## 调用与渲染路径

- `ForgeWindowRouter.shared`（`ForgeWindowRoute` 强类型枚举）统一承载 Shell 导航、侧栏/检查器/浏览器分栏切换、命令面板、Bot Spotlight 与消息跳转，替代零散的 `NotificationCenter` 广播。
- `ForgeShellView` 协调导航与历史。`BotChatView` 提供结果、待确认事项和简短进度，`AgentSessionView` 展开轨迹与检查器。两者共用会话和任务，并发执行态由 `ExecutionSessionRegistry` 按 `threadId` / `botId` 隔离。
- `NativeWorkspace` 协调刷新。`WorkspaceDomainStores` 分开项目、活动、授权请求、自动化和设置等状态。`AgentStreamState` 承载高频更新，`BotStreamingRowView` 只接收流状态、形象与操作回调。菜单与侧栏共用待决策投影。
- `ThreadStorageEngine` + `ThreadPersistenceActor` 负责会话索引与按需正文的后台序列化写入，并由 `ThreadSQLiteIndexStore`（SQLite WAL + FTS5 `unicode61`）同步维护全文检索索引，供命令面板跨未加载历史对话异步防抖检索。
- Bot 和 Agent 用 `LazyVStack` 和消息 ID 展示正文。`ForgeExtensionHost` 缓存 Markdown 与 SDUI 解析（`ForgeContentParseCache` / `ForgeSDUIDocumentCache`），`SandboxedWebHostView` 比对原始输入短路无效 HTML 重包装、提供 30s `invokeHost` 超时回收并在 `WebContent` 终止时复位。`ForgeBrowserHost` 使用弱引用脚本代理、唯一可取消等待器 ID、串行持久化与严格 `Content-Length` 边界校验。
- `ForgeBridge` 与 `ForgeBridgeTransport` 共同构成唯一子进程边界：`ForgeBridgeReadCoalescer` 仅在校验 `ok == true` 后缓存、通过 `invalidationEpoch` 与写前后双失效防脏缓存回填并支持 `bypassCache`；`ForgeBridgePersistentWorker` 按 `generation` 与有序 `AsyncStream` 投递响应并支持只读取消帧。Rust 端 `worker.rs` 将阻塞 stdio 隔离到独立 OS 线程并限制并发，`mcp_client.rs` 采用 singleflight 会话握手池、`AtomicU64` 请求 ID、多事件流式 SSE 解析并禁止超时重放非幂等写操作。
- Rust 的 `native_bridge/global_activity.rs` 负责全局查询和执行观察，`bot_tasks.rs` 负责登记与修订，`workflows.rs` 负责工作流能力。客户端不创建另一套任务台账。

## 性能与并发工程红线

- **零主线程/事件循环阻塞**：禁止在 Swift `@MainActor`、Rust Tokio worker 或 Node/Bun 事件循环执行同步 SQLite/磁盘/FileManager syscall、CLI 探测、阻塞 stdio、或 PNG/Base64 编码；热点状态（如 `checkoutRootIsGitWorktree`、runtime endpoint/token、`codex` 路径）须缓存并在变更/出错时失效。
- **消除 N+1 与无界并发**：独立查询用 `async let` / `tokio::try_join!` 并行；批量场景提供服务端批量或过滤参数（如 `autopilot_statuses`、`plugin_id`、`search_query`）；分页/多仓拉取用 `TaskGroup` / `Semaphore` 限制并发（4–8）；降级 fallback 仅限明确不支持错误，禁止在超时/故障时触发 N 倍重试放大。
- **渲染与 Store 订阅纪律**：禁止在 `body` 内创建 Combine publisher 或重复解析 JSON/HTML；高频输入（⌘K 搜索词、草稿、地址栏）须局部化并做 80–150ms 防抖；拆分领域子 Store 移除根 `@ObservedObject` 时必须逐项核对读取属性归属，避免静默失去响应。
- **懒加载与 SQLite 安全不变量**：未加载/已逐出 stub（`!loadedThreadIds.contains(id)`）严禁写入 payload 文件；空判断用 `hasMessages`；复制会话须重生成消息主键；SQLite 批量写入在单事务内复用 prepared statements，只读连接设 `busy_timeout`，`LIKE` 回退转义 `%`/`_`/`\`；并发本地 JSON 写入使用唯一原子临时文件加写锁。

## 双语国际化与禁止硬编码规范（`zh-Hans` / `en`）

- **禁止新增硬编码 UI 文案**：所有用户可见字符串（标题、按钮、菜单、占位符、Tooltip、状态标签、空态、错误提示）必须通过 `L10n.t("domain.key")` 或带格式参数的 `L10n.t("domain.key", arg...)` 引用，严禁在 Swift 源码中直接写死中文或英文界面文案。
- **双语资源 1:1 对齐**：新增或修改任何文案 Key 时，必须在 `Sources/ForgeLocalization/Resources/zh-Hans.lproj/Localizable.strings` 与 `Sources/ForgeLocalization/Resources/en.lproj/Localizable.strings` 中同步维护成对条目，禁止空值、重复 Key 或单语缺漏；Key 统一采用小写点分域命名（`common.*`、`nav.*`、`settings.*`、`sidebar.*`、`shell.*`、`palette.*`、`menubar.*`、`bot.*`、`agent.*`、`tasks.*`、`workflow.*`、`extensions.*`、`browser.*`）。
- **实时语言切换与枚举设计**：界面语言由 `ForgeLanguageStore.shared`（支持「跟随系统 / 简体中文 / English」，经 `\.locale` 与 `\.forgeLocaleId` 环境值透传）实时驱动，切换无需重启；枚举类（如 `SettingsTab`、`CommandPaletteCategory`、`DetaillessDestination`）的 `rawValue` 必须使用稳定 ASCII 标识符，展示文案统一通过计算属性 `title` 读取 `L10n.t(...)`。
- **测试写法与自动防回退门禁**：契约测试不得通过 `source.contains("中文文案")` 断言硬编码字面量，应改为校验本地化 Key 或运行时 `L10n.t(..., language: .zhHans / .en)` 解析结果。`ForgeLocalizationTests` 强制校验中英双表 100% 键一致性与运行时切换；`ForgeArchitectureGovernanceTests.testHardcodedChineseStringLiteralRatchet` 为只降不升棘轮门禁，每次存量迁移后必须同步下调上限直至清零。

## 变更验证

用 swift test --package-path apps/desktop-native 验证状态、消息归属、导航及布局约束。ForgeArchitectureGovernanceTests 检查观察范围、零主线程同步 JSON 写盘（全部经 ThreadPersistenceActor 串行执行）、禁自然语言关键词拦截（HL-03，仅保留显式 slash/按钮本地确定性路由）、全局 busy 扩散上限（HL-02）、进程入口和文件规模。新 ForgeNative、ForgeExtensionHost 文件默认最多 500 行，既有文件遵守各自上限。Rust 使用 cargo test --release --locked --manifest-path apps/desktop-native/bridge/Cargo.toml。

安装脚本在构建前和签名后核对提交与源码。安装后核对 ForgeSourceRevision、签名、唯一进程以及同包桥接的真实读回。保留同一窗口尺寸、语言、主题和数据条件下的对比截图，覆盖 Bot、Agent、活动、收件箱、自动化和侧栏。

## 待实测的性能目标

在同一机器、同一提交的 Release 版本上，分别准备千条消息、千条任务、多任务同时更新、断线恢复和长时间运行。用 Instruments 的 Time Profiler、SwiftUI 和 Allocations 检查主线程、视图更新及内存曲线。记录输入事件到文字可见、缓存页面切换到内容可见、搜索到结果更新的样本数和 P95。建议目标依次为 50、150、100 毫秒。检查 60 Hz 下 16.7 毫秒的帧预算和重复操作后内存是否持续增长。当前没有足够数据量化提速比例。
