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
- `ThreadStorageEngine` + `ThreadPersistenceActor` 负责会话索引与按需正文的后台序列化写入，并由 `ThreadSQLiteIndexStore`（SQLite WAL + FTS5 `unicode61`）同步维护全文检索索引，供命令面板跨未加载历史对话检索。
- Bot 和 Agent 用 `LazyVStack` 和消息 ID 展示正文。`ForgeExtensionHost` 缓存内容解析，负责展示组件、图表、表格和表单；`SandboxedWebHostView` 为 JS `invokeHost` 提供 30s 超时回收并在 `WebContent` 进程异常终止时复位重载状态。`ForgeBrowserHost` 负责 WebKit 标签、配置、书签、下载和本地 RPC，并在 `WebContent` 终止时记录诊断事件与唤醒挂起等待。
- `ForgeBridge` 与 `ForgeBridgeTransport` 共同构成唯一子进程边界：`ForgeBridgeReadCoalescer` 合并相同只读请求，`ForgeBridgePersistentWorker` 通过 NDJSON 请求 ID 匹配 Rust 响应（95s 超时保护 + 16 KiB 有界 stderr 环形缓冲）。Rust 端通过共享 `reqwest::Client` 与 600s TTL 的 `mcp_session_pool` 复用 MCP 会话并在失效时自动重握手。
- Rust 的 `native_bridge/global_activity.rs` 负责全局查询和执行观察，`bot_tasks.rs` 负责登记与修订，`workflows.rs` 负责工作流能力。客户端不创建另一套任务台账。

## 变更验证

用 swift test --package-path apps/desktop-native 验证状态、消息归属、导航及布局约束。ForgeArchitectureGovernanceTests 检查观察范围、零主线程同步 JSON 写盘（全部经 ThreadPersistenceActor 串行执行）、禁自然语言关键词拦截（HL-03，仅保留显式 slash/按钮本地确定性路由）、全局 busy 扩散上限（HL-02）、进程入口和文件规模。新 ForgeNative、ForgeExtensionHost 文件默认最多 500 行，既有文件遵守各自上限。Rust 使用 cargo test --release --locked --manifest-path apps/desktop-native/bridge/Cargo.toml。

安装脚本在构建前和签名后核对提交与源码。安装后核对 ForgeSourceRevision、签名、唯一进程以及同包桥接的真实读回。保留同一窗口尺寸、语言、主题和数据条件下的对比截图，覆盖 Bot、Agent、活动、收件箱、自动化和侧栏。

## 待实测的性能目标

在同一机器、同一提交的 Release 版本上，分别准备千条消息、千条任务、多任务同时更新、断线恢复和长时间运行。用 Instruments 的 Time Profiler、SwiftUI 和 Allocations 检查主线程、视图更新及内存曲线。记录输入事件到文字可见、缓存页面切换到内容可见、搜索到结果更新的样本数和 P95。建议目标依次为 50、150、100 毫秒。检查 60 Hz 下 16.7 毫秒的帧预算和重复操作后内存是否持续增长。当前没有足够数据量化提速比例。
