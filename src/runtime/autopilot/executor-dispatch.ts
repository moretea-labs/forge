import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listAllProjectIdentities } from '../control-plane/workspace/workspace-store';
import type { BotDispatchLane, BotResourceProfile, HostResourceSnapshot } from '../bots/lane-scheduler';
import {
  canonicalizeProjectCatalog,
  collectProjectLookupKeys,
  evaluateLeaseFollowUp,
  hasHostPressureSignal,
  HEAVY_LOCAL_DEFER_MS,
  resolveLaneForAssignment,
  type DispatchFollowUpRequest,
  type DispatchFollowUpResponse,
} from './executor-dispatch-lanes';
export type { DispatchFollowUpRequest, DispatchFollowUpResponse } from './executor-dispatch-lanes';
import { releaseAllows, releaseScope } from '../bots/release';
import { listRepositories } from '../repositories/registry';
import {
  canonicalExactDispatchWorkAuthority,
  sealExactDispatchWork,
  type AuthorizedExactDispatchWork,
  type ExactDispatchWork,
  type ExactDispatchWorkAuthority,
} from './dispatch-exact-work';

export const FORGE_DISPATCH_PROTOCOL_VERSION = '1.0';
export const DEFAULT_DISPATCH_LEASE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 2;
export const DEFAULT_MAX_ACCOUNTS_PER_PROJECT = 1;
export const DEFAULT_FAIRNESS_FRESHNESS_MS = 90_000;

export type DispatchWorkerStatus = 'idle' | 'busy' | 'quota_cooldown' | 'security_paused' | 'paused';
export type DispatchExecutorType = 'chrome_gemini' | 'cli' | 'api' | string;

export interface DispatchProject {
  id: string;
  name: string;
  aliases?: string[];
  connectorName?: string;
  status: 'ready' | 'running' | 'queued' | 'completed';
  priority: number;
  repositoryId?: string;
  releaseMode?: string;
  rootPath?: string;
  lastSummary?: string;
  lastUpdatedAt?: number;
}

export interface DispatchSharedConfig {
  selectedProjects: string[];
  excludedAccountIds: string[];
  maxConcurrentPerAccount: number;
  maxAccountsPerProject?: number;
}

export interface DispatchWorkerSnapshot {
  workerId: string;
  accountId: string;
  email: string;
  displayName?: string;
  authUserIndex: number;
  status: DispatchWorkerStatus;
  quotaResetAt?: number;
  activeProjectId?: string;
  activeLeaseId?: string;
}

export interface RegisteredWorkerRecord extends DispatchWorkerSnapshot {
  executorId: string;
  executorType: DispatchExecutorType;
  lastSeenAt: number;
}

export interface DispatchLease {
  leaseId: string;
  projectId: string;
  projectName: string;
  executorId: string;
  executorType: DispatchExecutorType;
  workerId: string;
  accountId: string;
  authUserIndex: number;
  status: 'active';
  /** Exact work holds its existing reservation until a trusted effect authority reconciles it. */
  exactWorkPendingReceipt?: true;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
  conversationUrl?: string;
  requireForge: boolean;
  forgeConnectorName?: string;
  lane?: BotDispatchLane;
  resourceProfile?: BotResourceProfile;
  botId?: string;
  botRunId?: string;
  targetRequirementId?: string | null;
  journeyTag?: string;
}

export type DispatchPromptCode = 'continue_project_handoff' | 'start_project';
export type DispatchCheckpointSummaryCode = 'lease_released_waiting_takeover' | 'lease_released' | 'stage_completed';

export interface DispatchAssignment {
  leaseId: string;
  projectId: string;
  projectName: string;
  accountId: string;
  authUserIndex: number;
  promptCode?: DispatchPromptCode;
  promptParams?: Record<string, string | number>;
  prompt: string;
  promptSource?: 'forge_lane_scheduler';
  lane?: BotDispatchLane;
  resourceProfile?: BotResourceProfile;
  botId?: string;
  botRunId?: string;
  targetRequirementId?: string | null;
  journeyTag?: string;
  resetSession?: boolean;
  resetReason?: string;
  exactWork?: ExactDispatchWork;
  requireForge: boolean;
  forgeConnectorName?: string;
  conversationUrl?: string;
}

export interface DispatchCheckpoint {
  projectId: string;
  projectName: string;
  summaryCode?: DispatchCheckpointSummaryCode;
  summaryParams?: Record<string, string | number>;
  summary: string;
  conversationUrl?: string;
  updatedAt: number;
  updatedByAccountId?: string;
  releaseReason?: string;
}

export interface DispatchSyncRequest {
  protocolVersion?: string;
  executorId?: string;
  executorType?: DispatchExecutorType;
  enabledProjects?: string[];
  selectedAccountIds?: string[];
  excludedAccountIds?: string[];
  maxConcurrentPerAccount?: number;
  maxAccountsPerProject?: number;
  updateSharedConfig?: boolean;
  workers?: DispatchWorkerSnapshot[];
  registerOnly?: boolean;
  now?: number;
}

export interface DispatchSyncResponse {
  ok: true;
  protocolVersion: string;
  serverVersion: string;
  projects: DispatchProject[];
  leases: DispatchLease[];
  workers: RegisteredWorkerRecord[];
  assignments: DispatchAssignment[];
  sharedConfig: DispatchSharedConfig;
}

export interface DispatchReleaseRequest {
  protocolVersion?: string;
  executorId?: string;
  leaseId?: string;
  projectId?: string;
  accountId?: string;
  reason?: string;
  quotaResetAt?: number;
  checkpointSummary?: string;
  conversationUrl?: string;
  now?: number;
}

export interface DispatchCompleteRequest {
  protocolVersion?: string;
  executorId?: string;
  leaseId?: string;
  projectId?: string;
  accountId?: string;
  status?: 'completed' | 'checkpoint';
  summary?: string;
  conversationUrl?: string;
  now?: number;
}

interface PersistedDispatchState {
  leases: DispatchLease[];
  checkpoints: Record<string, DispatchCheckpoint>;
  completedProjectIds: string[];
  leaseSequence: number;
  workersByExecutor?: Record<string, RegisteredWorkerRecord[]>;
  lastAssignedAtByProject?: Record<string, number>;
  sharedConfig?: DispatchSharedConfig;
}

export interface ForgeExecutorDispatcherOptions {
  controllerHome?: string;
  stateFilePath?: string;
  serverVersion?: string;
  leaseTtlMs?: number;
  loadProjects?: () => DispatchProject[];
  defaultSelectedProjects?: string[];
  defaultExcludedAccountIds?: string[];
  defaultMaxConcurrentPerAccount?: number;
  defaultMaxAccountsPerProject?: number;
  /** Host-owned admission policy, never read from executor requests or shared settings. */
  singleInFlightBindings?: ReadonlyArray<{ executorId: string; accountId: string }>;
  /** Enrolled lanes require a trusted exact work context; no legacy broadcast fallback. */
  exactWorkBindings?: ReadonlyArray<{ executorId: string; accountId: string }>;
  exactWorkAuthority?: ExactDispatchWorkAuthority;
  overwriteSharedConfig?: boolean;
  hostPressureOverride?: Partial<HostResourceSnapshot>;
}

function normalizeMaxConcurrentPerAccount(value: unknown, fallback = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT): number {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 5) {
    return Math.floor(parsed);
  }
  return fallback;
}

function normalizeMaxAccountsPerProject(value: unknown, fallback = DEFAULT_MAX_ACCOUNTS_PER_PROJECT): number {
  const parsed = Number(value);
  if (parsed === 0) return 0;
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) {
    return Math.floor(parsed);
  }
  return fallback;
}

export function normalizeProjectKey(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeStringList(values?: string[]): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isAccountExcluded(accountId: string, excludedPatterns: string[]): boolean {
  if (!Array.isArray(excludedPatterns) || excludedPatterns.length === 0) return false;
  const normId = String(accountId || '')
    .trim()
    .toLowerCase();
  if (!normId) return false;
  const email = normId.replace(/^google:/, '');
  const localPart = email.includes('@') ? email.split('@')[0]! : email;
  for (const rawPattern of excludedPatterns) {
    const pattern = String(rawPattern || '')
      .trim()
      .toLowerCase();
    if (!pattern) continue;
    if (pattern === normId || pattern === email || pattern === localPart) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (prefix && (normId.startsWith(prefix) || email.startsWith(prefix) || localPart.startsWith(prefix))) {
        return true;
      }
      continue;
    }
    if (!pattern.includes('@') && !pattern.startsWith('google:') && localPart.startsWith(pattern)) {
      return true;
    }
  }
  return false;
}

function defaultLoadForgeProjects(controllerHome?: string): DispatchProject[] {
  const discovered: DispatchProject[] = [];
  if (controllerHome) {
    try {
      const identities = listAllProjectIdentities(controllerHome);
      for (const record of identities) {
        const val = record?.value;
        const name = String(val?.displayName || val?.projectId || '').trim();
        const id = normalizeProjectKey(val?.projectId || name);
        if (!id) continue;
        const aliases = normalizeStringList([...(Array.isArray(val?.aliases) ? val.aliases : []), val?.projectId]);
        discovered.push({
          id,
          name: name || id,
          ...(aliases.length > 0 ? { aliases } : {}),
          connectorName: 'Forge MCP',
          status: 'ready',
          priority: 10,
        });
      }
    } catch {
      // Fall back to repository registry if workspace store is uninitialized
    }
  }

  try {
    const repos = listRepositories(controllerHome);
    for (const repo of repos) {
      if (repo?.enabled === false) continue;
      const rawName = String(repo?.displayName || repo?.repoId || '').trim();
      const id = normalizeProjectKey(rawName || repo?.repoId || '');
      if (!id) continue;
      const rootPath = String(repo?.localRoot || repo?.canonicalRoot || '');
      discovered.push({
        id,
        name: rawName || id,
        connectorName: 'Forge MCP',
        status: 'ready',
        priority: 10,
        repositoryId: String(repo?.repoId || ''),
        rootPath,
      });
    }
  } catch {
    // Graceful degradation when no Forge repository registry exists yet
  }

  return canonicalizeProjectCatalog(discovered);
}

function buildAssignmentPrompt(
  project: DispatchProject,
  checkpoint?: DispatchCheckpoint,
  activeAccountCount = 0,
): string {
  const projectLabel = project.name || project.id;
  const repoHint = project.rootPath ? `（本地目录：${project.rootPath}）` : '';
  const concurrencyHint =
    activeAccountCount > 0
      ? `并发协同提示：当前已有 ${activeAccountCount} 个其他账号正在推进本项目，请先检查最新状态并避免重复修改同一文件。`
      : '';
  if (checkpoint?.summary) {
    const reasonHint =
      checkpoint.releaseReason === 'quota_exhausted'
        ? '上一账号因 Gemini 额度耗尽自动交接'
        : checkpoint.releaseReason === 'security_stop'
          ? '上一账号因触发安全校验自动隔离交接'
          : '由上一执行槽位交接';
    return [
      `继续自动推进 Forge 项目「${projectLabel}」${repoHint}。`,
      `交接说明：${reasonHint}。`,
      `上次进度检查点：${checkpoint.summary}`,
      ...(concurrencyHint ? [concurrencyHint] : []),
      '请先通过 Forge 检查当前仓库 git status、未完成计划与测试状态，从断点继续推进直至完成本阶段目标并回报最新进度。',
    ].join('\n');
  }
  return [
    `开始自动推进 Forge 项目「${projectLabel}」${repoHint}。`,
    ...(concurrencyHint ? [concurrencyHint] : []),
    '请先通过 Forge 检查该项目的当前分支、待办计划/Issue 与最新提交状态，按优先级持续推进并运行验证。',
  ].join('\n');
}

export class ForgeExecutorDispatcher {
  private readonly controllerHome?: string;
  private readonly stateFilePath?: string;
  private readonly serverVersion: string;
  private readonly leaseTtlMs: number;
  private readonly loadProjectsFn: () => DispatchProject[];
  private readonly serialAccountsByExecutor = new Map<string, Set<string>>();
  private readonly exactAccountsByExecutor = new Map<string, Set<string>>();
  private readonly exactWorkAuthority?: ExactDispatchWorkAuthority;
  private readonly hostPressureOverride?: Partial<HostResourceSnapshot>;
  private heavyLocalDeferredUntil = 0;

  private leases: DispatchLease[] = [];
  private checkpoints: Record<string, DispatchCheckpoint> = {};
  private lastAssignedAtByProject: Record<string, number> = {};
  private completedProjectIds = new Set<string>();
  private leaseSequence = 0;
  private workersByExecutor: Record<string, RegisteredWorkerRecord[]> = {};
  private sharedSelectedProjects: string[] = [];
  private excludedAccountIds: string[] = [];
  private maxConcurrentPerAccount = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT;
  private maxAccountsPerProject = DEFAULT_MAX_ACCOUNTS_PER_PROJECT;

  constructor(options: ForgeExecutorDispatcherOptions = {}) {
    this.controllerHome = options.controllerHome;
    this.stateFilePath =
      options.stateFilePath ??
      (options.controllerHome ? join(options.controllerHome, 'executor-dispatch-state.json') : undefined);
    this.serverVersion = options.serverVersion ?? 'forge-dispatch-1.3.1';
    this.leaseTtlMs =
      Number.isFinite(options.leaseTtlMs) && (options.leaseTtlMs ?? 0) >= 5000
        ? Math.round(options.leaseTtlMs!)
        : DEFAULT_DISPATCH_LEASE_TTL_MS;
    this.loadProjectsFn = options.loadProjects ?? (() => defaultLoadForgeProjects(this.controllerHome));
    for (const binding of options.singleInFlightBindings ?? []) {
      const executorId = binding.executorId.trim();
      const accountId = binding.accountId.trim();
      if (!executorId || !accountId) throw new Error('DISPATCH_SERIAL_BINDING_INVALID');
      const accounts = this.serialAccountsByExecutor.get(executorId) ?? new Set<string>();
      accounts.add(accountId);
      this.serialAccountsByExecutor.set(executorId, accounts);
    }
    for (const binding of options.exactWorkBindings ?? []) {
      const executorId = binding.executorId.trim();
      const accountId = binding.accountId.trim();
      if (!executorId || !accountId) throw new Error('DISPATCH_EXACT_BINDING_INVALID');
      const accounts = this.exactAccountsByExecutor.get(executorId) ?? new Set<string>();
      accounts.add(accountId);
      this.exactAccountsByExecutor.set(executorId, accounts);
    }
    this.exactWorkAuthority =
      options.exactWorkAuthority ??
      (options.controllerHome && this.exactAccountsByExecutor.size > 0
        ? canonicalExactDispatchWorkAuthority(options.controllerHome)
        : undefined);
    this.hostPressureOverride = options.hostPressureOverride;
    this.loadPersistedState();

    let initializedConfig = false;
    const defaultSelected = normalizeStringList(options.defaultSelectedProjects);
    const defaultExcluded = normalizeStringList(options.defaultExcludedAccountIds);
    const hasDefaultMax = options.defaultMaxConcurrentPerAccount !== undefined;
    const hasDefaultMaxAccounts = options.defaultMaxAccountsPerProject !== undefined;
    if (options.overwriteSharedConfig) {
      if (options.defaultSelectedProjects !== undefined) {
        this.sharedSelectedProjects = defaultSelected;
        initializedConfig = true;
      }
      if (options.defaultExcludedAccountIds !== undefined) {
        this.excludedAccountIds = defaultExcluded;
        initializedConfig = true;
      }
      if (hasDefaultMax) {
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(options.defaultMaxConcurrentPerAccount);
        initializedConfig = true;
      }
      if (hasDefaultMaxAccounts) {
        this.maxAccountsPerProject = normalizeMaxAccountsPerProject(options.defaultMaxAccountsPerProject);
        initializedConfig = true;
      }
    } else {
      if (this.sharedSelectedProjects.length === 0 && defaultSelected.length > 0) {
        this.sharedSelectedProjects = defaultSelected;
        initializedConfig = true;
      }
      if (this.excludedAccountIds.length === 0 && defaultExcluded.length > 0) {
        this.excludedAccountIds = defaultExcluded;
        initializedConfig = true;
      }
      if (hasDefaultMax) {
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(options.defaultMaxConcurrentPerAccount);
        initializedConfig = true;
      }
      if (hasDefaultMaxAccounts) {
        this.maxAccountsPerProject = normalizeMaxAccountsPerProject(options.defaultMaxAccountsPerProject);
        initializedConfig = true;
      }
    }
    if (initializedConfig) {
      this.persistState();
    }
  }

  private getSharedConfig(): DispatchSharedConfig {
    return {
      selectedProjects: [...this.sharedSelectedProjects],
      excludedAccountIds: [...this.excludedAccountIds],
      maxConcurrentPerAccount: this.maxConcurrentPerAccount,
      maxAccountsPerProject: this.maxAccountsPerProject,
    };
  }

  private loadPersistedState(): void {
    if (!this.stateFilePath) return;
    try {
      const raw = readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedDispatchState>;
      if (Array.isArray(parsed.leases)) this.leases = parsed.leases;
      if (parsed.checkpoints && typeof parsed.checkpoints === 'object') {
        this.checkpoints = { ...parsed.checkpoints };
      }
      if (Array.isArray(parsed.completedProjectIds)) {
        this.completedProjectIds = new Set(
          parsed.completedProjectIds.map((id) => normalizeProjectKey(id)).filter(Boolean),
        );
      }
      if (Number.isInteger(parsed.leaseSequence) && (parsed.leaseSequence ?? 0) >= 0) {
        this.leaseSequence = parsed.leaseSequence!;
      }
      if (parsed.workersByExecutor && typeof parsed.workersByExecutor === 'object') {
        this.workersByExecutor = { ...parsed.workersByExecutor };
      }
      if (parsed.lastAssignedAtByProject && typeof parsed.lastAssignedAtByProject === 'object') {
        this.lastAssignedAtByProject = { ...parsed.lastAssignedAtByProject };
      }
      if (parsed.sharedConfig && typeof parsed.sharedConfig === 'object') {
        this.sharedSelectedProjects = normalizeStringList(parsed.sharedConfig.selectedProjects);
        this.excludedAccountIds = normalizeStringList(parsed.sharedConfig.excludedAccountIds);
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(parsed.sharedConfig.maxConcurrentPerAccount);
        if (parsed.sharedConfig.maxAccountsPerProject !== undefined) {
          this.maxAccountsPerProject = normalizeMaxAccountsPerProject(parsed.sharedConfig.maxAccountsPerProject);
        }
      }
    } catch {
      // Fresh state when file does not exist or is unreadable
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    try {
      mkdirSync(dirname(this.stateFilePath), { recursive: true });
      const payload: PersistedDispatchState = {
        leases: this.leases,
        checkpoints: this.checkpoints,
        completedProjectIds: [...this.completedProjectIds],
        leaseSequence: this.leaseSequence,
        workersByExecutor: this.workersByExecutor,
        lastAssignedAtByProject: this.lastAssignedAtByProject,
        sharedConfig: this.getSharedConfig(),
      };
      const tmpPath = `${this.stateFilePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmpPath, this.stateFilePath);
    } catch {
      // Non-fatal persistence failure; in-memory state remains authoritative
    }
  }

  private getAggregatedWorkers(now: number): RegisteredWorkerRecord[] {
    const staleThreshold = 30 * 60 * 1000;
    const out: RegisteredWorkerRecord[] = [];
    const seenAccount = new Map<string, RegisteredWorkerRecord>();
    for (const [execId, list] of Object.entries(this.workersByExecutor)) {
      if (!Array.isArray(list)) continue;
      const fresh = list.filter((w) => Number(w.lastSeenAt) > 0 && now - Number(w.lastSeenAt) <= staleThreshold);
      if (fresh.length === 0) {
        delete this.workersByExecutor[execId];
        continue;
      }
      this.workersByExecutor[execId] = fresh;
      for (const rec of fresh) {
        const prev = seenAccount.get(rec.accountId);
        if (!prev || rec.lastSeenAt >= prev.lastSeenAt) {
          seenAccount.set(rec.accountId, { ...rec });
        }
      }
    }
    for (const rec of seenAccount.values()) out.push(rec);
    out.sort(
      (a, b) =>
        a.executorId.localeCompare(b.executorId) ||
        a.authUserIndex - b.authUserIndex ||
        a.accountId.localeCompare(b.accountId),
    );
    return out;
  }

  private pruneExpiredLeases(now: number): boolean {
    const before = this.leases.length;
    this.leases = this.leases.filter((lease) => lease.exactWorkPendingReceipt || Number(lease.expiresAt) > now);
    return this.leases.length !== before;
  }

  private resolveProjectPool(enabledProjects?: string[]): DispatchProject[] {
    const discovered = canonicalizeProjectCatalog(this.loadProjectsFn());
    const byId = new Map<string, DispatchProject>();
    const byLookup = new Map<string, DispatchProject>();
    for (const normalized of discovered) {
      byId.set(normalized.id, normalized);
      byLookup.set(normalized.id, normalized);
      byLookup.set(normalized.name.toLowerCase(), normalized);
      const normName = normalizeProjectKey(normalized.name);
      if (normName && !byLookup.has(normName)) byLookup.set(normName, normalized);
      for (const alias of normalized.aliases ?? []) {
        const low = alias.toLowerCase();
        if (!byLookup.has(low)) byLookup.set(low, normalized);
        const normAlias = normalizeProjectKey(alias);
        if (normAlias && !byLookup.has(normAlias)) byLookup.set(normAlias, normalized);
      }
    }

    const requested = Array.isArray(enabledProjects)
      ? enabledProjects.map((p) => String(p || '').trim()).filter(Boolean)
      : [];

    if (requested.length === 0) {
      return [...byId.values()];
    }

    const selected: DispatchProject[] = [];
    const seen = new Set<string>();
    for (const rawName of requested) {
      const key = normalizeProjectKey(rawName);
      const match = byId.get(key) ?? byLookup.get(rawName.toLowerCase()) ?? byLookup.get(key);
      const project: DispatchProject = match
        ? { ...match }
        : {
            id: key || rawName.toLowerCase(),
            name: rawName,
            connectorName: 'Forge MCP',
            status: 'ready',
            priority: 10,
          };
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      selected.push(project);
    }
    return selected;
  }

  private buildAliasToCanonicalMap(projects: DispatchProject[]): Map<string, string> {
    const aliasMap = new Map<string, string>();
    for (const proj of projects) {
      aliasMap.set(proj.id, proj.id);
      const normName = normalizeProjectKey(proj.name);
      if (normName && !aliasMap.has(normName)) aliasMap.set(normName, proj.id);
      for (const alias of proj.aliases ?? []) {
        const normAlias = normalizeProjectKey(alias);
        if (normAlias && !aliasMap.has(normAlias)) aliasMap.set(normAlias, proj.id);
      }
    }
    return aliasMap;
  }

  private resolveCanonicalProjectId(projectId: string, aliasMap: Map<string, string>): string {
    const key = normalizeProjectKey(projectId);
    return aliasMap.get(key) ?? key;
  }

  private findCheckpointForProject(project: DispatchProject): DispatchCheckpoint | undefined {
    const keys = collectProjectLookupKeys(project);
    let best = this.checkpoints[project.id];
    for (const key of keys) {
      const candidate = this.checkpoints[key];
      if (!candidate) continue;
      if (!best || (Number(candidate.updatedAt) || 0) > (Number(best.updatedAt) || 0)) {
        best = candidate;
      }
    }
    return best;
  }

  private decorateProjects(projects: DispatchProject[]): DispatchProject[] {
    const aliasMap = this.buildAliasToCanonicalMap(projects);
    const activeProjectIds = new Set(this.leases.map((l) => this.resolveCanonicalProjectId(l.projectId, aliasMap)));
    const completedCanonicalIds = new Set(
      [...this.completedProjectIds].map((id) => this.resolveCanonicalProjectId(id, aliasMap)),
    );
    return projects.map((proj) => {
      const checkpoint = this.findCheckpointForProject(proj);
      const release =
        this.controllerHome && proj.repositoryId ? releaseScope(this.controllerHome, proj.repositoryId) : undefined;
      let status: DispatchProject['status'] = 'ready';
      if (activeProjectIds.has(proj.id)) status = 'running';
      else if (completedCanonicalIds.has(proj.id)) status = 'completed';
      else status = 'queued';
      return {
        ...proj,
        ...(release ? { releaseMode: release.mode } : {}),
        status,
        lastSummary: checkpoint?.summary ?? proj.lastSummary,
        lastUpdatedAt: checkpoint?.updatedAt ?? proj.lastUpdatedAt,
      };
    });
  }

  getState(now = Date.now()): {
    ok: true;
    protocolVersion: string;
    serverVersion: string;
    projects: DispatchProject[];
    leases: DispatchLease[];
    workers: RegisteredWorkerRecord[];
    checkpoints: Record<string, DispatchCheckpoint>;
    sharedConfig: DispatchSharedConfig;
  } {
    if (this.pruneExpiredLeases(now)) {
      this.persistState();
    }
    const projects = this.decorateProjects(this.resolveProjectPool());
    return {
      ok: true,
      protocolVersion: FORGE_DISPATCH_PROTOCOL_VERSION,
      serverVersion: this.serverVersion,
      projects,
      leases: this.leases.map((l) => ({ ...l })),
      workers: this.getAggregatedWorkers(now),
      checkpoints: { ...this.checkpoints },
      sharedConfig: this.getSharedConfig(),
    };
  }

  sync(request: DispatchSyncRequest = {}, authorizedWork?: AuthorizedExactDispatchWork): DispatchSyncResponse {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    const executorId = String(request.executorId || 'chrome-ext-default').trim() || 'chrome-ext-default';
    const executorType: DispatchExecutorType =
      String(request.executorType || 'chrome_gemini').trim() || 'chrome_gemini';
    const workers = Array.isArray(request.workers) ? request.workers : [];

    let dirty = this.pruneExpiredLeases(now);

    if (request.updateSharedConfig === true) {
      if (Array.isArray(request.enabledProjects)) {
        const resolved = this.resolveProjectPool(request.enabledProjects);
        this.sharedSelectedProjects = request.enabledProjects.length === 0 ? [] : resolved.map((p) => p.id);
        dirty = true;
      }
      if (Array.isArray(request.excludedAccountIds)) {
        this.excludedAccountIds = normalizeStringList(request.excludedAccountIds);
        dirty = true;
      }
      if (request.maxConcurrentPerAccount !== undefined) {
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(
          request.maxConcurrentPerAccount,
          this.maxConcurrentPerAccount,
        );
        dirty = true;
      }
      if (request.maxAccountsPerProject !== undefined) {
        this.maxAccountsPerProject = normalizeMaxAccountsPerProject(
          request.maxAccountsPerProject,
          this.maxAccountsPerProject,
        );
        dirty = true;
      }
    }

    const workerByAccount = new Map<string, DispatchWorkerSnapshot>();
    const registeredRecords: RegisteredWorkerRecord[] = [];
    for (const worker of workers) {
      const accountId = String(worker?.accountId || '').trim();
      if (!accountId) continue;
      const normalized: DispatchWorkerSnapshot = {
        workerId: String(worker.workerId || accountId),
        accountId,
        email: String(worker.email || accountId.replace(/^google:/, '')),
        displayName: worker.displayName ? String(worker.displayName) : undefined,
        authUserIndex: Number.isInteger(worker.authUserIndex) ? worker.authUserIndex : 0,
        status: worker.status || 'idle',
        quotaResetAt: Number(worker.quotaResetAt) || 0,
        activeProjectId: worker.activeProjectId ? String(worker.activeProjectId) : undefined,
        activeLeaseId: worker.activeLeaseId ? String(worker.activeLeaseId) : undefined,
      };
      workerByAccount.set(accountId, normalized);
      registeredRecords.push({
        ...normalized,
        executorId,
        executorType,
        lastSeenAt: now,
      });
    }
    if (registeredRecords.length > 0) {
      this.workersByExecutor[executorId] = registeredRecords;
      dirty = true;
    }

    const catalogProjects = this.resolveProjectPool();
    const aliasMap = this.buildAliasToCanonicalMap(catalogProjects);
    const effectiveProjectSelection =
      this.sharedSelectedProjects.length > 0
        ? this.sharedSelectedProjects
        : Array.isArray(request.enabledProjects)
          ? request.enabledProjects
          : [];
    const pool = this.resolveProjectPool(effectiveProjectSelection);
    const poolIds = new Set(pool.map((p) => p.id));
    const effectiveExcluded =
      this.excludedAccountIds.length > 0 ? this.excludedAccountIds : normalizeStringList(request.excludedAccountIds);

    const visibleProjectsMap = new Map<string, DispatchProject>();
    for (const proj of catalogProjects) visibleProjectsMap.set(proj.id, proj);
    for (const proj of pool) {
      if (!visibleProjectsMap.has(proj.id)) visibleProjectsMap.set(proj.id, proj);
    }
    const visibleProjects = [...visibleProjectsMap.values()];

    if (request.registerOnly === true) {
      if (dirty) this.persistState();
      return {
        ok: true,
        protocolVersion: FORGE_DISPATCH_PROTOCOL_VERSION,
        serverVersion: this.serverVersion,
        projects: this.decorateProjects(visibleProjects),
        leases: this.leases.map((l) => ({ ...l })),
        workers: this.getAggregatedWorkers(now),
        assignments: [],
        sharedConfig: this.getSharedConfig(),
      };
    }

    // Reconcile existing leases belonging to this executor:
    // - Release if the holding worker is excluded, quota_cooldown, security_paused, paused, or removed
    // - Release if the project was deselected from active selection
    // - Renew otherwise
    const retainedLeases: DispatchLease[] = [];
    for (const lease of this.leases) {
      // A worker heartbeat cannot supply proof of send or mutate exact-work reservations.
      if (lease.exactWorkPendingReceipt) {
        retainedLeases.push(lease);
        continue;
      }
      if (lease.executorId !== executorId) {
        if (isAccountExcluded(lease.accountId, effectiveExcluded)) {
          dirty = true;
          continue;
        }
        retainedLeases.push(lease);
        continue;
      }
      const worker = workerByAccount.get(lease.accountId);
      const excluded = isAccountExcluded(lease.accountId, effectiveExcluded);
      const canonicalLeaseProjectId = this.resolveCanonicalProjectId(lease.projectId, aliasMap);
      const projectStillEnabled = poolIds.size === 0 || poolIds.has(canonicalLeaseProjectId);
      const workerHealthy =
        !excluded &&
        Boolean(worker) &&
        worker!.status !== 'quota_cooldown' &&
        worker!.status !== 'security_paused' &&
        worker!.status !== 'paused';

      if (!workerHealthy || !projectStillEnabled) {
        dirty = true;
        const releaseReason = excluded
          ? 'account_excluded'
          : worker?.status === 'quota_cooldown'
            ? 'quota_exhausted'
            : worker?.status === 'security_paused'
              ? 'security_stop'
              : worker?.status === 'paused'
                ? 'account_paused'
                : 'worker_unavailable';
        const existingCp = this.checkpoints[lease.projectId];
        this.checkpoints[lease.projectId] = {
          projectId: lease.projectId,
          projectName: lease.projectName,
          ...(existingCp?.summary
            ? {
                ...(existingCp.summaryCode ? { summaryCode: existingCp.summaryCode } : {}),
                ...(existingCp.summaryParams ? { summaryParams: existingCp.summaryParams } : {}),
              }
            : {
                summaryCode: 'lease_released_waiting_takeover' as DispatchCheckpointSummaryCode,
                summaryParams: { accountId: lease.accountId, releaseReason },
              }),
          summary: existingCp?.summary || `上一执行账号（${lease.accountId}）已释放租约，等待接管继续推进。`,
          conversationUrl: existingCp?.conversationUrl ?? lease.conversationUrl,
          updatedAt: now,
          updatedByAccountId: lease.accountId,
          releaseReason,
        };
        continue;
      }

      lease.renewedAt = now;
      lease.expiresAt = now + this.leaseTtlMs;
      lease.authUserIndex = worker!.authUserIndex;
      retainedLeases.push(lease);
      dirty = true;
    }
    this.leases = retainedLeases;

    // Assign projects allowing multiple distinct accounts per project up to maxAccountsPerProject
    // (0 = unlimited distinct accounts), while prioritizing uncovered projects first (least active
    // accounts per project) and preventing duplicate leases for the same (project, account) pair.
    const leasedAccountsByProject = new Map<string, Set<string>>();
    const exactLockedProjectIds = new Set<string>();
    const addLeasedAccount = (projKey: string, accountId: string) => {
      if (!projKey || !accountId) return;
      let set = leasedAccountsByProject.get(projKey);
      if (!set) {
        set = new Set<string>();
        leasedAccountsByProject.set(projKey, set);
      }
      set.add(accountId);
    };
    for (const lease of this.leases) {
      const canonicalId = this.resolveCanonicalProjectId(lease.projectId, aliasMap);
      addLeasedAccount(lease.projectId, lease.accountId);
      addLeasedAccount(canonicalId, lease.accountId);
      if (lease.exactWorkPendingReceipt) {
        exactLockedProjectIds.add(lease.projectId);
        exactLockedProjectIds.add(canonicalId);
      }
    }
    const completedCanonicalIds = new Set(
      [...this.completedProjectIds].map((id) => this.resolveCanonicalProjectId(id, aliasMap)),
    );
    const activeLeaseCountByAccount = new Map<string, number>();
    for (const lease of this.leases) {
      activeLeaseCountByAccount.set(lease.accountId, (activeLeaseCountByAccount.get(lease.accountId) ?? 0) + 1);
    }

    const effectiveMaxPerAccount = normalizeMaxConcurrentPerAccount(
      request.updateSharedConfig ? request.maxConcurrentPerAccount : undefined,
      this.maxConcurrentPerAccount,
    );
    const effectiveMaxAccountsPerProject = normalizeMaxAccountsPerProject(
      request.updateSharedConfig ? request.maxAccountsPerProject : undefined,
      this.maxAccountsPerProject,
    );

    const poolOrder = new Map<string, number>();
    pool.forEach((p, idx) => {
      if (!poolOrder.has(p.id)) poolOrder.set(p.id, idx);
    });
    const baseAssignableProjects = pool.filter((p) => {
      if (completedCanonicalIds.has(p.id) || exactLockedProjectIds.has(p.id)) return false;
      const release =
        this.controllerHome && p.repositoryId ? releaseScope(this.controllerHome, p.repositoryId) : undefined;
      if (
        release &&
        this.controllerHome &&
        (authorizedWork
          ? !releaseAllows(this.controllerHome, p.repositoryId, authorizedWork.work.requirement.id)
          : release.mode !== 'release')
      ) {
        return false;
      }
      if (authorizedWork && (authorizedWork.executorId !== executorId || authorizedWork.work?.projectId !== p.id)) {
        return false;
      }
      return true;
    });

    const selectedAccounts =
      Array.isArray(request.selectedAccountIds) && request.selectedAccountIds.length > 0
        ? new Set(request.selectedAccountIds.map((id) => String(id || '').trim()).filter(Boolean))
        : null;
    const eligibleWorkers = [...workerByAccount.values()].filter(
      (w) =>
        (w.status === 'idle' || w.status === 'busy') &&
        !isAccountExcluded(w.accountId, effectiveExcluded) &&
        (!selectedAccounts || selectedAccounts.has(w.accountId)),
    );

    const serialAccounts = this.serialAccountsByExecutor.get(executorId);
    const exactAccounts = this.exactAccountsByExecutor.get(executorId);
    const otherActiveWorkers = this.getAggregatedWorkers(now).filter(
      (w) =>
        w.executorId !== executorId &&
        !workerByAccount.has(w.accountId) &&
        (w.status === 'idle' || w.status === 'busy') &&
        !isAccountExcluded(w.accountId, effectiveExcluded) &&
        Number(w.lastSeenAt) > 0 &&
        now - Number(w.lastSeenAt) <= DEFAULT_FAIRNESS_FRESHNESS_MS,
    );
    const hasUnderloadedOtherWorker = (
      project: DispatchProject,
      candidateAccountId: string,
      projectAccounts?: Set<string>,
    ): boolean => {
      if (authorizedWork || otherActiveWorkers.length === 0) return false;
      const candCount = activeLeaseCountByAccount.get(candidateAccountId) ?? 0;
      if (candCount <= 0) return false;
      return otherActiveWorkers.some((other) => {
        if (projectAccounts?.has(other.accountId)) return false;
        const otherSerial = this.serialAccountsByExecutor.get(other.executorId)?.has(other.accountId);
        const otherExact = this.exactAccountsByExecutor.get(other.executorId)?.has(other.accountId);
        if (otherExact) return false;
        const otherMax = otherSerial ? 1 : effectiveMaxPerAccount;
        const otherCount = activeLeaseCountByAccount.get(other.accountId) ?? 0;
        if (otherCount >= otherMax) return false;
        return otherCount < candCount;
      });
    };
    const assignments: DispatchAssignment[] = [];
    const maxLoopIterations = Math.max(
      1,
      eligibleWorkers.length * effectiveMaxPerAccount + baseAssignableProjects.length,
    );
    for (let iter = 0; iter < maxLoopIterations; iter += 1) {
      const candidates = baseAssignableProjects
        .filter((p) => {
          if (exactLockedProjectIds.has(p.id)) return false;
          const activeCount = leasedAccountsByProject.get(p.id)?.size ?? 0;
          if (effectiveMaxAccountsPerProject > 0 && activeCount >= effectiveMaxAccountsPerProject) return false;
          return true;
        })
        .sort(
          (a, b) =>
            (leasedAccountsByProject.get(a.id)?.size ?? 0) - (leasedAccountsByProject.get(b.id)?.size ?? 0) ||
            b.priority - a.priority ||
            (this.lastAssignedAtByProject[a.id] ?? 0) - (this.lastAssignedAtByProject[b.id] ?? 0) ||
            (poolOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (poolOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
            a.name.localeCompare(b.name),
        );
      let chosenProject: DispatchProject | undefined;
      let chosenWorker: DispatchWorkerSnapshot | undefined;
      let chosenExactWork: ReturnType<typeof sealExactDispatchWork>;
      let chosenPriorActiveCount = 0;
      for (const project of candidates) {
        const projectAccounts = leasedAccountsByProject.get(project.id);
        const available = eligibleWorkers
          .filter((w) => {
            if (projectAccounts?.has(w.accountId)) return false;
            const maxInFlight = serialAccounts?.has(w.accountId) ? 1 : effectiveMaxPerAccount;
            return (activeLeaseCountByAccount.get(w.accountId) ?? 0) < maxInFlight;
          })
          .sort(
            (a, b) =>
              (activeLeaseCountByAccount.get(a.accountId) ?? 0) - (activeLeaseCountByAccount.get(b.accountId) ?? 0) ||
              a.authUserIndex - b.authUserIndex ||
              a.accountId.localeCompare(b.accountId),
          );
        for (const candidate of available) {
          const exact = exactAccounts?.has(candidate.accountId) === true;
          if (!authorizedWork) {
            if (exact) continue;
            if (hasUnderloadedOtherWorker(project, candidate.accountId, projectAccounts)) continue;
            chosenProject = project;
            chosenWorker = candidate;
            chosenPriorActiveCount = projectAccounts?.size ?? 0;
            break;
          }
          if (!exact || authorizedWork.accountId !== candidate.accountId) continue;
          const sealed = sealExactDispatchWork(authorizedWork.work, project, this.exactWorkAuthority);
          if (!sealed) continue;
          chosenProject = project;
          chosenWorker = candidate;
          chosenExactWork = sealed;
          chosenPriorActiveCount = projectAccounts?.size ?? 0;
          break;
        }
        if (chosenProject && chosenWorker) break;
      }
      if (!chosenProject || !chosenWorker) break;
      const project = chosenProject;
      const worker = chosenWorker;
      const exactWork = chosenExactWork;
      const release =
        this.controllerHome && project.repositoryId
          ? releaseScope(this.controllerHome, project.repositoryId)
          : undefined;
      const peerProjectLanes = this.leases
        .filter((l) => this.resolveCanonicalProjectId(l.projectId, aliasMap) === project.id && l.lane)
        .map((l) => l.lane!);
      const laneDecision = exactWork
        ? null
        : resolveLaneForAssignment({
            controllerHome: this.controllerHome,
            project,
            peerLanes: peerProjectLanes,
            peerAccountCount: chosenPriorActiveCount,
            hostPressure: this.hostPressureOverride,
            heavyLocalDeferred: this.heavyLocalDeferredUntil > now,
            now,
          });
      this.leaseSequence += 1;
      const leaseId = `lease_${project.id}_${now}_${this.leaseSequence}`;
      const checkpoint = this.findCheckpointForProject(project);
      const lease: DispatchLease = {
        leaseId,
        projectId: project.id,
        projectName: project.name,
        executorId,
        executorType,
        workerId: worker.workerId,
        accountId: worker.accountId,
        authUserIndex: worker.authUserIndex,
        status: 'active',
        ...(exactWork ? { exactWorkPendingReceipt: true as const } : {}),
        acquiredAt: now,
        renewedAt: now,
        expiresAt: now + this.leaseTtlMs,
        requireForge: true,
        forgeConnectorName: project.connectorName || 'Forge MCP',
        ...(laneDecision
          ? {
              lane: laneDecision.lane,
              resourceProfile: laneDecision.resourceProfile,
              botId: laneDecision.botId,
              ...(laneDecision.botRunId ? { botRunId: laneDecision.botRunId } : {}),
              targetRequirementId: laneDecision.targetRequirementId ?? null,
              ...(laneDecision.journeyTag ? { journeyTag: laneDecision.journeyTag } : {}),
            }
          : {}),
      };
      this.leases.push(lease);
      this.lastAssignedAtByProject[project.id] = now;
      addLeasedAccount(project.id, worker.accountId);
      if (exactWork) exactLockedProjectIds.add(project.id);
      activeLeaseCountByAccount.set(worker.accountId, (activeLeaseCountByAccount.get(worker.accountId) ?? 0) + 1);
      assignments.push({
        leaseId,
        projectId: project.id,
        projectName: project.name,
        accountId: worker.accountId,
        authUserIndex: worker.authUserIndex,
        ...(exactWork || release || laneDecision
          ? {}
          : {
              promptCode: (checkpoint?.summary ? 'continue_project_handoff' : 'start_project') as DispatchPromptCode,
              promptParams: {
                projectId: project.id,
                projectName: project.name || project.id,
                ...(project.rootPath ? { rootPath: project.rootPath } : {}),
                ...(checkpoint?.releaseReason ? { releaseReason: checkpoint.releaseReason } : {}),
              },
            }),
        prompt:
          exactWork?.prompt ??
          laneDecision?.prompt ??
          (release
            ? `通过 Forge 继续 ${project.name.slice(0, 80)}。使用 release-manager，读取最新原生需求。${release.guidance}`
            : buildAssignmentPrompt(project, checkpoint, chosenPriorActiveCount)),
        ...(laneDecision
          ? {
              promptSource: laneDecision.promptSource,
              lane: laneDecision.lane,
              resourceProfile: laneDecision.resourceProfile,
              botId: laneDecision.botId,
              ...(laneDecision.botRunId ? { botRunId: laneDecision.botRunId } : {}),
              targetRequirementId: laneDecision.targetRequirementId ?? null,
              ...(laneDecision.journeyTag ? { journeyTag: laneDecision.journeyTag } : {}),
              resetSession: laneDecision.resetSession,
              ...(laneDecision.resetReason ? { resetReason: laneDecision.resetReason } : {}),
            }
          : {}),
        ...(exactWork ? { exactWork: exactWork.work } : {}),
        requireForge: true,
        forgeConnectorName: lease.forgeConnectorName,
      });
      dirty = true;
    }

    if (dirty) {
      this.persistState();
    }

    return {
      ok: true,
      protocolVersion: FORGE_DISPATCH_PROTOCOL_VERSION,
      serverVersion: this.serverVersion,
      projects: this.decorateProjects(visibleProjects),
      leases: this.leases.map((l) => ({ ...l })),
      workers: this.getAggregatedWorkers(now),
      assignments,
      sharedConfig: this.getSharedConfig(),
    };
  }

  release(request: DispatchReleaseRequest = {}): {
    ok: boolean;
    reason?: 'trusted_exact_work_receipt_required';
    releasedCount: number;
    leases: DispatchLease[];
  } {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    this.pruneExpiredLeases(now);
    const targetLeaseId = String(request.leaseId || '').trim();
    const targetProjectId = normalizeProjectKey(request.projectId || '');
    const targetAccountId = String(request.accountId || '').trim();
    const aliasMap = this.buildAliasToCanonicalMap(this.resolveProjectPool());
    const canonicalTargetProjectId = targetProjectId ? this.resolveCanonicalProjectId(targetProjectId, aliasMap) : '';

    const released: DispatchLease[] = [];
    const remaining: DispatchLease[] = [];
    for (const lease of this.leases) {
      const matchesLease = Boolean(targetLeaseId) && lease.leaseId === targetLeaseId;
      const matchesProject =
        Boolean(canonicalTargetProjectId) &&
        this.resolveCanonicalProjectId(lease.projectId, aliasMap) === canonicalTargetProjectId;
      const matchesAccount = Boolean(targetAccountId) && lease.accountId === targetAccountId;
      const shouldRelease = targetLeaseId
        ? matchesLease
        : targetProjectId && targetAccountId
          ? matchesProject && matchesAccount
          : matchesProject || matchesAccount;
      if (shouldRelease && lease.exactWorkPendingReceipt) {
        return {
          ok: false,
          reason: 'trusted_exact_work_receipt_required',
          releasedCount: 0,
          leases: this.leases.map((item) => ({ ...item })),
        };
      }
      if (shouldRelease) released.push(lease);
      else remaining.push(lease);
    }

    this.leases = remaining;
    for (const lease of released) {
      const existingCp = this.checkpoints[lease.projectId];
      this.checkpoints[lease.projectId] = {
        projectId: lease.projectId,
        projectName: lease.projectName,
        ...(!String(request.checkpointSummary || '').trim() && !existingCp?.summary
          ? {
              summaryCode: 'lease_released' as DispatchCheckpointSummaryCode,
              summaryParams: {
                accountId: lease.accountId,
                projectName: lease.projectName,
                releaseReason: String(request.reason || 'released'),
              },
            }
          : {}),
        summary:
          String(request.checkpointSummary || '').trim() ||
          existingCp?.summary ||
          `账号 ${lease.accountId} 释放了「${lease.projectName}」租约（原因：${request.reason || 'released'}）。`,
        conversationUrl: String(request.conversationUrl || '').trim() || existingCp?.conversationUrl,
        updatedAt: now,
        updatedByAccountId: lease.accountId,
        releaseReason: String(request.reason || 'released'),
      };
    }

    if (released.length > 0) {
      if (hasHostPressureSignal(`${request.reason || ''} ${request.checkpointSummary || ''}`)) {
        this.heavyLocalDeferredUntil = Math.max(this.heavyLocalDeferredUntil, now + HEAVY_LOCAL_DEFER_MS);
      }
      this.persistState();
    }
    return { ok: true, releasedCount: released.length, leases: this.leases.map((l) => ({ ...l })) };
  }

  followup(request: DispatchFollowUpRequest = {}): DispatchFollowUpResponse {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    this.pruneExpiredLeases(now);
    const targetLeaseId = String(request.leaseId || '').trim();
    const targetProjectId = normalizeProjectKey(request.projectId || '');
    const targetAccountId = String(request.accountId || '').trim();
    const projects = this.resolveProjectPool();
    const aliasMap = this.buildAliasToCanonicalMap(projects);
    const canonicalProjectId = targetProjectId ? this.resolveCanonicalProjectId(targetProjectId, aliasMap) : '';
    const lease = this.leases.find(
      (l) =>
        (targetLeaseId && l.leaseId === targetLeaseId) ||
        (canonicalProjectId &&
          this.resolveCanonicalProjectId(l.projectId, aliasMap) === canonicalProjectId &&
          (!targetAccountId || l.accountId === targetAccountId)),
    );
    if (!lease) return { ok: false, action: 'wait', reason: 'lease_not_active' };
    const project = projects.find((p) => p.id === this.resolveCanonicalProjectId(lease.projectId, aliasMap));
    if (!project) return { ok: false, action: 'wait', reason: 'project_not_found' };
    if (hasHostPressureSignal(String(request.lastSummary || ''))) {
      this.heavyLocalDeferredUntil = Math.max(this.heavyLocalDeferredUntil, now + HEAVY_LOCAL_DEFER_MS);
    }
    const peerLanes = this.leases
      .filter(
        (l) =>
          l.leaseId !== lease.leaseId && this.resolveCanonicalProjectId(l.projectId, aliasMap) === project.id && l.lane,
      )
      .map((l) => l.lane!);
    const outcome = evaluateLeaseFollowUp({
      controllerHome: this.controllerHome,
      lease,
      project,
      peerLanes,
      hostPressure: this.hostPressureOverride,
      heavyLocalDeferred: this.heavyLocalDeferredUntil > now,
      leaseTtlMs: this.leaseTtlMs,
      request,
      now,
    });
    if (outcome.mutatedLease) this.persistState();
    return outcome.response;
  }

  complete(request: DispatchCompleteRequest = {}): {
    ok: boolean;
    reason?: 'trusted_exact_work_receipt_required';
    completedProjectId: string;
    leases: DispatchLease[];
  } {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    this.pruneExpiredLeases(now);
    const targetLeaseId = String(request.leaseId || '').trim();
    const targetProjectId = normalizeProjectKey(request.projectId || '');
    const targetAccountId = String(request.accountId || '').trim();
    const aliasMap = this.buildAliasToCanonicalMap(this.resolveProjectPool());
    const canonicalTargetProjectId = targetProjectId ? this.resolveCanonicalProjectId(targetProjectId, aliasMap) : '';

    if (
      this.leases.some(
        (lease) =>
          lease.exactWorkPendingReceipt &&
          ((targetLeaseId && lease.leaseId === targetLeaseId) ||
            (canonicalTargetProjectId &&
              this.resolveCanonicalProjectId(lease.projectId, aliasMap) === canonicalTargetProjectId)),
      )
    ) {
      return {
        ok: false,
        reason: 'trusted_exact_work_receipt_required',
        completedProjectId: '',
        leases: this.leases.map((item) => ({ ...item })),
      };
    }

    let resolvedProjectId = canonicalTargetProjectId;
    let resolvedProjectName = request.projectId || canonicalTargetProjectId;
    const remaining: DispatchLease[] = [];
    for (const lease of this.leases) {
      const match =
        (targetLeaseId && lease.leaseId === targetLeaseId) ||
        (canonicalTargetProjectId &&
          this.resolveCanonicalProjectId(lease.projectId, aliasMap) === canonicalTargetProjectId &&
          (!targetAccountId || lease.accountId === targetAccountId));
      if (match) {
        resolvedProjectId = lease.projectId;
        resolvedProjectName = lease.projectName;
      } else {
        remaining.push(lease);
      }
    }
    this.leases = remaining;

    if (resolvedProjectId) {
      if (request.status !== 'checkpoint') {
        this.completedProjectIds.add(resolvedProjectId);
      }
      this.checkpoints[resolvedProjectId] = {
        projectId: resolvedProjectId,
        projectName: resolvedProjectName,
        ...(!String(request.summary || '').trim()
          ? {
              summaryCode: 'stage_completed' as DispatchCheckpointSummaryCode,
              summaryParams: { projectId: resolvedProjectId, projectName: resolvedProjectName },
            }
          : {}),
        summary: String(request.summary || '').trim() || '本阶段推进已完成。',
        conversationUrl: String(request.conversationUrl || '').trim() || undefined,
        updatedAt: now,
        updatedByAccountId: targetAccountId || undefined,
        releaseReason: request.status === 'checkpoint' ? 'checkpoint' : 'completed',
      };
      if (hasHostPressureSignal(String(request.summary || ''))) {
        this.heavyLocalDeferredUntil = Math.max(this.heavyLocalDeferredUntil, now + HEAVY_LOCAL_DEFER_MS);
      }
      this.persistState();
    }

    return {
      ok: true,
      completedProjectId: resolvedProjectId,
      leases: this.leases.map((l) => ({ ...l })),
    };
  }
}
