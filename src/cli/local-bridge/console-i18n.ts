/** Canonical bilingual (en / zh-Hans) message catalog & resolver for the Local Bridge console API. */

export type ConsoleLocale = 'en' | 'zh-Hans';
export type ConsoleMessageParams = Record<string, string | number | boolean>;

export function resolveConsoleLocale(raw?: string | null): ConsoleLocale {
  const normalized = String(raw || '')
    .trim()
    .toLowerCase();
  if (normalized.startsWith('zh')) return 'zh-Hans';
  return 'en';
}

const EN_MESSAGES: Record<string, string> = {
  // Automation triggers & history
  'console.automation.trigger.interval': 'Every {minutes} min',
  'console.automation.trigger.cronDaily': 'Daily at {hour}:{minute}',
  'console.automation.trigger.cronHourlyTop': 'Every hour on the hour',
  'console.automation.trigger.cronHourlyMinute': 'Every hour at :{minute}',
  'console.automation.trigger.cronCustom': 'Custom schedule',
  'console.automation.trigger.calendarAt': 'Once · {at}',
  'console.automation.trigger.calendar': 'Scheduled time',
  'console.automation.trigger.condition': 'When condition holds · {kind}',
  'console.automation.trigger.repositoryEvent': 'Repository event · {eventName}',
  'console.automation.trigger.dependencyCheckpoint': 'When dependency completes',
  'console.automation.trigger.manual': 'Manual only',
  'console.automation.historyTrigger.manual': 'Manual',
  'console.automation.historyTrigger.timer': 'Timer',
  'console.automation.mode.browser_watch': 'Page change watch',
  'console.automation.mode.browser_keepalive': 'Session keepalive',
  'console.automation.mode.schedule': 'Scheduled task',
  'console.automation.summary.browser_watch':
    'Quietly watches the target page; wakes the controller only when content changes.',
  'console.automation.summary.browser_keepalive':
    'Quietly refreshes the signed-in session; stays silent while healthy and wakes the controller if auth expires.',
  'console.automation.summary.schedule': 'Persistent scheduled task managed by the Forge Schedule Engine.',
  'console.automation.policySummary':
    'Failures {consecutiveFailures}/{maxFailures} · Cooldown {cooldownMinutes} min · Shadow: {shadowMode}',

  // Automation occurrence results & reasons
  'console.automation.result.unchanged': 'No change',
  'console.automation.result.dryRun': 'Dry run complete',
  'console.automation.result.stopped': 'Stopped',
  'console.automation.result.failed': 'Failed',
  'console.automation.result.succeeded': 'Succeeded',
  'console.automation.result.running': 'Running',
  'console.automation.result.skipped': 'Skipped',
  'console.automation.result.recorded': 'Recorded',
  'console.automation.reason.keepaliveOk': 'Browser session keepalive refreshed successfully.',
  'console.automation.reason.watcherBaseline': 'Baseline recorded; no wake emitted.',
  'console.automation.reason.watcherUnchanged': 'Page unchanged; staying silent.',
  'console.automation.reason.authRequired': 'Authentication expired; sign in again.',
  'console.automation.observation.baseline': 'Baseline recorded',
  'console.automation.observation.unchanged': 'Unchanged',
  'console.automation.observation.changed': 'Change detected',
  'console.automation.observation.keepalive': 'Session healthy',
  'console.automation.observation.authRequired': 'Sign-in required',
  'console.automation.pause.terminalCompleted': 'Continuation already completed; schedule will not re-run.',
  'console.automation.pause.authRequired': 'Authentication expired; sign in to resume.',
  'console.automation.pause.maxFailures': 'Paused after reaching consecutive failure limit.',
  'console.automation.pause.canaryCompleted': 'Canary task completed.',
  'console.automation.attention.authRequired': 'Sign in again to resume automated runs.',
  'console.automation.attention.maxFailures': 'Auto-paused after reaching consecutive failure limit.',

  // Diff summary
  'console.diff.status.added': 'Added',
  'console.diff.status.modified': 'Modified',
  'console.diff.status.deleted': 'Deleted',
  'console.diff.status.renamed': 'Renamed',
  'console.diff.status.unknown': 'Changed',
  'console.diff.summary': '{total} files (M {modified} · A {added} · D {deleted})',

  // Repository cards
  'console.repo.status.current': 'Current',
  'console.repo.status.available': 'Available',
  'console.repo.status.disabled': 'Disabled',
  'console.repository.status.ready': 'Ready',
  'console.repository.status.current': 'Current',
  'console.repository.status.available': 'Available',
  'console.repository.status.disabled': 'Disabled',
  'console.repo.dirty.clean': 'Clean working tree',
  'console.repo.dirty.dirty': 'Uncommitted changes',
  'console.repo.readiness.ready': 'Ready',
  'console.repo.readiness.ready_dirty': 'Ready (dirty tree)',
  'console.repo.readiness.available': 'Available',
  'console.repo.readiness.disabled': 'Disabled',

  // Plugin cards & actions
  'console.plugin.status.ready': 'Ready',
  'console.plugin.status.authorization_required': 'Auth required',
  'console.plugin.status.failed': 'Error',
  'console.plugin.status.disabled': 'Disabled',
  'console.plugin.status.needs_setup': 'Needs setup',
  'console.plugin.actionCount': '{count} actions · {provider}',
  'console.plugin.nextStep.ready': 'Connected and ready to use.',
  'console.plugin.nextStep.authorization_required': 'Complete authorization before use.',
  'console.plugin.nextStep.failed': 'Inspect plugin errors and retry connection.',
  'console.plugin.nextStep.disabled': 'Plugin is disabled.',
  'console.plugin.nextStep.needs_setup': 'Configure and test connection.',
  'console.plugin.risk.readonly': 'Read-only',
  'console.plugin.risk.workspace_write': 'Workspace write',
  'console.plugin.risk.remote_write': 'Remote write',
  'console.plugin.risk.destructive': 'Destructive',
  'console.plugin.risk.unknown': 'Unknown',
  'console.plugin.confirmation.none': 'No confirmation',
  'console.plugin.confirmation.authorization': 'Authorization required',
  'console.plugin.confirmation.strong_confirmation': 'Strong confirmation required',
  'console.plugin.confirmation.unknown': 'Unknown',

  // Handoff cards
  'console.handoff.severity.needs_review': 'Needs review',
  'console.handoff.severity.blocked': 'Blocked',
  'console.handoff.severity.failed': 'Failed',
  'console.handoff.severity.ready_to_continue': 'Ready',
  'console.handoff.severity.info': 'Info',
  'console.handoff.status.pending': 'Pending',
  'console.handoff.status.acknowledged': 'Acknowledged',
  'console.handoff.status.resolved': 'Resolved',
  'console.handoff.status.dismissed': 'Dismissed',

  'console.handoff.decision.approval.typeLabel': 'Execution approval',
  'console.handoff.decision.approval.necessityLabel': 'Confirmation required',
  'console.handoff.decision.approval.necessityExplanation':
    'Current safety policy requires explicit authorization; narrow the scope or switch to preview to skip.',
  'console.handoff.decision.approval.impact': 'No executable action is attached; only your decision is recorded.',
  'console.handoff.decision.approval.afterApproval':
    'Only records your decision. Re-run from the task and repository controls to continue.',
  'console.handoff.decision.approval.ifRejected': 'The action stays unexecuted; you can narrow, preview, or cancel.',
  'console.handoff.decision.approval.primaryActionLabel': 'Record decision',

  'console.handoff.decision.approval_destructive.typeLabel': 'High-risk approval',
  'console.handoff.decision.approval_destructive.necessityLabel': 'Confirmation required',
  'console.handoff.decision.approval_destructive.necessityExplanation':
    'This action has high-risk or potentially irreversible side effects and cannot be auto-approved.',
  'console.handoff.decision.approval_destructive.impact':
    'No executable action is attached; only your decision is recorded.',
  'console.handoff.decision.approval_destructive.afterApproval':
    'Only records your decision. Re-run from the task and repository controls to continue.',
  'console.handoff.decision.approval_destructive.ifRejected':
    'The action stays unexecuted; you can narrow, preview, or cancel.',
  'console.handoff.decision.approval_destructive.primaryActionLabel': 'Record decision',

  'console.handoff.decision.authorization.typeLabel': 'Missing permission',
  'console.handoff.decision.authorization.necessityLabel': 'Not an approval',
  'console.handoff.decision.authorization.necessityExplanation':
    'Required account, plugin, or repository permissions are missing; clicking approve will not grant them.',
  'console.handoff.decision.authorization.impact': 'Re-check the task after permissions are granted.',
  'console.handoff.decision.authorization.afterApproval':
    'Return to the task page to re-run checks or resume after authorizing.',
  'console.handoff.decision.authorization.ifRejected': 'The task remains blocked without side effects.',
  'console.handoff.decision.authorization.primaryActionLabel': 'Record result',

  'console.handoff.decision.clarification.typeLabel': 'Scope needed',
  'console.handoff.decision.clarification.necessityLabel': 'Clarification needed',
  'console.handoff.decision.clarification.necessityExplanation':
    'Goal or change boundaries are incomplete; continuing may diverge from your intent.',
  'console.handoff.decision.clarification.impact':
    'Add the goal, allowed paths, and acceptance criteria so execution can be selected.',
  'console.handoff.decision.clarification.afterApproval':
    'Cannot be resolved via approval; update the task description and resubmit.',
  'console.handoff.decision.clarification.ifRejected': 'The current request will not execute.',
  'console.handoff.decision.clarification.primaryActionLabel': 'Record note',

  'console.handoff.decision.review.typeLabel': 'Result review',
  'console.handoff.decision.review.necessityLabel': 'Judgment needed',
  'console.handoff.decision.review.necessityExplanation':
    'An acceptance failure, ambiguity, or assistant output needs your decision to fix, adjust, or stop.',
  'console.handoff.decision.review.impact': 'Your decision selects whether to repair, re-verify, or close.',
  'console.handoff.decision.review.afterApproval': 'After recording, open the task to repair, verify, or finalize.',
  'console.handoff.decision.review.ifRejected': 'The task stays in review and will not auto-continue.',
  'console.handoff.decision.review.primaryActionLabel': 'Record review',

  // Readiness
  'readiness.state.ready': 'Ready',
  'readiness.state.needs_setup': 'Needs setup',
  'readiness.state.blocked': 'Unavailable',
  'readiness.label.ready': 'Ready',
  'readiness.label.needs_setup': 'Needs setup',
  'readiness.label.blocked': 'Unavailable',
  'readiness.headline.ready': 'System ready',
  'readiness.headline.needs_setup': 'Complete setup to begin',
  'readiness.headline.blocked': 'System temporarily unavailable',
  'readiness.description.ready': 'Start a task in natural language or review pending decisions.',
  'readiness.description.needs_setup': 'Complete Forge setup and select or register a repository.',
  'readiness.description.blocked': 'Inspect system status and run diagnostics/repair.',
  'readiness.section.bootstrap.title': 'Forge Setup',
  'readiness.section.controller.title': 'Controller',
  'readiness.section.connector.title': 'ChatGPT Connection',
  'readiness.section.bridge.title': 'Local Console',
  'readiness.section.repository.title': 'Repository',
  'readiness.section.checks.title': 'Checks',
  'readiness.section.handoffs.title': 'Pending Decisions',
  'readiness.section.automation.title': 'Automation',
  'readiness.status.ready': 'Ready',
  'readiness.status.needsAttention': 'Needs attention',
  'readiness.status.incomplete': 'Incomplete',
  'readiness.status.starting': 'Starting',
  'readiness.status.stopped': 'Stopped',
  'readiness.status.connected': 'Connected',
  'readiness.status.unavailable': 'Unavailable',
  'readiness.status.available': 'Available',
  'readiness.status.checksAvailable': '{count} available',
  'readiness.status.unconfigured': 'Unconfigured',
  'readiness.status.pendingCount': '{count} pending',
  'readiness.status.none': 'None',
  'readiness.automation.shadowOnly': '{shadowCount} shadow schedules',
  'readiness.automation.liveOnly': '{liveCount} live schedules',
  'readiness.automation.liveAndShadow': 'live {liveCount} / shadow {shadowCount}',

  // 用户可见操作、待办、最近任务、推荐与就绪态
  'console.action.view_advanced': '查看详情',
  'console.action.view_diagnostics': '查看诊断',
  'console.action.configure_plugins': '配置插件',
  'console.action.manage_repositories': '管理仓库',
  'console.action.handle_attention': '处理待办',
  'console.action.start_task': '执行一个任务',
  'console.attention.category.approval': '待授权',
  'console.attention.category.failed': '失败需要处理',
  'console.attention.category.inspect': '需要检查',
  'console.attention.category.plugin': '插件待授权',
  'console.attention.title.approvalFallback': '操作等待授权',
  'console.attention.title.attentionFallback': '执行需要处理',
  'console.attention.reason.status': '当前状态：{status}。',
  'console.attention.scope.currentRepo': '当前仓库',
  'console.attention.scope.capabilities': '能力中心',
  'console.recentTask.title.runningFallback': '执行中的任务',
  'console.recentTask.title.completedFallback': '已完成任务',
  'console.recentTask.summary.running': '助手正在处理，请等待下一步结果。',
  'console.recentTask.summary.cancelled': '任务已取消。',
  'console.recentTask.summary.completed': '任务已经完成，可在历史中查看凭证。',
  'console.recommendation.needsSetup.title': '先选择或注册一个仓库',
  'console.recommendation.needsSetup.description': '仓库可用后才能执行任务。',
  'console.recommendation.attention.title': '先处理高优先级事项',
  'console.recommendation.attention.description': '有 {count} 项需要你处理，处理后助手即可继续推进。',
  'console.recommendation.plugins.title': '补全插件能力',
  'console.recommendation.plugins.description': '核心仓库能力可用，但部分助手能力还未连接。',
  'console.recommendation.ready.title': '创建一个新任务，让助手为你完成工作',
  'console.recommendation.ready.description': '当前系统可用，你可以直接输入自然语言任务。',
  'console.experience.readiness.label.ready': '系统就绪',
  'console.experience.readiness.label.needs_setup': '需要设置',
  'console.experience.readiness.label.blocked': '系统阻塞',
  'console.experience.readiness.title.ready': '系统可用',
  'console.experience.readiness.title.needs_setup': '需要完成设置',
  'console.experience.readiness.title.blocked': '系统暂不可用',
  'console.experience.readiness.description.ready': '仓库 {repo} 已就绪，可接受任务与调度检查',
  'console.experience.readiness.description.needsAction': '仓库 {repo} 需要处理后才能执行任务',
  'console.experience.readiness.description.noRepo': '请先添加一个本地仓库。',
  'console.experience.chip.mode.direct': '直接执行模式',
  'console.experience.chip.mode.configured': '执行模式已设置',
  'console.experience.chip.runtime.ready': '环境就绪',
  'console.experience.chip.runtime.unregistered': '仓库未注册',
  'console.experience.chip.connector.healthy': '权限充足',
  'console.experience.chip.connector.unhealthy': '连接异常',
  'console.experience.chip.connector.pending': '连接待验证',
  'console.experience.chip.safety.enabled': '安全防护已启用',
  'console.api.status.decisionRecorded': '已记录决定',
  'console.api.status.completed': '已完成',
  'console.api.status.needsConfirmation': '需要确认',
  'console.api.status.needsAction': '需要处理',
  'console.api.status.failed': '失败',
  'console.api.error.noDetails': '操作失败，但未提供详细错误。',
  'console.api.error.syncFailed': '同步修改失败。',
  'console.api.repo.removed': '已删除仓库注册：{name}',
  'console.api.repo.selfProtected': '不能删除当前进程所在仓库的注册（自我保护）',
  'mobile.monitor.state.healthy': '系统正常',
  'mobile.monitor.state.degraded': '系统降级',
  'mobile.monitor.state.attention': '需要处理',
  'mobile.monitor.state.offline': '连接离线',
  'mobile.monitor.attention.orphaned': '执行器失联',
  'mobile.monitor.attention.stale': '任务心跳过期',
  'mobile.monitor.attention.humanAttention': '需要人工处理',
  'mobile.monitor.detail.activeJobs': '{activeJobs} 个任务正在活动',
  'mobile.monitor.detail.idle': '当前没有活动任务',
  'mobile.monitor.detail.projectionRefreshing': 'Projection 数据正在刷新',
  'mobile.monitor.detail.degraded': '部分组件处于降级状态',
  'mobile.monitor.detail.attentionCount': '{attentionCount} 项需要检查',
  'mobile.monitor.detail.offline': 'Controller {daemonStatus}',
};

const ZH_HANS_MESSAGES: Record<string, string> = {
  // Automation triggers & history
  'console.automation.trigger.interval': '每 {minutes} 分钟',
  'console.automation.trigger.cronDaily': '每天 {hour}:{minute}',
  'console.automation.trigger.cronHourlyTop': '每小时整点',
  'console.automation.trigger.cronHourlyMinute': '每小时 {minute} 分',
  'console.automation.trigger.cronCustom': '自定义时间计划',
  'console.automation.trigger.calendarAt': '单次 · {at}',
  'console.automation.trigger.calendar': '指定时间',
  'console.automation.trigger.condition': '条件满足时 · {kind}',
  'console.automation.trigger.repositoryEvent': '仓库事件 · {eventName}',
  'console.automation.trigger.dependencyCheckpoint': '依赖完成时',
  'console.automation.trigger.manual': '仅手动运行',
  'console.automation.historyTrigger.manual': '手动',
  'console.automation.historyTrigger.timer': '定时',
  'console.automation.mode.browser_watch': '网页变更监听',
  'console.automation.mode.browser_keepalive': '登录保活',
  'console.automation.mode.schedule': '自动任务',
  'console.automation.summary.browser_watch': '静默观察目标页面；只有内容发生变化时才恢复控制器。',
  'console.automation.summary.browser_keepalive': '静默刷新登录态；正常时不打扰，认证失效时再恢复控制器。',
  'console.automation.summary.schedule': '由 Forge Schedule Engine 管理的持久自动任务。',
  'console.automation.policySummary':
    '连续失败 {consecutiveFailures}/{maxFailures} · 冷却 {cooldownMinutes} 分钟 · 影子模式：{shadowMode}',

  // Automation occurrence results & reasons
  'console.automation.result.unchanged': '无变化',
  'console.automation.result.dryRun': '预演完成',
  'console.automation.result.stopped': '已停止',
  'console.automation.result.failed': '失败',
  'console.automation.result.succeeded': '执行成功',
  'console.automation.result.running': '运行中',
  'console.automation.result.skipped': '已跳过',
  'console.automation.result.recorded': '已记录',
  'console.automation.reason.keepaliveOk': '登录会话刷新成功，未发现认证问题。',
  'console.automation.reason.watcherBaseline': '已建立观察基线；没有唤醒控制器。',
  'console.automation.reason.watcherUnchanged': '页面没有变化；保持静默。',
  'console.automation.reason.authRequired': '目标登录状态已失效，需要重新认证。',
  'console.automation.observation.baseline': '已建立基线',
  'console.automation.observation.unchanged': '无变化',
  'console.automation.observation.changed': '检测到变化',
  'console.automation.observation.keepalive': '登录保持正常',
  'console.automation.observation.authRequired': '需要重新登录',
  'console.automation.pause.terminalCompleted': '历史任务已终止，这个自动任务不会再触发。',
  'console.automation.pause.authRequired': '目标登录状态已失效，完成重新登录后即可恢复。',
  'console.automation.pause.maxFailures': '连续执行失败达到上限，任务已自动暂停。',
  'console.automation.pause.canaryCompleted': '验收任务已经完成。',
  'console.automation.attention.authRequired': '需要重新登录后才能继续自动执行。',
  'console.automation.attention.maxFailures': '连续执行失败达到上限，任务已自动暂停。',

  // Diff summary
  'console.diff.status.added': '新增',
  'console.diff.status.modified': '修改',
  'console.diff.status.deleted': '删除',
  'console.diff.status.renamed': '重命名',
  'console.diff.status.unknown': '变更',
  'console.diff.summary': '共 {total} 个文件（修改 {modified} · 新增 {added} · 删除 {deleted}）',

  // Repository cards
  'console.repo.status.current': '当前',
  'console.repo.status.available': '可用',
  'console.repo.status.disabled': '已停用',
  'console.repository.status.ready': '就绪',
  'console.repository.status.current': '当前',
  'console.repository.status.available': '可用',
  'console.repository.status.disabled': '已停用',
  'console.repo.dirty.clean': '工作区干净',
  'console.repo.dirty.dirty': '有未提交变更',
  'console.repo.readiness.ready': '可执行',
  'console.repo.readiness.ready_dirty': '可执行（脏工作区）',
  'console.repo.readiness.available': '可用',
  'console.repo.readiness.disabled': '已停用',

  // Plugin cards & actions
  'console.plugin.status.ready': '可用',
  'console.plugin.status.authorization_required': '待授权',
  'console.plugin.status.failed': '异常',
  'console.plugin.status.disabled': '已禁用',
  'console.plugin.status.needs_setup': '需配置',
  'console.plugin.actionCount': '{count} 个可用动作 · {provider}',
  'console.plugin.nextStep.ready': '已连接，可用于任务执行。',
  'console.plugin.nextStep.authorization_required': '需要完成授权后才能使用。',
  'console.plugin.nextStep.failed': '请检查插件错误并重试连接。',
  'console.plugin.nextStep.disabled': '插件已禁用。',
  'console.plugin.nextStep.needs_setup': '需要配置并测试连接。',
  'console.plugin.risk.readonly': '只读',
  'console.plugin.risk.workspace_write': '本地写入',
  'console.plugin.risk.remote_write': '远程写入',
  'console.plugin.risk.destructive': '破坏性',
  'console.plugin.risk.unknown': '未知',
  'console.plugin.confirmation.none': '无需确认',
  'console.plugin.confirmation.authorization': '需要授权确认',
  'console.plugin.confirmation.strong_confirmation': '需要强确认',
  'console.plugin.confirmation.unknown': '未知',

  // Handoff cards
  'console.handoff.severity.needs_review': '需要判断',
  'console.handoff.severity.blocked': '已阻塞',
  'console.handoff.severity.failed': '失败',
  'console.handoff.severity.ready_to_continue': '可继续',
  'console.handoff.severity.info': '提示',
  'console.handoff.status.pending': '待处理',
  'console.handoff.status.acknowledged': '已确认',
  'console.handoff.status.resolved': '已解决',
  'console.handoff.status.dismissed': '已忽略',

  'console.handoff.decision.approval.typeLabel': '执行授权',
  'console.handoff.decision.approval.necessityLabel': '必须确认',
  'console.handoff.decision.approval.necessityExplanation':
    '当前安全策略要求显式授权；缩小范围或改为只读预览后可避免本次审批。',
  'console.handoff.decision.approval.impact': '当前审批没有可执行的现行动作，只能记录决定。',
  'console.handoff.decision.approval.afterApproval':
    '只会记录你的决定，不会自动执行。需要继续时请从当前任务与仓库原生能力发起操作。',
  'console.handoff.decision.approval.ifRejected': '相关操作保持未执行；你可以缩小范围、改成预览、补充信息或取消。',
  'console.handoff.decision.approval.primaryActionLabel': '仅记录决定',

  'console.handoff.decision.approval_destructive.typeLabel': '高风险操作审批',
  'console.handoff.decision.approval_destructive.necessityLabel': '必须确认',
  'console.handoff.decision.approval_destructive.necessityExplanation':
    '此操作包含高风险或潜在不可逆副作用，系统不能替你默认同意。',
  'console.handoff.decision.approval_destructive.impact': '当前审批没有可执行的现行动作，只能记录决定。',
  'console.handoff.decision.approval_destructive.afterApproval':
    '只会记录你的决定，不会自动执行。需要继续时请从当前任务与仓库原生能力发起操作。',
  'console.handoff.decision.approval_destructive.ifRejected':
    '相关操作保持未执行；你可以缩小范围、改成预览、补充信息或取消。',
  'console.handoff.decision.approval_destructive.primaryActionLabel': '仅记录决定',

  'console.handoff.decision.authorization.typeLabel': '缺少权限',
  'console.handoff.decision.authorization.necessityLabel': '不是审批',
  'console.handoff.decision.authorization.necessityExplanation':
    '系统缺少执行所需的账号、插件或仓库权限；单击“批准”不能补齐权限。',
  'console.handoff.decision.authorization.impact': '补齐权限后需要重新检查任务，系统才会决定是否继续。',
  'console.handoff.decision.authorization.afterApproval': '配置或授权完成后，返回任务页重新运行检查或继续任务。',
  'console.handoff.decision.authorization.ifRejected': '任务保持阻塞，但不会产生额外副作用。',
  'console.handoff.decision.authorization.primaryActionLabel': '记录处理结果',

  'console.handoff.decision.clarification.typeLabel': '需要补充范围',
  'console.handoff.decision.clarification.necessityLabel': '需要澄清',
  'console.handoff.decision.clarification.necessityExplanation': '目标或修改边界不足，继续执行可能偏离你的真实需求。',
  'console.handoff.decision.clarification.impact': '补充目标、允许路径和验收标准后，系统会重新选择执行方式。',
  'console.handoff.decision.clarification.afterApproval': '此项不能通过“批准”自动解决，需要修改任务描述后重新提交。',
  'console.handoff.decision.clarification.ifRejected': '当前请求不会执行。',
  'console.handoff.decision.clarification.primaryActionLabel': '记录补充说明',

  'console.handoff.decision.review.typeLabel': '结果审阅',
  'console.handoff.decision.review.necessityLabel': '需要判断',
  'console.handoff.decision.review.necessityExplanation':
    '系统遇到了验收失败、结果歧义或助手产出，需要你选择修复、调整范围或停止。',
  'console.handoff.decision.review.impact': '你的决定会影响下一步采用修复、重新验证还是结束任务。',
  'console.handoff.decision.review.afterApproval': '记录决定后，请从相关任务进入对应的修复、验证或收尾动作。',
  'console.handoff.decision.review.ifRejected': '任务保持在审阅状态，不会自动继续。',
  'console.handoff.decision.review.primaryActionLabel': '记录审阅决定',

  // Readiness
  'readiness.state.ready': '就绪',
  'readiness.state.needs_setup': '需要设置',
  'readiness.state.blocked': '暂不可用',
  'readiness.label.ready': '就绪',
  'readiness.label.needs_setup': '需要设置',
  'readiness.label.blocked': '暂不可用',
  'readiness.headline.ready': '系统可用',
  'readiness.headline.needs_setup': '完成设置后即可开始',
  'readiness.headline.blocked': '系统暂不可用',
  'readiness.description.ready': '你可以输入自然语言任务，或先处理待决定事项。',
  'readiness.description.needs_setup': '请先完成 Forge 实例设置，并选择或注册一个可用仓库。',
  'readiness.description.blocked': '请先查看系统状态并尝试诊断/修复。',
  'readiness.section.bootstrap.title': 'Forge 设置',
  'readiness.section.controller.title': '控制器',
  'readiness.section.connector.title': 'ChatGPT 连接',
  'readiness.section.bridge.title': '本地控制台',
  'readiness.section.repository.title': '仓库',
  'readiness.section.checks.title': '检查项',
  'readiness.section.handoffs.title': '待你决定',
  'readiness.section.automation.title': '自治调度',
  'readiness.status.ready': '就绪',
  'readiness.status.needsAttention': '需要处理',
  'readiness.status.incomplete': '未完成',
  'readiness.status.starting': '启动中',
  'readiness.status.stopped': '未运行',
  'readiness.status.connected': '已连接',
  'readiness.status.unavailable': '不可用',
  'readiness.status.available': '可用',
  'readiness.status.checksAvailable': '{count} 个可用',
  'readiness.status.unconfigured': '未配置',
  'readiness.status.pendingCount': '{count} 项',
  'readiness.status.none': '无',
  'readiness.automation.shadowOnly': '{shadowCount} 个影子计划',
  'readiness.automation.liveOnly': '{liveCount} 个 live 计划',
  'readiness.automation.liveAndShadow': 'live {liveCount} / shadow {shadowCount}',

  // User-facing actions, attention items, recent tasks, recommendations & experience readiness
  'console.action.view_advanced': 'View details',
  'console.action.view_diagnostics': 'View diagnostics',
  'console.action.configure_plugins': 'Configure plugins',
  'console.action.manage_repositories': 'Manage repositories',
  'console.action.handle_attention': 'Review items',
  'console.action.start_task': 'Run a task',
  'console.attention.category.approval': 'Approval required',
  'console.attention.category.failed': 'Failed · needs action',
  'console.attention.category.inspect': 'Needs check',
  'console.attention.category.plugin': 'Plugin setup required',
  'console.attention.title.approvalFallback': 'Action awaiting approval',
  'console.attention.title.attentionFallback': 'Execution needs attention',
  'console.attention.reason.status': 'Current status: {status}.',
  'console.attention.scope.currentRepo': 'Current repository',
  'console.attention.scope.capabilities': 'Capabilities',
  'console.recentTask.title.runningFallback': 'Running task',
  'console.recentTask.title.completedFallback': 'Completed task',
  'console.recentTask.summary.running': 'Assistant is working; awaiting next update.',
  'console.recentTask.summary.cancelled': 'Task was cancelled.',
  'console.recentTask.summary.completed': 'Task completed; check history for receipts.',
  'console.recommendation.needsSetup.title': 'Select or register a repository first',
  'console.recommendation.needsSetup.description': 'A repository must be ready before running tasks.',
  'console.recommendation.attention.title': 'Resolve high-priority items first',
  'console.recommendation.attention.description':
    '{count} item(s) need your attention before the assistant can continue.',
  'console.recommendation.plugins.title': 'Complete plugin setup',
  'console.recommendation.plugins.description':
    'Core repository capabilities are ready, but some assistant plugins are not connected yet.',
  'console.recommendation.ready.title': 'Create a new task for your assistant',
  'console.recommendation.ready.description': 'System is ready. Enter a natural-language task to begin.',
  'console.experience.readiness.label.ready': 'Ready',
  'console.experience.readiness.label.needs_setup': 'Setup needed',
  'console.experience.readiness.label.blocked': 'Blocked',
  'console.experience.readiness.title.ready': 'System ready',
  'console.experience.readiness.title.needs_setup': 'Setup required',
  'console.experience.readiness.title.blocked': 'System unavailable',
  'console.experience.readiness.description.ready': 'Repository {repo} is ready to accept tasks and scheduled checks.',
  'console.experience.readiness.description.needsAction': 'Repository {repo} needs attention before running tasks.',
  'console.experience.readiness.description.noRepo': 'Add a local repository first.',
  'console.experience.chip.mode.direct': 'Direct execution mode',
  'console.experience.chip.mode.configured': 'Execution mode configured',
  'console.experience.chip.runtime.ready': 'Environment ready',
  'console.experience.chip.runtime.unregistered': 'Repository not registered',
  'console.experience.chip.connector.healthy': 'Permissions ready',
  'console.experience.chip.connector.unhealthy': 'Connection issue',
  'console.experience.chip.connector.pending': 'Connection unverified',
  'console.experience.chip.safety.enabled': 'Safety guards enabled',
  'console.api.status.decisionRecorded': 'Decision recorded',
  'console.api.status.completed': 'Completed',
  'console.api.status.needsConfirmation': 'Confirmation required',
  'console.api.status.needsAction': 'Needs attention',
  'console.api.status.failed': 'Failed',
  'console.api.error.noDetails': 'Operation failed without detailed error message.',
  'console.api.error.syncFailed': 'Failed to apply edit.',
  'console.api.repo.removed': 'Removed repository registration: {name}',
  'console.api.repo.selfProtected': 'Cannot remove the repository hosting the active process (self-protection).',
  'mobile.monitor.state.healthy': 'Healthy',
  'mobile.monitor.state.degraded': 'Degraded',
  'mobile.monitor.state.attention': 'Needs attention',
  'mobile.monitor.state.offline': 'Offline',
  'mobile.monitor.attention.orphaned': 'Executor disconnected',
  'mobile.monitor.attention.stale': 'Task heartbeat expired',
  'mobile.monitor.attention.humanAttention': 'Human attention required',
  'mobile.monitor.detail.activeJobs': '{activeJobs} active job(s)',
  'mobile.monitor.detail.idle': 'No active jobs',
  'mobile.monitor.detail.projectionRefreshing': 'Projection data refreshing',
  'mobile.monitor.detail.degraded': 'Some components are degraded',
  'mobile.monitor.detail.attentionCount': '{attentionCount} item(s) need inspection',
  'mobile.monitor.detail.offline': 'Controller {daemonStatus}',
};

export const CONSOLE_I18N_MESSAGES: Record<ConsoleLocale, Record<string, string>> = {
  en: EN_MESSAGES,
  'zh-Hans': ZH_HANS_MESSAGES,
};

function interpolate(template: string, params?: ConsoleMessageParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

/** Resolve a console i18n key with English fallback, matching ForgeL10n conventions. */
export function tConsole(
  key: string,
  params?: ConsoleMessageParams,
  locale: ConsoleLocale = 'en',
  fallback?: string,
): string {
  const table = CONSOLE_I18N_MESSAGES[locale] ?? CONSOLE_I18N_MESSAGES.en;
  const template = table[key] ?? CONSOLE_I18N_MESSAGES.en[key] ?? fallback ?? key;
  return interpolate(template, params);
}

/** Resolve locale from HTTP query (?lang=...) or Accept-Language header. */
export function resolveConsoleLocaleFromRequest(input: {
  queryLang?: unknown;
  acceptLanguage?: unknown;
}): ConsoleLocale {
  const rawQuery = Array.isArray(input.queryLang) ? input.queryLang[0] : input.queryLang;
  if (typeof rawQuery === 'string' && rawQuery.trim().length > 0) {
    return resolveConsoleLocale(rawQuery);
  }
  if (typeof input.acceptLanguage === 'string' && input.acceptLanguage.trim().length > 0) {
    const firstTag = input.acceptLanguage.split(',')[0]?.split(';')[0]?.trim();
    if (firstTag) return resolveConsoleLocale(firstTag);
  }
  return 'en';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * Recursively render *Key / *Params / nextActionKeys pairs into localized display strings
 * without mutating the source object or removing raw i18n keys.
 */
export function localizeConsolePayload<T>(payload: T, locale: ConsoleLocale): T {
  if (Array.isArray(payload)) {
    return payload.map((item) => localizeConsolePayload(item, locale)) as unknown as T;
  }
  if (!isPlainRecord(payload)) {
    return payload;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    out[k] = localizeConsolePayload(v, locale);
  }

  for (const [k, v] of Object.entries(out)) {
    if (k.endsWith('Key') && k.length > 3 && typeof v === 'string') {
      const base = k.slice(0, -3);
      if (typeof out[base] === 'string') {
        const rawParams = out[base + 'Params'];
        const params = isPlainRecord(rawParams) ? (rawParams as ConsoleMessageParams) : undefined;
        out[base] = tConsole(v, params, locale, out[base] as string);
      }
    }
  }

  if (
    typeof out.statusKey === 'string' &&
    typeof out.statusLabel === 'string' &&
    typeof out.statusLabelKey !== 'string'
  ) {
    out.statusLabel = tConsole(out.statusKey, undefined, locale, out.statusLabel);
  }

  if (Array.isArray(out.nextActionKeys) && Array.isArray(out.nextActions)) {
    const prevActions = out.nextActions as unknown[];
    out.nextActions = (out.nextActionKeys as unknown[]).map((keyItem, idx) => {
      const fallback = typeof prevActions[idx] === 'string' ? (prevActions[idx] as string) : undefined;
      return typeof keyItem === 'string' ? tConsole(keyItem, undefined, locale, fallback) : prevActions[idx];
    });
  }

  return out as T;
}
