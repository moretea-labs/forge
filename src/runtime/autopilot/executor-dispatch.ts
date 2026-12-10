import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listAllProjectIdentities } from '../control-plane/workspace/workspace-store';
import { listRepositories } from '../repositories/registry';

export const FORGE_DISPATCH_PROTOCOL_VERSION = '1.0';
export const DEFAULT_DISPATCH_LEASE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 2;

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
  rootPath?: string;
  lastSummary?: string;
  lastUpdatedAt?: number;
}

export interface DispatchSharedConfig {
  selectedProjects: string[];
  excludedAccountIds: string[];
  maxConcurrentPerAccount: number;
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
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
  conversationUrl?: string;
  requireForge: boolean;
  forgeConnectorName?: string;
}

export interface DispatchAssignment {
  leaseId: string;
  projectId: string;
  projectName: string;
  accountId: string;
  authUserIndex: number;
  prompt: string;
  requireForge: boolean;
  forgeConnectorName?: string;
  conversationUrl?: string;
}

export interface DispatchCheckpoint {
  projectId: string;
  projectName: string;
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
  overwriteSharedConfig?: boolean;
}

function normalizeMaxConcurrentPerAccount(value: unknown, fallback = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT): number {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 5) {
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
  const normId = String(accountId || '').trim().toLowerCase();
  if (!normId) return false;
  const email = normId.replace(/^google:/, '');
  const localPart = email.includes('@') ? email.split('@')[0]! : email;
  for (const rawPattern of excludedPatterns) {
    const pattern = String(rawPattern || '').trim().toLowerCase();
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
  const discovered = new Map<string, DispatchProject>();
  if (controllerHome) {
    try {
      const identities = listAllProjectIdentities(controllerHome);
      for (const record of identities) {
        const val = record?.value;
        const name = String(val?.displayName || val?.projectId || '').trim();
        const id = normalizeProjectKey(val?.projectId || name);
        if (!id) continue;
        discovered.set(id, {
          id,
          name: name || id,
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
      if (!discovered.has(id)) {
        discovered.set(id, {
          id,
          name: rawName || id,
          connectorName: 'Forge MCP',
          status: 'ready',
          priority: 10,
          repositoryId: String(repo?.repoId || ''),
          rootPath,
        });
      } else {
        const existing = discovered.get(id)!;
        existing.repositoryId = existing.repositoryId || String(repo?.repoId || '');
        existing.rootPath = existing.rootPath || rootPath;
      }
    }
  } catch {
    // Graceful degradation when no Forge repository registry exists yet
  }

  return [...discovered.values()];
}

function buildAssignmentPrompt(project: DispatchProject, checkpoint?: DispatchCheckpoint): string {
  const projectLabel = project.name || project.id;
  const repoHint = project.rootPath ? `（本地目录：${project.rootPath}）` : '';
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
      '请先通过 Forge 检查当前仓库 git status、未完成计划与测试状态，从断点继续推进直至完成本阶段目标并回报最新进度。',
    ].join('\n');
  }
  return [
    `开始自动推进 Forge 项目「${projectLabel}」${repoHint}。`,
    '请先通过 Forge 检查该项目的当前分支、待办计划/Issue 与最新提交状态，按优先级持续推进并运行验证。',
  ].join('\n');
}

export class ForgeExecutorDispatcher {
  private readonly controllerHome?: string;
  private readonly stateFilePath?: string;
  private readonly serverVersion: string;
  private readonly leaseTtlMs: number;
  private readonly loadProjectsFn: () => DispatchProject[];

  private leases: DispatchLease[] = [];
  private checkpoints: Record<string, DispatchCheckpoint> = {};
  private completedProjectIds = new Set<string>();
  private leaseSequence = 0;
  private workersByExecutor: Record<string, RegisteredWorkerRecord[]> = {};
  private sharedSelectedProjects: string[] = [];
  private excludedAccountIds: string[] = [];
  private maxConcurrentPerAccount = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT;

  constructor(options: ForgeExecutorDispatcherOptions = {}) {
    this.controllerHome = options.controllerHome;
    this.stateFilePath =
      options.stateFilePath ??
      (options.controllerHome ? join(options.controllerHome, 'executor-dispatch-state.json') : undefined);
    this.serverVersion = options.serverVersion ?? 'forge-dispatch-1.2.0';
    this.leaseTtlMs =
      Number.isFinite(options.leaseTtlMs) && (options.leaseTtlMs ?? 0) >= 5000
        ? Math.round(options.leaseTtlMs!)
        : DEFAULT_DISPATCH_LEASE_TTL_MS;
    this.loadProjectsFn = options.loadProjects ?? (() => defaultLoadForgeProjects(this.controllerHome));
    this.loadPersistedState();

    let initializedConfig = false;
    const defaultSelected = normalizeStringList(options.defaultSelectedProjects);
    const defaultExcluded = normalizeStringList(options.defaultExcludedAccountIds);
    const hasDefaultMax = options.defaultMaxConcurrentPerAccount !== undefined;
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
        this.completedProjectIds = new Set(parsed.completedProjectIds.map((id) => normalizeProjectKey(id)).filter(Boolean));
      }
      if (Number.isInteger(parsed.leaseSequence) && (parsed.leaseSequence ?? 0) >= 0) {
        this.leaseSequence = parsed.leaseSequence!;
      }
      if (parsed.workersByExecutor && typeof parsed.workersByExecutor === 'object') {
        this.workersByExecutor = { ...parsed.workersByExecutor };
      }
      if (parsed.sharedConfig && typeof parsed.sharedConfig === 'object') {
        this.sharedSelectedProjects = normalizeStringList(parsed.sharedConfig.selectedProjects);
        this.excludedAccountIds = normalizeStringList(parsed.sharedConfig.excludedAccountIds);
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(parsed.sharedConfig.maxConcurrentPerAccount);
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
    out.sort((a, b) => a.executorId.localeCompare(b.executorId) || a.authUserIndex - b.authUserIndex || a.accountId.localeCompare(b.accountId));
    return out;
  }

  private pruneExpiredLeases(now: number): boolean {
    const before = this.leases.length;
    this.leases = this.leases.filter((lease) => Number(lease.expiresAt) > now);
    return this.leases.length !== before;
  }

  private resolveProjectPool(enabledProjects?: string[]): DispatchProject[] {
    const discovered = this.loadProjectsFn();
    const byId = new Map<string, DispatchProject>();
    const byLookup = new Map<string, DispatchProject>();
    for (const proj of discovered) {
      const id = normalizeProjectKey(proj.id || proj.name);
      if (!id) continue;
      const aliases = normalizeStringList(proj.aliases);
      const normalized: DispatchProject = {
        ...proj,
        id,
        name: String(proj.name || id),
        ...(aliases.length > 0 ? { aliases } : {}),
        priority: Number.isFinite(proj.priority) ? proj.priority : 10,
      };
      byId.set(id, normalized);
      byLookup.set(normalized.name.toLowerCase(), normalized);
      for (const alias of aliases) {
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

  private decorateProjects(projects: DispatchProject[]): DispatchProject[] {
    const activeProjectIds = new Set(this.leases.map((l) => l.projectId));
    return projects.map((proj) => {
      const checkpoint = this.checkpoints[proj.id];
      let status: DispatchProject['status'] = 'ready';
      if (activeProjectIds.has(proj.id)) status = 'running';
      else if (this.completedProjectIds.has(proj.id)) status = 'completed';
      else status = 'queued';
      return {
        ...proj,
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

  sync(request: DispatchSyncRequest = {}): DispatchSyncResponse {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    const executorId = String(request.executorId || 'chrome-ext-default').trim() || 'chrome-ext-default';
    const executorType: DispatchExecutorType = String(request.executorType || 'chrome_gemini').trim() || 'chrome_gemini';
    const workers = Array.isArray(request.workers) ? request.workers : [];

    let dirty = this.pruneExpiredLeases(now);

    if (request.updateSharedConfig === true) {
      if (Array.isArray(request.enabledProjects)) {
        const resolved = this.resolveProjectPool(request.enabledProjects);
        this.sharedSelectedProjects =
          request.enabledProjects.length === 0 ? [] : resolved.map((p) => p.id);
        dirty = true;
      }
      if (Array.isArray(request.excludedAccountIds)) {
        this.excludedAccountIds = normalizeStringList(request.excludedAccountIds);
        dirty = true;
      }
      if (request.maxConcurrentPerAccount !== undefined) {
        this.maxConcurrentPerAccount = normalizeMaxConcurrentPerAccount(request.maxConcurrentPerAccount, this.maxConcurrentPerAccount);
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
    const effectiveProjectSelection =
      this.sharedSelectedProjects.length > 0
        ? this.sharedSelectedProjects
        : Array.isArray(request.enabledProjects)
          ? request.enabledProjects
          : [];
    const pool = this.resolveProjectPool(effectiveProjectSelection);
    const poolIds = new Set(pool.map((p) => p.id));
    const effectiveExcluded =
      this.excludedAccountIds.length > 0
        ? this.excludedAccountIds
        : normalizeStringList(request.excludedAccountIds);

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
      const projectStillEnabled = poolIds.size === 0 || poolIds.has(lease.projectId);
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

    // Assign free projects with strict 1-lease-per-project mutual exclusion,
    // distributing across eligible accounts by least active leases up to maxConcurrentPerAccount.
    const leasedProjectIds = new Set(this.leases.map((l) => l.projectId));
    const activeLeaseCountByAccount = new Map<string, number>();
    for (const lease of this.leases) {
      activeLeaseCountByAccount.set(lease.accountId, (activeLeaseCountByAccount.get(lease.accountId) ?? 0) + 1);
    }

    const effectiveMaxPerAccount = normalizeMaxConcurrentPerAccount(
      request.updateSharedConfig ? request.maxConcurrentPerAccount : undefined,
      this.maxConcurrentPerAccount,
    );

    const assignableProjects = pool
      .filter((p) => !leasedProjectIds.has(p.id) && !this.completedProjectIds.has(p.id))
      .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));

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

    const assignments: DispatchAssignment[] = [];
    for (const project of assignableProjects) {
      if (leasedProjectIds.has(project.id)) continue;
      const available = eligibleWorkers
        .filter((w) => (activeLeaseCountByAccount.get(w.accountId) ?? 0) < effectiveMaxPerAccount)
        .sort(
          (a, b) =>
            (activeLeaseCountByAccount.get(a.accountId) ?? 0) - (activeLeaseCountByAccount.get(b.accountId) ?? 0) ||
            a.authUserIndex - b.authUserIndex ||
            a.accountId.localeCompare(b.accountId),
        );
      const worker = available[0];
      if (!worker) break;
      this.leaseSequence += 1;
      const leaseId = `lease_${project.id}_${now}_${this.leaseSequence}`;
      const checkpoint = this.checkpoints[project.id];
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
        acquiredAt: now,
        renewedAt: now,
        expiresAt: now + this.leaseTtlMs,
        requireForge: true,
        forgeConnectorName: project.connectorName || 'Forge MCP',
      };
      this.leases.push(lease);
      leasedProjectIds.add(project.id);
      activeLeaseCountByAccount.set(worker.accountId, (activeLeaseCountByAccount.get(worker.accountId) ?? 0) + 1);
      assignments.push({
        leaseId,
        projectId: project.id,
        projectName: project.name,
        accountId: worker.accountId,
        authUserIndex: worker.authUserIndex,
        prompt: buildAssignmentPrompt(project, checkpoint),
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
    ok: true;
    releasedCount: number;
    leases: DispatchLease[];
  } {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    this.pruneExpiredLeases(now);
    const targetLeaseId = String(request.leaseId || '').trim();
    const targetProjectId = normalizeProjectKey(request.projectId || '');
    const targetAccountId = String(request.accountId || '').trim();

    const released: DispatchLease[] = [];
    const remaining: DispatchLease[] = [];
    for (const lease of this.leases) {
      const matchesLease = Boolean(targetLeaseId) && lease.leaseId === targetLeaseId;
      const matchesProject = Boolean(targetProjectId) && lease.projectId === targetProjectId;
      const matchesAccount = Boolean(targetAccountId) && lease.accountId === targetAccountId;
      const shouldRelease = targetLeaseId
        ? matchesLease
        : targetProjectId && targetAccountId
          ? matchesProject && matchesAccount
          : matchesProject || matchesAccount;
      if (shouldRelease) released.push(lease);
      else remaining.push(lease);
    }

    this.leases = remaining;
    for (const lease of released) {
      const existingCp = this.checkpoints[lease.projectId];
      this.checkpoints[lease.projectId] = {
        projectId: lease.projectId,
        projectName: lease.projectName,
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
      this.persistState();
    }
    return {
      ok: true,
      releasedCount: released.length,
      leases: this.leases.map((l) => ({ ...l })),
    };
  }

  complete(request: DispatchCompleteRequest = {}): {
    ok: true;
    completedProjectId: string;
    leases: DispatchLease[];
  } {
    const now = Number.isFinite(request.now) ? Number(request.now) : Date.now();
    this.pruneExpiredLeases(now);
    const targetLeaseId = String(request.leaseId || '').trim();
    const targetProjectId = normalizeProjectKey(request.projectId || '');
    const targetAccountId = String(request.accountId || '').trim();

    let resolvedProjectId = targetProjectId;
    let resolvedProjectName = request.projectId || targetProjectId;
    const remaining: DispatchLease[] = [];
    for (const lease of this.leases) {
      const match =
        (targetLeaseId && lease.leaseId === targetLeaseId) ||
        (targetProjectId && lease.projectId === targetProjectId && (!targetAccountId || lease.accountId === targetAccountId));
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
        summary: String(request.summary || '').trim() || '本阶段推进已完成。',
        conversationUrl: String(request.conversationUrl || '').trim() || undefined,
        updatedAt: now,
        updatedByAccountId: targetAccountId || undefined,
        releaseReason: request.status === 'checkpoint' ? 'checkpoint' : 'completed',
      };
      this.persistState();
    }

    return {
      ok: true,
      completedProjectId: resolvedProjectId,
      leases: this.leases.map((l) => ({ ...l })),
    };
  }
}
