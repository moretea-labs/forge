import {
  COMPUTER_CAPTURE_CAPABILITY,
  COMPUTER_INPUT_CAPABILITY,
  COMPUTER_OBSERVE_CAPABILITY,
} from '../../../../packages/protocols/computer/index';
import type { AssistantPluginManifest } from '../../plugins/types';
import { deriveEffectivePluginHealthState, derivePluginReadiness } from '../../plugins/readiness';
import { EDIT_OPERATION_INPUT_SCHEMA } from '../../editing/edit-operation-contract';
import {
  CONTROLLER_CAPABILITY_DESCRIPTORS,
  controllerCapabilitySchemaFor,
} from './controller-capability-schemas';
import {
  FACADE_TOOLS,
  type CapabilityDescriptor,
  type CapabilityDomain,
  type CapabilityExecutionSurface,
  type CapabilityGroupSummary,
  type CapabilityOperationClass,
  type CapabilityRisk,
  type FacadeTool,
} from './types';

const CORE_CAPABILITIES: CapabilityDescriptor[] = [
  {
    capabilityId: 'repository.direct_edit',
    domain: 'repository',
    group: 'repository-core',
    operationClass: 'write',
    risk: 'local_repo_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Plan and apply bounded repository edits through the shared mutation planner. Every source edit uses operation-specific atomic CAS without an editing session; validation runs independently through Process run_check.',
  },
  {
    capabilityId: 'repository.parallel_read',
    domain: 'repository',
    group: 'repository-core',
    operationClass: 'read',
    risk: 'readonly',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Fan out multiple already-known independent repository reads, searches, Git status/diff observations, or bounded short read commands behind one MCP round trip.',
  },
  {
    capabilityId: 'repository.source_policy',
    domain: 'repository',
    group: 'repository-core',
    operationClass: 'write',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Inspect or persist source-level checkout isolation policy (current, adaptive, isolated, or canonical) for a registered repository checkout.',
  },
  {
    capabilityId: 'controller.handoff_inbox',
    domain: 'controller',
    group: 'controller',
    operationClass: 'read',
    risk: 'readonly',
    exposedVia: 'rh_inbox',
    schemaExposure: 'stable_static',
    summary:
      'Persist pending decisions that need ChatGPT or user judgement without turning normal logs into inbox items.',
  },
  {
    capabilityId: 'controller.status',
    domain: 'controller',
    group: 'controller',
    operationClass: 'read',
    risk: 'readonly',
    exposedVia: 'rh_status',
    schemaExposure: 'stable_static',
    summary: 'Read bounded controller, queue, worker, projection, plugin, and readiness status.',
  },
  {
    capabilityId: 'controller.connection',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Read product-safe controller and tunnel connection state, and refresh the existing Forge Connector through setup authority without creating another configuration owner.',
  },
  {
    capabilityId: 'controller.plugins',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Read the official pinned plugin catalog and install/update official plugins through the existing plugin lifecycle, trust, lock and authorization authorities.',
  },
  ...CONTROLLER_CAPABILITY_DESCRIPTORS,
  {
    capabilityId: 'workflow.control',
    domain: 'workflow',
    group: 'workflow',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Discover, inspect and preflight first-class Workflow assets, and manage their independent installed/active/inactive lifecycle without routing through Event or Project semantics.',
  },
  {
    capabilityId: 'event.automation',
    domain: 'event',
    group: 'event',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Inspect Event Rules and Action Registry entries, preflight/apply disabled rule drafts, and evaluate canonical Event Envelopes; explicit enablement remains a separate approved action.',
  },
  {
    capabilityId: 'repository.context',
    domain: 'repository',
    group: 'repository-core',
    operationClass: 'read',
    risk: 'readonly',
    exposedVia: 'rh_context',
    schemaExposure: 'stable_static',
    summary:
      'Read bounded repository context, checks, project state, source structure, and execution evidence without choosing the model workflow.',
  },
  {
    capabilityId: 'evidence.read',
    domain: 'evidence',
    group: 'evidence',
    operationClass: 'read',
    risk: 'readonly',
    exposedVia: 'rh_context',
    schemaExposure: 'stable_static',
    summary: 'Read bounded evidence and artifact references without returning raw logs by default.',
  },
  {
    capabilityId: 'maintenance.safe_repair',
    domain: 'maintenance',
    group: 'runtime-maintenance',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'rh_status',
    schemaExposure: 'stable_static',
    summary: 'Run bounded runtime repair and maintenance only after policy gate approval.',
  },
  {
    capabilityId: 'controller.project_semantics',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Read and mutate Project, Requirement, Plan, Autopilot, Schedule, Workflow and advisory learning semantics through the canonical semantic owner; requirement_revise must rewrite requirement_outcome into a single latest canonical state (refactoring superseded items in place rather than chronologically appending waves, as Forge revision history preserves prior versions; override only if project rules explicitly request append mode); exact arguments are loaded only on demand.',
  },
  {
    capabilityId: 'controller.self_healing',
    domain: 'maintenance',
    group: 'runtime-maintenance',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Diagnose and dry-run repair stuck jobs, stale projections, invalid check pollution, and worker unavailability without treating infrastructure failure as acceptance failure.',
  },
  {
    capabilityId: 'controller.plan_contract',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Persist model-authored Plan working memory with stable identity and semantic revision/CAS; Plan items do not own execution, checks, or acceptance.',
  },
  {
    capabilityId: 'repository.git',
    domain: 'repository',
    group: 'git',
    operationClass: 'write',
    risk: 'local_repo_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Repository-native typed Git handlers own identity, dirty-path, CAS, lease, conflict, authorization, and idempotency fences; Work completion is not a Git admission gate.',
  },
  {
    capabilityId: 'platform.ios',
    domain: 'plugin',
    group: 'ios',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'plugin_action_execute',
    schemaExposure: 'stable_static',
    summary:
      'Use typed Xcode, simulator, screenshot, log, and smoke-review actions through plugin_action_execute when the local iOS toolchain is ready.',
  },
];

function riskFromAction(actionRisk: string): CapabilityRisk {
  if (actionRisk === 'readonly') return 'readonly';
  if (actionRisk === 'remote_write') return 'remote_write';
  if (actionRisk === 'destructive') return 'destructive_remote';
  if (actionRisk === 'workspace_write') return 'workspace_write';
  return 'unknown';
}

function operationClassFromAction(readOnly: boolean, risk: string): CapabilityOperationClass {
  if (readOnly || risk === 'readonly') return 'read';
  if (risk === 'destructive') return 'finalize';
  if (risk === 'remote_write') return 'execute';
  return 'write';
}

function domainFromPlugin(pluginId: string): CapabilityDomain {
  if (pluginId === 'github') return 'repository';
  if (pluginId === 'browser') return 'plugin';
  return 'plugin';
}

function exposedViaFromPluginAction(_readOnly: boolean, _risk: string): CapabilityExecutionSurface {
  // rh_context exposes schema/policy. plugin_action_execute is the sole action executor.
  return 'plugin_action_execute';
}

function pluginCapabilityDescriptor(
  manifest: AssistantPluginManifest,
  action: AssistantPluginManifest['actions'][number],
): CapabilityDescriptor {
  const semanticCapabilities = (manifest.capabilities ?? [])
    .filter((capability) => capability.actions.includes(action.actionId))
    .map((capability) => capability.capabilityId)
    .sort();
  return {
    capabilityId: `plugin.${manifest.pluginId}.${action.actionId}`,
    domain: domainFromPlugin(manifest.pluginId),
    group: manifest.pluginId === 'browser' ? 'browser' : 'plugin',
    operationClass: operationClassFromAction(action.readOnly, action.risk),
    risk: riskFromAction(action.risk),
    exposedVia: exposedViaFromPluginAction(action.readOnly, action.risk),
    schemaExposure: 'plugin_manifest',
    summary: `${manifest.displayName}: ${action.title}. ${action.description}`,
    ...(semanticCapabilities.length > 0 ? { semanticCapabilities } : {}),
  } satisfies CapabilityDescriptor;
}

export function pluginCapabilities(manifests: readonly AssistantPluginManifest[] = []): CapabilityDescriptor[] {
  return manifests.flatMap((manifest) =>
    manifest.actions.map((action) => pluginCapabilityDescriptor(manifest, action)),
  );
}

export function listCapabilityDescriptors(manifests: readonly AssistantPluginManifest[] = []): CapabilityDescriptor[] {
  const byId = new Map<string, CapabilityDescriptor>();
  for (const descriptor of [...CORE_CAPABILITIES, ...pluginCapabilities(manifests)])
    byId.set(descriptor.capabilityId, descriptor);
  return [...byId.values()].sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
}

export interface CapabilitySearchMatch {
  capabilityId: string;
  score: number;
  matchedTerms: string[];
  descriptor: CapabilityDescriptor;
}

interface IndexedCapabilityEntry {
  descriptor: CapabilityDescriptor;
  haystack: string;
  words: Set<string>;
  idWords: Set<string>;
}

const CAPABILITY_INDEX_CACHE_MAX = 32;
const capabilitySearchIndexCache = new Map<string, IndexedCapabilityEntry[]>();

function manifestIndexCacheKey(manifests: readonly AssistantPluginManifest[]): string {
  if (manifests.length === 0) return 'core-only';
  return manifests
    .map(
      (manifest) =>
        `${manifest.pluginId}:${manifest.pluginVersion}:${manifest.revision}:${manifest.enabled ? 1 : 0}:${manifest.actions.length}`,
    )
    .sort()
    .join('|');
}

function normalizedCapabilityText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_./:-]+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function getIndexedCapabilities(manifests: readonly AssistantPluginManifest[]): IndexedCapabilityEntry[] {
  const key = manifestIndexCacheKey(manifests);
  const cached = capabilitySearchIndexCache.get(key);
  if (cached) {
    capabilitySearchIndexCache.delete(key);
    capabilitySearchIndexCache.set(key, cached);
    return cached;
  }
  const entries = listCapabilityDescriptors(manifests).map((descriptor) => {
    const haystack = normalizedCapabilityText(
      [
        descriptor.capabilityId,
        descriptor.summary,
        descriptor.group,
        descriptor.domain,
        descriptor.operationClass,
        descriptor.exposedVia,
        ...(descriptor.semanticCapabilities ?? []),
      ].join(' '),
    );
    const words = new Set(haystack.split(' ').filter(Boolean));
    const idWords = new Set(normalizedCapabilityText(descriptor.capabilityId).split(' ').filter(Boolean));
    return { descriptor, haystack, words, idWords };
  });
  if (capabilitySearchIndexCache.size >= CAPABILITY_INDEX_CACHE_MAX) {
    const oldest = capabilitySearchIndexCache.keys().next().value;
    if (oldest !== undefined) capabilitySearchIndexCache.delete(oldest);
  }
  capabilitySearchIndexCache.set(key, entries);
  return entries;
}

function capabilityIntentTokens(query: string): string[] {
  const tokens = new Set<string>();
  for (const part of normalizedCapabilityText(query).split(' ')) {
    if (!part) continue;
    if (part.length >= 2) tokens.add(part);
    const cjkRuns = part.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const run of cjkRuns) {
      tokens.add(run);
      for (let i = 0; i <= run.length - 2; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  // Bilingual action-verb expansion so Chinese intents rank exact matching actions
  // (e.g. "发送邮件" -> send_email/send_message, "桌面截图" -> desktop_screenshot)
  // above unrelated actions in the same plugin domain.
  const bilingualActionExpansions: Array<[RegExp, readonly string[]]> = [
    [/发送|发信|发邮件/, ['send']],
    [/草稿/, ['draft']],
    [/回复/, ['reply']],
    [/搜索|查找|检索/, ['search', 'find']],
    [/读取|阅读|查看/, ['read', 'get']],
    [/列出|列表/, ['list']],
    [/归档/, ['archive']],
    [/截图|截屏|抓图/, ['screenshot', 'capture']],
    [/点击|单击/, ['click']],
    [/输入|打字|键入/, ['type', 'keyboard', 'input']],
    [/滚动|滑动/, ['scroll']],
    [/窗口/, ['window']],
    [/创建|新建/, ['create']],
    [/删除|移除/, ['delete', 'remove']],
    [/更新|修改/, ['update']],
    [/构建|编译|打包/, ['build']],
    [/安装/, ['install']],
    [/启动|运行/, ['launch', 'run']],
    [/诊断|健康|检查/, ['diagnose', 'health', 'status']],
    [/监听|监控|订阅/, ['watch', 'observe']],
  ];
  for (const [pattern, aliases] of bilingualActionExpansions) {
    if (pattern.test(query)) {
      for (const alias of aliases) tokens.add(alias);
    }
  }
  return [...tokens];
}

const PRIMARY_DESKTOP_COMPUTER_ACTIONS = new Set([
  'plugin.computer.desktop_target_open',
  'plugin.computer.desktop_target_list',
  'plugin.computer.desktop_target_close',
  'plugin.computer.desktop_element_observe',
  'plugin.computer.desktop_element_action',
  'plugin.computer.desktop_screenshot',
  'plugin.computer.desktop_open_url',
]);

const LEGACY_V1_DESKTOP_COMPUTER_ACTIONS = new Set([
  'plugin.computer.desktop_observe',
  'plugin.computer.desktop_press',
  'plugin.computer.desktop_type_text',
  'plugin.computer.desktop_select_rows',
]);

function isComputerNonBrowserAction(capabilityId: string): boolean {
  return (
    capabilityId.startsWith('plugin.computer.desktop_') ||
    capabilityId.startsWith('plugin.computer.console_unlock') ||
    capabilityId.startsWith('plugin.computer.iphone_') ||
    capabilityId.startsWith('plugin.computer.ios_device_')
  );
}

function intentBoosts(query: string, descriptor: CapabilityDescriptor): Array<{ label: string; score: number }> {
  const normalized = normalizedCapabilityText(query);
  const capabilityId = descriptor.capabilityId;
  const semanticCapabilities = new Set(descriptor.semanticCapabilities ?? []);
  const boosts: Array<{ label: string; score: number }> = [];
  // Strong execution/continuation intent routes to existing core owners, not
  // unrelated plugins that merely contain generic words such as "agent".
  const executionIntent =
    /\b(execution lifecycle|durable jobs?|process status|job status|task status|task tracking|execution recovery|agent delegation|execution state|resume task|continuation)\b/.test(
      normalized,
    ) || /执行状态|任务状态|任务进度|执行恢复|任务续接|继续任务|持久化任务/.test(query);
  if (executionIntent) {
    if (capabilityId === 'controller.status') boosts.push({ label: 'execution-status', score: 105 });
    if (capabilityId === 'controller.self_healing') boosts.push({ label: 'execution-recovery', score: 90 });
    if (capabilityId === 'controller.project_semantics') boosts.push({ label: 'continuation-context', score: 80 });
  }
  const projectResolutionIntent =
    /\b(project resolv(e|er|ing)|project resolution|repository resolution|resolve project|identify project|project alias|repository tags?)\b/.test(
      normalized,
    ) || /项目识别|项目解析|识别项目|仓库识别|仓库标签|项目别名/.test(query);
  if (projectResolutionIntent && capabilityId === 'controller.project_semantics') {
    boosts.push({ label: 'project-resolution', score: executionIntent ? 10 : 130 });
  }
  const appleDevelopmentIntent = /\b(xcode|provision|provisioning|signing|developer account|apple developer)\b/.test(
    normalized,
  );
  if (appleDevelopmentIntent) {
    if (capabilityId === 'platform.ios') boosts.push({ label: 'apple-development', score: 90 });
    if (capabilityId.startsWith('plugin.ios.')) boosts.push({ label: 'apple-development', score: 72 });
    if (capabilityId === 'plugin.app_store_connect.auth_status') boosts.push({ label: 'apple-development', score: 88 });
    else if (capabilityId === 'plugin.app_store_connect.configure')
      boosts.push({ label: 'apple-development', score: 82 });
    else if (capabilityId.startsWith('plugin.app_store_connect.'))
      boosts.push({ label: 'apple-development', score: 28 });
    if (semanticCapabilities.has(COMPUTER_OBSERVE_CAPABILITY))
      boosts.push({ label: 'xcode-computer-observe', score: 78 });
    if (semanticCapabilities.has(COMPUTER_INPUT_CAPABILITY)) boosts.push({ label: 'xcode-computer-input', score: 74 });
    if (semanticCapabilities.has(COMPUTER_CAPTURE_CAPABILITY))
      boosts.push({ label: 'xcode-computer-capture', score: 44 });
  }

  const browserLoginIntent =
    normalized.includes('browser') && /\b(login|log in|signin|sign in|auth|authentication|session)\b/.test(normalized);
  if (browserLoginIntent) {
    if (semanticCapabilities.has(COMPUTER_OBSERVE_CAPABILITY))
      boosts.push({ label: 'browser-computer-observe', score: 90 });
    if (semanticCapabilities.has(COMPUTER_INPUT_CAPABILITY))
      boosts.push({ label: 'browser-computer-input', score: 82 });
  }

  // Bilingual domain aliases for Chinese/English capability discovery.
  if (/邮件|发信|收件|草稿|邮箱|\b(email|mail|inbox|smtp|imap)\b/.test(query.toLowerCase())) {
    if (
      capabilityId.startsWith('plugin.gmail.') ||
      capabilityId.startsWith('plugin.resend.') ||
      capabilityId.startsWith('plugin.agentmail.')
    ) {
      boosts.push({ label: 'email-domain', score: 56 });
    }
  }
  if (/日历|日程|会议|预约|\b(calendar|schedule|meeting)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.google_calendar.')) {
      boosts.push({ label: 'calendar-domain', score: 60 });
    }
  }
  if (/待办|任务清单|\b(todo|checklist|google tasks)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.google_tasks.')) {
      boosts.push({ label: 'tasks-domain', score: 60 });
    }
  }
  if (
    /桌面|截图|截屏|屏幕|点击|鼠标|键盘|窗口|电脑|操作电脑|控制电脑|\b(desktop|computer|gui|screenshot|screen|click|mouse|keyboard)\b/.test(
      query.toLowerCase(),
    )
  ) {
    if (PRIMARY_DESKTOP_COMPUTER_ACTIONS.has(capabilityId)) {
      boosts.push({ label: 'desktop-domain', score: 66 });
    } else if (LEGACY_V1_DESKTOP_COMPUTER_ACTIONS.has(capabilityId)) {
      boosts.push({ label: 'desktop-domain-legacy', score: 42 });
    } else if (capabilityId.startsWith('plugin.computer.desktop_')) {
      boosts.push({ label: 'desktop-domain', score: 54 });
    }
  }
  if (/浏览器|网页|标签页|chrome|vivaldi|\b(browser|webpage|tab|playwright)\b/.test(query.toLowerCase())) {
    if (
      (capabilityId.startsWith('plugin.computer.') && !isComputerNonBrowserAction(capabilityId)) ||
      capabilityId.startsWith('plugin.browser.')
    ) {
      boosts.push({ label: 'browser-domain', score: 48 });
    }
  }
  if (/模拟器|真机|打包|编译|\b(simulator|iphone|ios)\b/.test(query.toLowerCase())) {
    if (capabilityId === 'platform.ios' || capabilityId.startsWith('plugin.ios.')) {
      boosts.push({ label: 'ios-domain', score: 56 });
    }
  }
  if (/审核|上架|app store|testflight|\basc\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.app_store_connect.')) {
      boosts.push({ label: 'asc-domain', score: 56 });
    }
  }
  if (/插件|能力|诊断插件|\b(plugin|plugins)\b/.test(query.toLowerCase())) {
    if (capabilityId === 'controller.plugins' || capabilityId.startsWith('plugin.plugin_management.')) {
      boosts.push({ label: 'plugin-management-domain', score: 56 });
    }
  }
  if (/本地文件|目录|文件夹|finder|\b(local file|finder)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.local_system.')) {
      boosts.push({ label: 'local-system-domain', score: 56 });
    }
  }
  return boosts;
}

export function searchCapabilityDescriptors(
  query: string,
  manifests: readonly AssistantPluginManifest[] = [],
  limit = 12,
): CapabilitySearchMatch[] {
  const normalizedQuery = normalizedCapabilityText(query);
  if (!query.trim()) return [];
  const tokens = capabilityIntentTokens(query);
  const boundedLimit = Math.max(1, Math.min(24, Math.floor(limit)));

  const explicitlyWantsConsoleUnlock = /\b(console|unlock)\b|解锁|锁屏/i.test(query);

  return getIndexedCapabilities(manifests)
    .map(({ descriptor, haystack, words, idWords }): CapabilitySearchMatch | undefined => {
      if (!explicitlyWantsConsoleUnlock && descriptor.capabilityId.startsWith('plugin.computer.console_unlock')) {
        return undefined;
      }
      let score = normalizedQuery && haystack.includes(normalizedQuery) ? 48 : 0;
      if (normalizedQuery && normalizedCapabilityText(descriptor.capabilityId) === normalizedQuery) score += 200;
      const matchedTerms = new Set<string>();
      for (const token of tokens) {
        const isCjk = /[\u4e00-\u9fff]/.test(token);
        if (!words.has(token) && !(isCjk && haystack.includes(token))) continue;
        matchedTerms.add(token);
        score += idWords.has(token) ? 12 : 5;
      }
      for (const boost of intentBoosts(query, descriptor)) {
        score += boost.score;
        matchedTerms.add(boost.label);
      }
      if (score <= 0) return undefined;
      return {
        capabilityId: descriptor.capabilityId,
        score,
        matchedTerms: [...matchedTerms].sort(),
        descriptor,
      };
    })
    .filter((entry): entry is CapabilitySearchMatch => Boolean(entry))
    .sort((a, b) => b.score - a.score || a.capabilityId.localeCompare(b.capabilityId))
    .slice(0, boundedLimit);
}

export function summarizeCapabilityGroups(
  manifests: readonly AssistantPluginManifest[] = [],
): CapabilityGroupSummary[] {
  const grouped = new Map<CapabilityDescriptor['group'], CapabilityDescriptor[]>();
  for (const descriptor of listCapabilityDescriptors(manifests)) {
    const entries = grouped.get(descriptor.group) ?? [];
    entries.push(descriptor);
    grouped.set(descriptor.group, entries);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, entries]) => ({
      group,
      capabilityCount: entries.length,
      domains: [...new Set(entries.map((entry) => entry.domain))].sort(),
      executionSurfaces: [...new Set(entries.map((entry) => entry.exposedVia))].sort(),
      facadeTools: [
        ...new Set(
          entries
            .map((entry) => entry.exposedVia)
            .filter((surface): surface is FacadeTool => FACADE_TOOLS.includes(surface as FacadeTool)),
        ),
      ].sort(),
      operationClasses: [...new Set(entries.map((entry) => entry.operationClass))].sort(),
      risks: [...new Set(entries.map((entry) => entry.risk))].sort(),
      schemaExposures: [...new Set(entries.map((entry) => entry.schemaExposure))].sort(),
    }));
}

export function getCoreCapabilityExecutionSchema(capabilityId: string): Record<string, unknown> | undefined {
  if (capabilityId === 'controller.connection') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        get: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
        configure_initial: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['controller'],
            properties: {
              controller: { type: 'string', enum: ['chatgpt', 'codex', 'claude', 'mcp'] },
              tunnel: { type: 'string', enum: ['auto', 'none'] },
            },
          },
        },
        repair_connector: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
      },
    };
  }
  if (capabilityId === 'controller.plugins') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        get: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
        install_official: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['plugin_id'],
            properties: {
              plugin_id: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,63}$' },
            },
          },
        },
      },
    };
  }
  const controllerSchema = controllerCapabilitySchemaFor(capabilityId);
  if (controllerSchema) return controllerSchema;
  if (capabilityId === 'event.automation') {
    const proposalSchema = { type: 'object', additionalProperties: true };
    const identifier = { type: 'string', minLength: 1, maxLength: 128 };
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        list_rules: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { limit: { type: 'integer', minimum: 1, maximum: 256 } },
          },
        },
        get_rule: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['rule_id'],
            properties: { rule_id: identifier },
          },
        },
        list_actions: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { limit: { type: 'integer', minimum: 1, maximum: 256 } },
          },
        },
        get_action: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['action_ref'],
            properties: { action_ref: identifier },
          },
        },
        authoring_preflight: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['proposal'],
            properties: { proposal: proposalSchema },
          },
        },
        evaluate: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['event'],
            properties: {
              event: { type: 'object', additionalProperties: true },
              facts: { type: 'object', additionalProperties: true },
            },
          },
        },
        ingest: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['event'],
            properties: {
              event: { type: 'object', additionalProperties: true },
              facts: { type: 'object', additionalProperties: true },
              repo_id: identifier,
              timeout_ms: { type: 'integer', minimum: 100, maximum: 600000 },
            },
          },
        },
        apply: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['proposal'],
            properties: {
              proposal: proposalSchema,
              allow_enable: { type: 'boolean' },
              approved_sensitive_action_refs: {
                type: 'array',
                uniqueItems: true,
                maxItems: 128,
                items: identifier,
              },
            },
          },
        },
        authoring_apply: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['proposal'],
            properties: { proposal: proposalSchema },
          },
        },
      },
    };
  }
  if (capabilityId === 'workflow.control') {
    const scopeProperties = {
      project_id: { type: 'string', minLength: 1, maxLength: 128 },
    };
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        list: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: { type: 'object', additionalProperties: false, properties: scopeProperties },
        },
        get: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
        prepare: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id', 'origin_kind'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              origin_kind: { type: 'string', enum: ['user', 'event', 'model', 'plugin', 'workflow', 'system'] },
              origin_id: { type: 'string', minLength: 1, maxLength: 256 },
              inputs: { type: 'object', additionalProperties: true },
            },
          },
        },
        preview: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              inputs: { type: 'object', additionalProperties: true },
            },
          },
        },
        authoring_preflight: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['proposal'],
            properties: { proposal: { type: 'object', additionalProperties: true } },
          },
        },
        install: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['proposal'],
            properties: { proposal: { type: 'object', additionalProperties: true } },
          },
        },
        resume_due: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              now: { type: 'string', minLength: 1, maxLength: 64 },
              limit: { type: 'number', minimum: 1, maximum: 1000 },
            },
          },
        },
        execute: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id', 'run_id', 'origin_kind'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              run_id: { type: 'string', minLength: 1, maxLength: 256 },
              requirement_id: { type: 'string', minLength: 1, maxLength: 256 },
              origin_kind: { type: 'string', enum: ['user', 'event', 'model', 'plugin', 'workflow', 'system'] },
              origin_id: { type: 'string', minLength: 1, maxLength: 256 },
              inputs: { type: 'object', additionalProperties: true },
              timeout_ms: { type: 'number', minimum: 100, maximum: 86400000 },
            },
          },
        },
        activate: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              expected_revision: { type: 'number', minimum: 1 },
            },
          },
        },
        deactivate: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              expected_revision: { type: 'number', minimum: 1 },
            },
          },
        },
        install_package: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bundle'],
            properties: {
              ...scopeProperties,
              bundle: { type: 'object', additionalProperties: true },
            },
          },
        },
        uninstall: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              expected_revision: { type: 'number', minimum: 1 },
            },
          },
        },
        export_package: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              metadata: { type: 'object', additionalProperties: true },
            },
          },
        },
        get_config: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
        save_config: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['workflow_id'],
            properties: {
              ...scopeProperties,
              workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
              values: { type: 'object', additionalProperties: true },
              bindings: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    };
  }
  if (capabilityId === 'repository.parallel_read') {
    const laneSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'input'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 128 },
        kind: {
          type: 'string',
          enum: ['search', 'read_file', 'git_status', 'git_diff', 'run_short_command'],
        },
        input: { type: 'object', additionalProperties: true },
      },
    };
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        lanes_execute: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['read_lanes'],
            properties: {
              read_lanes: { type: 'array', minItems: 2, maxItems: 32, items: laneSchema },
              fail_fast: { type: 'boolean' },
              max_concurrency: { type: 'number', minimum: 1, maximum: 16 },
              include_latency_breakdown: { type: 'boolean' },
            },
          },
        },
      },
    };
  }
  if (capabilityId === 'repository.source_policy') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        get: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {},
          },
        },
        set: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['checkout_policy'],
            properties: {
              checkout_policy: {
                type: 'string',
                enum: ['current', 'adaptive', 'isolated', 'canonical'],
              },
              checkout_id: { type: 'string', minLength: 1, maxLength: 256 },
              canonical_targets: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['repo_id', 'checkout_id'],
                  properties: {
                    repo_id: { type: 'string', minLength: 1, maxLength: 256 },
                    checkout_id: { type: 'string', minLength: 1, maxLength: 256 },
                    branch: { type: 'string', minLength: 1, maxLength: 256 },
                  },
                },
              },
              development_branch: { type: 'string', minLength: 1, maxLength: 256 },
              expected_policy_revision: { type: 'number', minimum: 0 },
            },
          },
        },
      },
    };
  }
  if (capabilityId === 'repository.direct_edit') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        plan: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['operations'],
            properties: {
              operations: { type: 'array', minItems: 1, maxItems: 100, items: EDIT_OPERATION_INPUT_SCHEMA },
              chunk_size: { type: 'number', minimum: 1, maximum: 100 },
            },
          },
        },
        apply: {
          readOnly: false,
          risk: 'local_repo_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              purpose: { type: 'string', maxLength: 2000 },
              operations: { type: 'array', minItems: 1, maxItems: 100, items: EDIT_OPERATION_INPUT_SCHEMA },
              chunk_size: { type: 'number', minimum: 1, maximum: 100 },
              allowed_paths: { type: 'array', maxItems: 128, items: { type: 'string', minLength: 1, maxLength: 1024 } },
              refresh_fingerprints: { type: 'boolean' },
              check_ids: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 256 } },
              check_timeout_ms: { type: 'number', minimum: 1 },
              lease_wait_ms: { type: 'number', minimum: 0 }, validation_request_id: { type: 'string', minLength: 1, maxLength: 256 },
              bot_run_id: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
      },
    };
  }
  if (capabilityId !== 'repository.git') return undefined;
  return {
    capabilityId,
    executeWith: 'capability_execute',
    actions: {
      status: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            refresh: { type: 'boolean' },
          },
        },
      },
      diff: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            paths: { type: 'array', maxItems: 256, items: { type: 'string' } },
            staged: { type: 'boolean' },
            max_bytes: { type: 'number', minimum: 1024, maximum: 524288 },
          },
        },
      },
      diff_paths: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['paths'],
          properties: {
            paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
            staged: { type: 'boolean' },
            max_bytes: { type: 'number', minimum: 1024, maximum: 524288 },
          },
        },
      },
      stage_paths: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['paths'],
          properties: {
            paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
          },
        },
      },
      commit_paths: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['paths', 'message'],
          properties: {
            paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
            message: { type: 'string', minLength: 1 },
          },
        },
      },
      restore_paths: {
        readOnly: false,
        risk: 'destructive',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['paths', 'expected_head', 'expected_branch', 'expected_patch', 'confirm_authorization'],
          properties: {
            paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
            expected_head: { type: 'string', minLength: 1, maxLength: 128 },
            expected_branch: { type: 'string', minLength: 1, maxLength: 512 },
            expected_patch: { type: 'string', minLength: 1, maxLength: 20000 },
            confirm_authorization: { type: 'boolean', const: true },
          },
        },
      },
      delete_remote_branch: {
        readOnly: false,
        risk: 'destructive_remote',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['branch', 'expected_remote_sha'],
          properties: {
            branch: { type: 'string', minLength: 1, maxLength: 512 },
            expected_remote_sha: { type: 'string', pattern: '^[0-9a-fA-F]{40}$' },
            approval_request_id: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
      },
      create_branch: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['branch'],
          properties: {
            branch: { type: 'string', minLength: 1, maxLength: 512 },
            start_point: { type: 'string', minLength: 1, maxLength: 512 },
            switch_to: { type: 'boolean' },
          },
        },
      },
      switch_branch: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['branch'],
          properties: {
            branch: { type: 'string', minLength: 1, maxLength: 512 },
          },
        },
      },
      merge_branch: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['branch'],
          properties: {
            branch: { type: 'string', minLength: 1, maxLength: 512 },
            no_ff: { type: 'boolean' },
          },
        },
      },
      remove_worktree: {
        readOnly: false,
        risk: 'destructive',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['checkout_id'],
          properties: {
            checkout_id: { type: 'string', minLength: 1 },
            expected_head: { type: 'string', minLength: 1, maxLength: 128 },
            expected_identity: { type: 'string', minLength: 1, maxLength: 512 },
            preview_token: { type: 'string', minLength: 1 },
            confirm_cleanup: { type: 'boolean' },
          },
        },
      },
      finish_workflow: {
        readOnly: false,
        risk: 'local_repo_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            feature_branch: { type: 'string', minLength: 1, maxLength: 512 },
            target_branch: { type: 'string', minLength: 1, maxLength: 512 },
            delete_branch: { type: 'boolean' },
            no_ff: { type: 'boolean' },
          },
        },
      },
    },
  };
}

export function getPluginActionCapabilitySchema(
  capabilityId: string,
  manifests: readonly AssistantPluginManifest[] = [],
): Record<string, unknown> | undefined {
  for (const manifest of manifests) {
    for (const action of manifest.actions) {
      if (`plugin.${manifest.pluginId}.${action.actionId}` !== capabilityId) continue;
      const readiness = derivePluginReadiness(manifest, { actionId: action.actionId });
      return {
        capabilityId,
        pluginId: manifest.pluginId,
        pluginDisplayName: manifest.displayName,
        pluginVersion: manifest.pluginVersion,
        pluginEnabled: manifest.enabled,
        lifecycleState: manifest.lifecycle.state,
        healthState: deriveEffectivePluginHealthState(manifest, readiness),
        readiness,
        actionId: action.actionId,
        title: action.title,
        description: action.description,
        readOnly: action.readOnly,
        risk: action.risk,
        confirmation: action.confirmation,
        ...(action.requiredConfirmationText ? { requiredConfirmationText: action.requiredConfirmationText } : {}),
        defaultTimeoutMs: action.defaultTimeoutMs,
        cancellable: action.cancellable,
        idempotent: action.idempotent,
        scopes: [...action.scopes],
        resourceClaims: structuredClone(action.resourceClaims),
        argumentsSchema: structuredClone(action.argumentsSchema),
        authorizationReuse:
          action.confirmation === 'authorization'
            ? {
                mode: 'exact_target_persistent_when_adapter_supported',
                hostPermissionBoundary:
                  'Tool invocation permission remains host-managed; reusable Forge grants never bypass strong_confirmation or destructive gates.',
              }
            : { mode: 'not_reusable' },
        executeWith: 'plugin_action_execute',
      };
    }
  }
  return undefined;
}

export function getCapabilityDescriptor(
  capabilityId: string,
  manifests: readonly AssistantPluginManifest[] = [],
): CapabilityDescriptor | undefined {
  const core = CORE_CAPABILITIES.find((descriptor) => descriptor.capabilityId === capabilityId);
  if (core) return core;
  for (const manifest of manifests) {
    for (const action of manifest.actions) {
      if (`plugin.${manifest.pluginId}.${action.actionId}` === capabilityId) {
        return pluginCapabilityDescriptor(manifest, action);
      }
    }
  }
  return undefined;
}
