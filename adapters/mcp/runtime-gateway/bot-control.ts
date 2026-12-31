import { RELEASE_MANAGER, releaseScope } from '../../../src/runtime/bots/release';
import { projectStagePolicy, recordJourneyCoverageAudit } from '../../../src/runtime/bots/stage';
import { BOT_CONDUCTOR_ACTIONS, executeBotConductorAction } from './bot-conductor-actions';
import { executeBotRepoPolicyAction } from './bot-policy-actions';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { evaluateBotWriteGuard, resolveEffectiveDelegationEnvelope } from '../../../src/runtime/bots';
import { classifyRepositoryCommand } from '../../../src/core/repository-command/classification';
import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  acknowledgeBotSessionSteeringNotes,
  checkpointBotSessionTurn,
  completeBotSessionRun,
  deleteBotProfile,
  deleteBotSessionRun,
  evaluateBotSessionDirective,
  evolveBotProfile,
  gcBotSpecialists,
  getBotProfile,
  getBotRepoPolicy,
  handoffBotSession,
  inspectProjectBots,
  buildBotWorkflowReplayActions,
  listBotProfiles,
  listBotSessionRuns,
  listBotWorkflowMemories,
  openBotSession,
  readBotSessionRun,
  recordBotSessionSteeringNote,
  recordBotMutationReceipt,
  resolveBoundWorkflowSummary,
  resolveGrowthWorkMode,
  rollbackBotProfile,
  setBotGovernance,
  shiftBotSessionPhase,
  spawnSpecialist,
  upsertBotProfile,
  writeBotSessionRun,
  type BotCadencePolicy,
  type BotEnforcementMode,
  type BotEvolutionPolicy,
  type BotLifecycle,
  type BotProjectStage,
  type BotShiftReason,
  type BotTier,
  type GrowthWorkMode,
} from '../../../src/runtime/bots';
import {
  readKeywordRankHistory,
  recordKeywordRankSnapshots,
  reverseEngineerCompetitorKeywords,
  upsertTrackedKeywords,
} from '../../../src/runtime/control-plane/persistence/growth-metrics-store';
import { result } from './result-adapter';
import { tryAutoBroadcastBotOutcome, type AutoBroadcastStatus } from './bot-broadcast';
import {
  syncBotClosedRequirementsToAuthority,
  syncBotDiscoveredIssuesToAuthority,
  type BotDiscoveredIssuesSyncReceipt,
  type BotRequirementClosureReceipt,
} from './bot-requirement-closure';

const MAX_BOUND_MCP_SESSIONS = 512;
const mcpSessionBotRuns = new Map<string, Map<string, string>>();

export function resetMcpSessionBotRunBindings(): void {
  mcpSessionBotRuns.clear();
}

export function bindMcpSessionBotRun(sessionId: string | undefined, runId: string, repoId?: string): void {
  const sid = sessionId?.trim();
  const rid = runId.trim();
  if (!sid || !rid) return;
  let bindings = mcpSessionBotRuns.get(sid);
  if (bindings) {
    mcpSessionBotRuns.delete(sid);
    mcpSessionBotRuns.set(sid, bindings);
  } else {
    if (mcpSessionBotRuns.size >= MAX_BOUND_MCP_SESSIONS) {
      const oldest = mcpSessionBotRuns.keys().next().value;
      if (oldest !== undefined) mcpSessionBotRuns.delete(oldest);
    }
    bindings = new Map<string, string>();
    mcpSessionBotRuns.set(sid, bindings);
  }
  const key = repoId?.trim() || '*';
  bindings.set(key, rid);
}

export function unbindMcpSessionBotRun(sessionId: string | undefined, runId: string): void {
  const sid = sessionId?.trim();
  const rid = runId.trim();
  if (!sid || !rid) return;
  const bindings = mcpSessionBotRuns.get(sid);
  if (!bindings) return;
  for (const [key, value] of bindings.entries()) {
    if (value === rid) bindings.delete(key);
  }
  if (bindings.size === 0) mcpSessionBotRuns.delete(sid);
}

export function resolveMcpSessionBotRunId(sessionId: string | undefined, repoId?: string): string | undefined {
  const sid = sessionId?.trim();
  if (!sid) return undefined;
  const bindings = mcpSessionBotRuns.get(sid);
  if (!bindings || bindings.size === 0) return undefined;
  const cleanRepo = repoId?.trim();
  if (cleanRepo && bindings.has(cleanRepo)) return bindings.get(cleanRepo);
  if (bindings.has('*')) return bindings.get('*');
  return undefined;
}

export function resolveRepoBotGovernanceContext(
  controllerHome: string,
  repoId: string,
  sessionId?: string,
):
  | {
      enforcementMode: BotEnforcementMode;
      defaultBotId?: string;
      boundRunId: string | null;
      suggestedBotIds: string[];
      guidance: string;
    }
  | undefined {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) return undefined;
  const policy = getBotRepoPolicy(controllerHome, cleanRepoId);
  if (!policy || (policy.enforcementMode === 'off' && !policy.releaseRequirementId && !policy.stage)) return undefined;
  const scope = releaseScope(controllerHome, cleanRepoId);
  const stagePolicy = projectStagePolicy(controllerHome, cleanRepoId);
  const defaultBotId = scope?.mode === 'release' ? RELEASE_MANAGER : policy.defaultBotId;
  let boundRunId: string | null = resolveMcpSessionBotRunId(sessionId, cleanRepoId) ?? null;
  if (boundRunId) {
    const activeBoundRunId = boundRunId;
    try {
      const run = readBotSessionRun(controllerHome, activeBoundRunId);
      if (!run || run.status !== 'active') {
        unbindMcpSessionBotRun(sessionId, activeBoundRunId);
        boundRunId = null;
      }
    } catch {
      unbindMcpSessionBotRun(sessionId, activeBoundRunId);
      boundRunId = null;
    }
  }
  const boundBots = listBotProfiles(controllerHome, { includeArchived: false })
    .filter((bot) => bot.defaultRepoId === cleanRepoId || Boolean(bot.boundWorkspaceIds?.includes(cleanRepoId)))
    .map((bot) => bot.botId);
  const suggestedBotIds = Array.from(new Set([...(defaultBotId ? [defaultBotId] : []), ...boundBots]));
  return {
    enforcementMode: policy.enforcementMode,
    ...(defaultBotId ? { defaultBotId } : {}),
    boundRunId,
    suggestedBotIds,
    ...(stagePolicy ? { stage: stagePolicy.stage } : {}),
    guidance: scope
      ? scope.guidance + (scope.mode === 'release' ? ' 使用 release-manager 负责验收。' : '')
      : stagePolicy
        ? stagePolicy.guidance
        : policy.enforcementMode === 'strict'
          ? `Repository ${cleanRepoId} enforces specialist workflow governance (strict). Call bot.control(action="session_open", bot_id=..., repo_id="${cleanRepoId}") before mutating files or running write commands; this MCP session will auto-bind.`
          : `Repository ${cleanRepoId} recommends specialist workflow governance (advisory). Call bot.control(action="session_open", bot_id=..., repo_id="${cleanRepoId}") to bind this MCP session.`,
  };
}

const SHIFT_REASONS = new Set<BotShiftReason>([
  'turn_budget_exhausted',
  'time_budget_exhausted',
  'cadence_interval_elapsed',
  'anti_spin_triggered',
  'schedule_tick',
  'manual',
]);

function optionalDate(raw: unknown): Date {
  if (typeof raw !== 'string' || !raw.trim()) return new Date();
  const parsed = new Date(raw.trim());
  if (!Number.isFinite(parsed.getTime())) throw new Error('BOT_CONTROL_TIMESTAMP_INVALID');
  return parsed;
}

function requiredString(input: Record<string, unknown>, key: string): string {
  const value = typeof input[key] === 'string' ? input[key].trim() : '';
  if (!value) throw new Error(`BOT_CONTROL_${key.toUpperCase()}_REQUIRED`);
  return value;
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === 'string' && input[key].trim() ? input[key].trim() : undefined;
}

function optionalNumber(input: Record<string, unknown>, key: string): number | undefined {
  return typeof input[key] === 'number' && Number.isFinite(input[key]) ? input[key] : undefined;
}

function optionalStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
  if (!Array.isArray(input[key])) return undefined;
  return input[key].filter((item): item is string => typeof item === 'string');
}

function optionalStringMap(input: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const raw = input[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function optionalEvolutionPolicy(input: Record<string, unknown>, key: string): BotEvolutionPolicy | undefined {
  const raw = input[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const autoRollbackAfterFailures =
    optionalNumber(obj, 'autoRollbackAfterFailures') ?? optionalNumber(obj, 'auto_rollback_after_failures');
  const maxSnapshots = optionalNumber(obj, 'maxSnapshots') ?? optionalNumber(obj, 'max_snapshots');
  const archiveAfterDays = optionalNumber(obj, 'archiveAfterDays') ?? optionalNumber(obj, 'archive_after_days');
  const out: BotEvolutionPolicy = {
    ...(autoRollbackAfterFailures !== undefined ? { autoRollbackAfterFailures } : {}),
    ...(maxSnapshots !== undefined ? { maxSnapshots } : {}),
    ...(archiveAfterDays !== undefined ? { archiveAfterDays } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function executeBotControlAction(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
  sessionId?: string,
): CallToolResult {
  if (action === 'list') {
    const rawTier = optionalString(input, 'tier');
    const tier = rawTier === 'assistant' || rawTier === 'specialist' ? (rawTier as BotTier) : undefined;
    const includeArchived = typeof input.include_archived === 'boolean' ? input.include_archived : undefined;
    const bots = listBotProfiles(controllerHome, {
      tier,
      parentBotId: optionalString(input, 'parent_bot_id'),
      includeArchived,
    }).map((bot) => ({
      ...bot,
      boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    }));
    return result({ bots });
  }

  if (action === 'get') {
    const botId = requiredString(input, 'bot_id');
    const bot = getBotProfile(controllerHome, botId);
    if (!bot) return result({ bot: null, boundWorkflow: null, activeRuns: [] });
    return result({
      bot,
      boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
      activeRuns: listBotSessionRuns(controllerHome, { botId: bot.botId, limit: 10 }),
    });
  }

  if (action === 'upsert') {
    const botId = requiredString(input, 'bot_id');
    const name = requiredString(input, 'name');
    const cadencePolicy =
      input.cadence_policy && typeof input.cadence_policy === 'object'
        ? (input.cadence_policy as BotCadencePolicy)
        : undefined;
    const metadata =
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? (input.metadata as Record<string, unknown>)
        : undefined;
    const bot = upsertBotProfile(
      controllerHome,
      {
        botId,
        name,
        tier: optionalString(input, 'tier') as BotTier | undefined,
        parentBotId: optionalString(input, 'parent_bot_id'),
        lifecycle: optionalString(input, 'lifecycle') as BotLifecycle | undefined,
        ttlHours: optionalNumber(input, 'ttl_hours'),
        locked: typeof input.locked === 'boolean' ? input.locked : undefined,
        evolutionPolicy: optionalEvolutionPolicy(input, 'evolution_policy'),
        expectedRevision: optionalNumber(input, 'expected_revision'),
        roleSummary: optionalString(input, 'role_summary'),
        systemInstructions: optionalString(input, 'system_instructions'),
        defaultRepoId: optionalString(input, 'default_repo_id'),
        boundWorkspaceIds: optionalStringArray(input, 'bound_workspace_ids'),
        playbooks: optionalStringArray(input, 'playbooks'),
        workflowId: optionalString(input, 'workflow_id'),
        cadencePolicy,
        metadata,
      },
      optionalDate(input.now),
    );
    return result({
      bot,
      boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    });
  }

  if (action === 'set_governance') {
    const botId = requiredString(input, 'bot_id');
    const bot = setBotGovernance(controllerHome, {
      botId,
      expectedRevision: optionalNumber(input, 'expected_revision'),
      name: typeof input.name === 'string' ? input.name : undefined,
      roleSummary: typeof input.role_summary === 'string' ? input.role_summary : undefined,
      systemInstructions: typeof input.system_instructions === 'string' ? input.system_instructions : undefined,
      lifecycle: optionalString(input, 'lifecycle') as BotLifecycle | undefined,
      ttlHours: optionalNumber(input, 'ttl_hours'),
      locked: typeof input.locked === 'boolean' ? input.locked : undefined,
      evolutionPolicy: optionalEvolutionPolicy(input, 'evolution_policy'),
      now: optionalDate(input.now),
    });
    return result({
      bot,
      boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    });
  }

  if (action === 'delete') {
    const botId = requiredString(input, 'bot_id');
    const deleted = deleteBotProfile(controllerHome, botId, optionalDate(input.now));
    return result({ botId, deleted });
  }

  if (action === 'spawn_specialist') {
    const parentBotId = requiredString(input, 'parent_bot_id');
    const specialistId = requiredString(input, 'specialist_id');
    const requirementId = requiredString(input, 'requirement_id');
    const cadencePolicy =
      input.cadence_policy && typeof input.cadence_policy === 'object'
        ? (input.cadence_policy as BotCadencePolicy)
        : undefined;
    return result(
      spawnSpecialist(controllerHome, {
        parentBotId,
        parentRunId: optionalString(input, 'parent_run_id'),
        specialistId,
        name: optionalString(input, 'name'),
        roleSummary: optionalString(input, 'role_summary'),
        systemInstructions: optionalString(input, 'system_instructions'),
        lifecycle: optionalString(input, 'lifecycle') as BotLifecycle | undefined,
        ttlHours: optionalNumber(input, 'ttl_hours'),
        cadencePolicy,
        repoId: optionalString(input, 'repo_id'),
        requirementId,
        allowedPaths: optionalStringArray(input, 'allowed_paths'),
        runId: optionalString(input, 'run_id'),
        artifacts: optionalStringMap(input, 'artifacts'),
        note: optionalString(input, 'note'),
        forceTakeover: input.force_takeover === true,
        staleAfterMinutes: optionalNumber(input, 'stale_after_minutes'),
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'evolve_profile') {
    const botId = requiredString(input, 'bot_id');
    const summary = requiredString(input, 'summary');
    const cadencePatch =
      input.cadence_patch && typeof input.cadence_patch === 'object'
        ? (input.cadence_patch as Partial<BotCadencePolicy>)
        : undefined;
    return result(
      evolveBotProfile(controllerHome, {
        botId,
        summary,
        expectedRevision: optionalNumber(input, 'expected_revision'),
        systemInstructions: optionalString(input, 'system_instructions'),
        cadencePatch,
        promoteLifecycle: optionalString(input, 'promote_lifecycle') as BotLifecycle | undefined,
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'rollback_profile') {
    const botId = requiredString(input, 'bot_id');
    return result(
      rollbackBotProfile(controllerHome, {
        botId,
        targetRevision: optionalNumber(input, 'target_revision'),
        expectedRevision: optionalNumber(input, 'expected_revision'),
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'gc_specialists') {
    return result(
      gcBotSpecialists(controllerHome, {
        parentBotId: optionalString(input, 'parent_bot_id'),
        archiveAfterDays: optionalNumber(input, 'archive_after_days'),
        dryRun: input.dry_run === true,
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'session_open') {
    const botId = requiredString(input, 'bot_id');
    const opened = openBotSession(controllerHome, {
      botId,
      runId: optionalString(input, 'run_id'),
      parentRunId: optionalString(input, 'parent_run_id'),
      repoId: optionalString(input, 'repo_id'),
      requirementId: optionalString(input, 'requirement_id'),
      allowedPaths: optionalStringArray(input, 'allowed_paths'),
      newRun: input.new_run === true,
      forceTakeover: input.force_takeover === true,
      staleAfterMinutes: optionalNumber(input, 'stale_after_minutes'),
      now: optionalDate(input.now),
    });
    bindMcpSessionBotRun(sessionId, opened.run.runId, opened.run.repoId);
    return result(opened);
  }

  if (action === 'session_directive') {
    const runId = requiredString(input, 'run_id');
    return result(evaluateBotSessionDirective(controllerHome, runId, optionalDate(input.now)));
  }

  if (action === 'session_checkpoint') {
    const runId = requiredString(input, 'run_id');
    const summary = requiredString(input, 'summary');
    const artifacts = optionalStringMap(input, 'artifacts');
    const closedRequirementIds = optionalStringArray(input, 'closed_requirement_ids');
    const acknowledgedSteeringNoteIds = optionalStringArray(input, 'acknowledged_steering_note_ids');
    const selectedRequirementId = optionalString(input, 'selected_requirement_id');
    const preCheckpointRun = (() => {
      try {
        return readBotSessionRun(controllerHome, runId);
      } catch {
        return null;
      }
    })();
    const allowedPathsInput = optionalStringArray(input, 'allowed_paths');
    const preCheckpointActiveReqId =
      selectedRequirementId?.trim() || preCheckpointRun?.activeRequirementId?.trim() || null;
    const preCheckpointAllowedPaths =
      allowedPathsInput && allowedPathsInput.length > 0 ? allowedPathsInput : (preCheckpointRun?.allowedPaths ?? []);
    const preCheckpointPhaseKey = preCheckpointRun?.activePhaseId ?? 'unphased';
    const preCheckpointPhaseArtifacts = preCheckpointRun?.phaseArtifacts?.[preCheckpointPhaseKey];
    const checkpointed = checkpointBotSessionTurn(controllerHome, {
      runId,
      summary,
      focusTag: optionalString(input, 'focus_tag'),
      selectedRequirementId,
      touchedTargets: optionalStringArray(input, 'touched_targets'),
      allowedPaths: allowedPathsInput,
      closedRequirementIds,
      evidenceRefs: optionalStringArray(input, 'evidence_refs'),
      artifacts,
      forceShift: input.force_shift === true,
      nextPhaseId: optionalString(input, 'next_phase_id'),
      now: optionalDate(input.now),
    });
    const latestTurn = checkpointed.run.turns[checkpointed.run.turns.length - 1];
    const auditedJourney =
      artifacts?.auditedJourney?.trim() ||
      artifacts?.journeyTag?.trim() ||
      (checkpointed.run.botId.toLowerCase() === 'product-discoverer' ? optionalString(input, 'focus_tag') : undefined);
    if (auditedJourney) {
      try {
        recordJourneyCoverageAudit(controllerHome, checkpointed.run.repoId, auditedJourney, optionalDate(input.now));
      } catch {
        // Non-fatal coverage timestamp update
      }
    }
    const verificationPending =
      artifacts?.verificationPending?.trim().toLowerCase() === 'true' ||
      artifacts?.awaitingVerification?.trim().toLowerCase() === 'true';
    let requirementClosureStatus: BotRequirementClosureReceipt[] | undefined;
    if (closedRequirementIds && closedRequirementIds.length > 0) {
      requirementClosureStatus = syncBotClosedRequirementsToAuthority(controllerHome, {
        repoId: checkpointed.run.repoId,
        requirementIds: closedRequirementIds,
        botId: checkpointed.run.botId,
        runId,
        summary,
        evidenceRefs: latestTurn?.evidenceRefs,
        recordedAt: latestTurn?.recordedAt,
        verificationPending,
      });
      const failedActiveClosure = Boolean(
        preCheckpointActiveReqId &&
          !checkpointed.run.activeRequirementId &&
          requirementClosureStatus.some((r) => r.requirementId === preCheckpointActiveReqId && r.status === 'failed'),
      );
      if (failedActiveClosure && preCheckpointActiveReqId) {
        checkpointed.run.activeRequirementId = preCheckpointActiveReqId;
        if (
          (!checkpointed.run.allowedPaths || checkpointed.run.allowedPaths.length === 0) &&
          preCheckpointAllowedPaths.length > 0
        ) {
          checkpointed.run.allowedPaths = [...preCheckpointAllowedPaths];
        }
        if (preCheckpointPhaseArtifacts && Object.keys(preCheckpointPhaseArtifacts).length > 0) {
          const currentPhaseArtifacts = checkpointed.run.phaseArtifacts?.[preCheckpointPhaseKey] ?? {};
          checkpointed.run.phaseArtifacts = {
            ...(checkpointed.run.phaseArtifacts ?? {}),
            [preCheckpointPhaseKey]: { ...preCheckpointPhaseArtifacts, ...currentPhaseArtifacts },
          };
        }
        if (checkpointed.directive) {
          checkpointed.directive.activeRequirementId = preCheckpointActiveReqId;
        }
        writeBotSessionRun(controllerHome, checkpointed.run);
      }
    }
    const closed = requirementClosureStatus?.filter((r) => r.status === 'closed').map((r) => r.requirementId) ?? [];
    const hasAuditFindings = Boolean(
      artifacts?.discoveredIssues?.trim() || artifacts?.auditScope?.trim() || closed.length > 0,
    );
    let broadcastStatus: AutoBroadcastStatus = { status: 'skipped', reason: 'NO_AUDIT_OR_CLOSURE_PAYLOAD' };
    if (hasAuditFindings) {
      const parts = [summary];
      if (artifacts?.discoveredIssues?.trim()) parts.push(`发现: ${artifacts.discoveredIssues.trim()}`);
      if (artifacts?.auditScope?.trim()) parts.push(`范围: ${artifacts.auditScope.trim()}`);
      if (closed.length) {
        parts.push(`关闭需求: ${closed.join(', ')}`);
      }
      broadcastStatus = tryAutoBroadcastBotOutcome(controllerHome, {
        repoId: checkpointed.run.repoId,
        botId: checkpointed.run.botId,
        runId,
        idempotencyKey: `bot-cp:${runId}:t${latestTurn?.turnNumber ?? checkpointed.run.totalTurns}`,
        type: artifacts?.discoveredIssues?.trim() ? 'fact' : 'delivery',
        severity: artifacts?.discoveredIssues?.trim() ? 'important' : 'info',
        title: `Bot 专员 ${checkpointed.run.botId} 审核/进展更新（Turn ${latestTurn?.turnNumber ?? checkpointed.run.totalTurns}）`,
        summary: parts.join(' | '),
        observedAt: latestTurn?.recordedAt,
        requirementId: selectedRequirementId ?? checkpointed.run.activeRequirementId ?? undefined,
      });
    }
    let discoveredIssuesSyncStatus: BotDiscoveredIssuesSyncReceipt | undefined;
    if (artifacts?.discoveredIssues?.trim()) {
      const targetRequirementId =
        selectedRequirementId ??
        latestTurn?.selectedRequirementId ??
        preCheckpointRun?.activeRequirementId ??
        checkpointed.run.activeRequirementId ??
        undefined;
      discoveredIssuesSyncStatus = syncBotDiscoveredIssuesToAuthority(controllerHome, {
        repoId: checkpointed.run.repoId,
        requirementId: targetRequirementId,
        botId: checkpointed.run.botId,
        runId,
        phaseId: latestTurn?.phaseId ?? preCheckpointRun?.activePhaseId ?? checkpointed.run.activePhaseId,
        journeyTag: auditedJourney,
        discoveredIssues: artifacts.discoveredIssues,
        evidenceRefs: latestTurn?.evidenceRefs,
        recordedAt: latestTurn?.recordedAt,
      });
    }
    if (acknowledgedSteeringNoteIds && acknowledgedSteeringNoteIds.length > 0) {
      try {
        acknowledgeBotSessionSteeringNotes(controllerHome, {
          runId,
          noteIds: acknowledgedSteeringNoteIds,
          now: optionalDate(input.now),
        });
      } catch {
        // Non-fatal steering acknowledgement update
      }
    }
    return result({
      ...checkpointed,
      broadcastStatus,
      ...(requirementClosureStatus ? { requirementClosureStatus } : {}),
      ...(discoveredIssuesSyncStatus ? { discoveredIssuesSyncStatus } : {}),
    });
  }

  if (action === 'session_steer') {
    const runId = requiredString(input, 'run_id');
    const text = requiredString(input, 'text');
    const rawSource = optionalString(input, 'source');
    const source: 'user' | 'operator' | 'system' =
      rawSource === 'operator' || rawSource === 'system' ? rawSource : 'user';
    return result(
      recordBotSessionSteeringNote(controllerHome, {
        runId,
        text,
        source,
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'session_shift') {
    const runId = requiredString(input, 'run_id');
    const rawReason = optionalString(input, 'reason');
    if (rawReason && !SHIFT_REASONS.has(rawReason as BotShiftReason)) {
      throw new Error(`BOT_CONTROL_SHIFT_REASON_INVALID: ${rawReason}`);
    }
    return result(
      shiftBotSessionPhase(controllerHome, {
        runId,
        reason: rawReason as BotShiftReason | undefined,
        targetPhaseId: optionalString(input, 'target_phase_id'),
        note: optionalString(input, 'note'),
        now: optionalDate(input.now),
      }),
    );
  }

  if (action === 'session_complete') {
    const runId = requiredString(input, 'run_id');
    const rawOutcome = optionalString(input, 'outcome');
    const outcome =
      rawOutcome === 'clean' || rawOutcome === 'failed' || rawOutcome === 'cancelled' ? rawOutcome : undefined;
    const completed = completeBotSessionRun(controllerHome, {
      runId,
      summary: optionalString(input, 'summary'),
      outcome,
      now: optionalDate(input.now),
    });
    unbindMcpSessionBotRun(sessionId, runId);
    const completionSummary = optionalString(input, 'summary') ?? completed.run.completionSummary ?? '';
    const broadcastStatus = completionSummary.trim()
      ? tryAutoBroadcastBotOutcome(controllerHome, {
          repoId: completed.run.repoId,
          botId: completed.run.botId,
          runId,
          idempotencyKey: `bot-complete:${runId}:${completed.run.outcome ?? 'clean'}`,
          type: 'delivery',
          severity: completed.run.outcome === 'failed' ? 'important' : 'info',
          title: `Bot 专员 ${completed.run.botId} 会话收口（${completed.run.outcome ?? 'clean'}）`,
          summary: completionSummary,
          observedAt: completed.run.completedAt,
          requirementId: completed.run.activeRequirementId ?? undefined,
        })
      : { status: 'skipped' as const, reason: 'EMPTY_SUMMARY' };
    return result({ ...completed, broadcastStatus });
  }

  if (action === 'list_runs') {
    const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.trunc(input.limit) : 20;
    const rawStatus = optionalString(input, 'status');
    if (rawStatus && rawStatus !== 'active' && rawStatus !== 'completed') {
      throw new Error(`BOT_CONTROL_RUN_STATUS_INVALID: ${rawStatus}`);
    }
    return result({
      runs: listBotSessionRuns(controllerHome, {
        botId: optionalString(input, 'bot_id'),
        parentRunId: optionalString(input, 'parent_run_id'),
        repoId: optionalString(input, 'repo_id'),
        status: rawStatus as 'active' | 'completed' | undefined,
        limit,
      }),
    });
  }

  if (action === 'list_workflow_memories') {
    const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.trunc(input.limit) : 20;
    const memories = listBotWorkflowMemories(controllerHome, {
      botId: optionalString(input, 'bot_id'),
      repoId: optionalString(input, 'repo_id'),
      workflowId: optionalString(input, 'workflow_id'),
      limit,
    });
    return result({
      memories: memories.map((memory) => {
        const { replayAction, refineAction } = buildBotWorkflowReplayActions(memory);
        return { ...memory, replayAction, refineAction };
      }),
    });
  }

  if (action === 'get_run') {
    const runId = requiredString(input, 'run_id');
    return result({ run: readBotSessionRun(controllerHome, runId) });
  }

  if (action === 'delete_run') {
    const runId = requiredString(input, 'run_id');
    const deleted = deleteBotSessionRun(controllerHome, runId);
    unbindMcpSessionBotRun(sessionId, runId);
    return result({ runId, deleted });
  }

  if (action === 'session_handoff') {
    const fromRunId = requiredString(input, 'from_run_id');
    const targetBotId = requiredString(input, 'target_bot_id');
    const handedOff = handoffBotSession(controllerHome, {
      fromRunId,
      targetBotId,
      targetRunId: optionalString(input, 'target_run_id'),
      requirementId: optionalString(input, 'requirement_id'),
      allowedPaths: optionalStringArray(input, 'allowed_paths'),
      artifacts: optionalStringMap(input, 'artifacts'),
      note: optionalString(input, 'note'),
      forceTakeover: input.force_takeover === true,
      staleAfterMinutes: optionalNumber(input, 'stale_after_minutes'),
      now: optionalDate(input.now),
    });
    bindMcpSessionBotRun(sessionId, handedOff.targetRun.runId, handedOff.targetRun.repoId);
    const reqId = handedOff.targetRun.activeRequirementId ?? undefined;
    const handoffSummaryParts = [
      `交接: ${handedOff.sourceRun.botId} (${fromRunId}) -> ${targetBotId} (${handedOff.targetRun.runId})`,
      ...(reqId ? [`需求: ${reqId}`] : []),
      ...(handedOff.handedOffKeys.length > 0 ? [`产物键: ${handedOff.handedOffKeys.join(', ')}`] : []),
      ...(optionalString(input, 'note') ? [`备注: ${optionalString(input, 'note')}`] : []),
    ];
    const broadcastStatus = tryAutoBroadcastBotOutcome(controllerHome, {
      repoId: handedOff.targetRun.repoId,
      botId: handedOff.sourceRun.botId,
      runId: fromRunId,
      idempotencyKey: `bot-handoff:${fromRunId}:${handedOff.targetRun.runId}:${reqId ?? 'none'}`,
      type: 'fact',
      severity: 'info',
      title: `Bot 专员交接：${handedOff.sourceRun.botId} -> ${targetBotId}`,
      summary: handoffSummaryParts.join(' | '),
      observedAt: handedOff.targetRun.updatedAt,
      requirementId: reqId,
    });
    return result({ ...handedOff, broadcastStatus });
  }

  if (action === 'project_bots') {
    const repoId = requiredString(input, 'repo_id');
    return result(inspectProjectBots(controllerHome, repoId, optionalDate(input.now)));
  }

  if (action === 'get_repo_policy' || action === 'set_repo_policy' || action === 'reconcile_stage') {
    const repoId = requiredString(input, 'repo_id');
    return executeBotRepoPolicyAction(controllerHome, action, input, repoId);
  }

  if (BOT_CONDUCTOR_ACTIONS.has(action)) {
    return executeBotConductorAction(controllerHome, action, input);
  }

  if (action === 'growth_mode') {
    const requestedMode = optionalString(input, 'requested_mode') as GrowthWorkMode | undefined;
    const repoId = optionalString(input, 'repo_id');
    const envelope = repoId
      ? resolveEffectiveDelegationEnvelope(getBotRepoPolicy(controllerHome, repoId), optionalDate(input.now))
      : undefined;
    const allowExternalAction = envelope
      ? input.allow_external_action === false
        ? false
        : envelope.effectiveGrowthExternalPublish
      : input.allow_external_action === true;
    return result({
      ...resolveGrowthWorkMode({
        requestedMode,
        hasDueEvaluation: input.has_due_evaluation === true,
        allowExternalAction,
      }),
      ...(envelope
        ? {
            delegationEnvelopeApplied: true,
            effectiveGrowthExternalPublish: envelope.effectiveGrowthExternalPublish,
            envelopeExpired: envelope.expired,
          }
        : {}),
    });
  }

  if (action === 'growth_keywords_upsert') {
    const scopeId = requiredString(input, 'scope_id');
    const rawKeywords = Array.isArray(input.keywords) ? input.keywords : [];
    const nowIso = optionalDate(input.now)?.toISOString() ?? new Date().toISOString();
    const count = upsertTrackedKeywords(
      controllerHome,
      scopeId,
      rawKeywords.map((item) => {
        const row = (item ?? {}) as Record<string, unknown>;
        return {
          keyword: typeof row.keyword === 'string' ? row.keyword : '',
          storefront: typeof row.storefront === 'string' ? row.storefront : '',
          locale: typeof row.locale === 'string' ? row.locale : undefined,
          cluster: typeof row.cluster === 'string' ? row.cluster : undefined,
          status: row.status === 'paused' ? 'paused' : 'active',
        };
      }),
      nowIso,
    );
    return result({ scopeId, upsertedCount: count });
  }

  if (action === 'growth_ranks_record') {
    const scopeId = requiredString(input, 'scope_id');
    const rawSnapshots = Array.isArray(input.snapshots) ? input.snapshots : [];
    const nowIso = optionalDate(input.now)?.toISOString() ?? new Date().toISOString();
    const count = recordKeywordRankSnapshots(
      controllerHome,
      scopeId,
      rawSnapshots.map((item) => {
        const row = (item ?? {}) as Record<string, unknown>;
        return {
          keyword: typeof row.keyword === 'string' ? row.keyword : '',
          storefront: typeof row.storefront === 'string' ? row.storefront : '',
          observedDate: typeof row.observed_date === 'string' ? row.observed_date : '',
          appId: typeof row.app_id === 'string' ? row.app_id : '',
          rank: typeof row.rank === 'number' ? row.rank : 0,
          isOwnApp: row.is_own_app === true,
          source: typeof row.source === 'string' ? row.source : undefined,
          titleSnippet: typeof row.title_snippet === 'string' ? row.title_snippet : undefined,
        };
      }),
      nowIso,
    );
    return result({ scopeId, recordedCount: count });
  }

  if (action === 'growth_rank_history') {
    return result({
      history: readKeywordRankHistory(controllerHome, {
        scopeId: requiredString(input, 'scope_id'),
        storefront: requiredString(input, 'storefront'),
        keyword: requiredString(input, 'keyword'),
        limitDays: optionalNumber(input, 'limit_days'),
      }),
    });
  }

  if (action === 'growth_competitor_keywords') {
    return result({
      competitors: reverseEngineerCompetitorKeywords(controllerHome, {
        scopeId: requiredString(input, 'scope_id'),
        storefront: requiredString(input, 'storefront'),
        competitorAppId: optionalString(input, 'competitor_app_id'),
        sinceDate: optionalString(input, 'since_date'),
        topRankCutoff: optionalNumber(input, 'top_rank_cutoff'),
        limitCompetitors: optionalNumber(input, 'limit_competitors'),
        limitKeywords: optionalNumber(input, 'limit_keywords'),
      }),
    });
  }

  return result(
    {
      error: {
        code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
        message: `Unsupported bot.control action: ${action || '<empty>'}`,
      },
    },
    true,
  );
}

export interface BotGuardOutcome {
  blocked?: CallToolResult;
  advisoryWarnings?: string[];
}

function resolveEffectiveBotRunId(
  ctx: MultiRepositoryMcpToolContext,
  explicitRunId: string,
  repoId?: string,
): string | undefined {
  if (explicitRunId) return explicitRunId;
  const boundRunId = resolveMcpSessionBotRunId(ctx.sessionId, repoId);
  if (!boundRunId) return undefined;
  try {
    const run = readBotSessionRun(ctx.controllerHome, boundRunId);
    if (!run || run.status !== 'active') {
      unbindMcpSessionBotRun(ctx.sessionId, boundRunId);
      return undefined;
    }
    return boundRunId;
  } catch {
    unbindMcpSessionBotRun(ctx.sessionId, boundRunId);
    return undefined;
  }
}

export function attachBotGovernanceAdvisory(execution: CallToolResult, advisoryWarnings?: string[]): CallToolResult {
  if (!advisoryWarnings || advisoryWarnings.length === 0 || execution.isError) return execution;
  const structured = execution.structuredContent;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return execution;
  const patchedStructured: Record<string, unknown> = {
    ...(structured as Record<string, unknown>),
    botGovernanceAdvisory: {
      nonBlocking: true,
      warnings: advisoryWarnings,
    },
  };
  const firstContent = execution.content[0];
  const updatedContent =
    firstContent && firstContent.type === 'text'
      ? [{ ...firstContent, text: JSON.stringify(patchedStructured) }, ...execution.content.slice(1)]
      : execution.content;
  return {
    ...execution,
    content: updatedContent,
    structuredContent: patchedStructured,
  };
}

export function guardBotDirectEditApply(
  ctx: MultiRepositoryMcpToolContext,
  args: Record<string, unknown>,
  input: Record<string, unknown>,
): BotGuardOutcome {
  const repoId = (typeof args.repo_id === 'string' && args.repo_id.trim()) || ctx.repoId?.trim() || undefined;
  const explicitBotRunId = typeof input.bot_run_id === 'string' ? input.bot_run_id.trim() : '';
  const botRunId = resolveEffectiveBotRunId(ctx, explicitBotRunId, repoId);
  const opPaths = Array.isArray(input.operations)
    ? input.operations
        .map((op) =>
          op && typeof op === 'object' && typeof (op as { path?: unknown }).path === 'string'
            ? (op as { path: string }).path
            : '',
        )
        .filter(Boolean)
    : [];
  const guard = evaluateBotWriteGuard({
    controllerHome: ctx.controllerHome,
    botRunId,
    repoId,
    targetPaths: opPaths,
    isMutating: true,
    operation: 'direct_edit',
  });
  if (guard.allowed) {
    if (botRunId && opPaths.length > 0) {
      recordBotMutationReceipt(ctx.controllerHome, {
        botRunId,
        targetPaths: opPaths,
        operation: 'direct_edit',
      });
    }
    return guard.warnings.length > 0 ? { advisoryWarnings: guard.warnings } : {};
  }
  const code = !botRunId && guard.enforcementMode === 'strict' ? 'BOT_SESSION_REQUIRED' : 'BOT_WRITE_GUARD_BLOCKED';
  return {
    blocked: result(
      {
        error: {
          code,
          message: `${code}: ${guard.reasons.join(' | ')}`,
          phaseId: guard.phaseId,
          writePolicy: guard.writePolicy,
          ...(typeof guard.hasWritePhase === 'boolean' ? { hasWritePhase: guard.hasWritePhase } : {}),
          ...(guard.phaseMap && guard.phaseMap.length > 0 ? { phaseMap: guard.phaseMap } : {}),
          ...(guard.enforcementMode ? { enforcementMode: guard.enforcementMode } : {}),
          ...(guard.suggestedBotIds && guard.suggestedBotIds.length > 0
            ? { suggestedBotIds: guard.suggestedBotIds }
            : {}),
          violatedPaths: guard.violatedPaths,
        },
      },
      true,
    ),
  };
}

function isReadonlyVerificationCommand(rawCmd: string | string[]): boolean {
  const cmd = Array.isArray(rawCmd) ? rawCmd.join(' ') : rawCmd;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (
    /[;&]|>>?|\btee\b|\bsed\s+-i\b|\brm\s+|\bgit\s+(?:add|commit|push|reset|checkout|restore|clean)\b|--update-baseline|--fix\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  return /^(?:python3?\s+scripts\/(?:check_[a-z0-9_]+|audit_[a-z0-9_]+)\.py|swift\s+scripts\/[a-z0-9_]+_regression\.swift|bun\s+test\b|swift\s+test\b)(?:\s|$)/i.test(
    trimmed,
  );
}

export function guardBotExecuteCommand(
  ctx: MultiRepositoryMcpToolContext,
  args: Record<string, unknown>,
): BotGuardOutcome {
  if (args.dry_run === true) return {};
  const repoId = (typeof args.repo_id === 'string' && args.repo_id.trim()) || ctx.repoId?.trim() || undefined;
  const explicitBotRunId = typeof args.bot_run_id === 'string' ? args.bot_run_id.trim() : '';
  const botRunId = resolveEffectiveBotRunId(ctx, explicitBotRunId, repoId);
  const mutationPaths = Array.isArray(args.mutation_paths)
    ? args.mutation_paths
        .map(String)
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  const rawCmd =
    args.command !== undefined
      ? (args.command as string | string[])
      : typeof args.shell_command === 'string'
        ? args.shell_command
        : '';
  const cmdClass = rawCmd ? classifyRepositoryCommand(rawCmd) : { risk: 'local_write' as const };
  const isMutating =
    (cmdClass.risk !== 'readonly' && !isReadonlyVerificationCommand(rawCmd)) || mutationPaths.length > 0;
  const guard = evaluateBotWriteGuard({
    controllerHome: ctx.controllerHome,
    botRunId,
    repoId,
    targetPaths: mutationPaths,
    isMutating,
    operation: 'execute_command',
  });
  if (guard.allowed) {
    if (botRunId && isMutating && mutationPaths.length > 0) {
      recordBotMutationReceipt(ctx.controllerHome, {
        botRunId,
        targetPaths: mutationPaths,
        operation: 'execute_command',
      });
    }
    return guard.warnings.length > 0 ? { advisoryWarnings: guard.warnings } : {};
  }
  const code = !botRunId && guard.enforcementMode === 'strict' ? 'BOT_SESSION_REQUIRED' : 'BOT_WRITE_GUARD_BLOCKED';
  return {
    blocked: result(
      {
        error: {
          code,
          message: `${code}: ${guard.reasons.join(' | ')}`,
          phaseId: guard.phaseId,
          writePolicy: guard.writePolicy,
          ...(typeof guard.hasWritePhase === 'boolean' ? { hasWritePhase: guard.hasWritePhase } : {}),
          ...(guard.phaseMap && guard.phaseMap.length > 0 ? { phaseMap: guard.phaseMap } : {}),
          ...(guard.enforcementMode ? { enforcementMode: guard.enforcementMode } : {}),
          ...(guard.suggestedBotIds && guard.suggestedBotIds.length > 0
            ? { suggestedBotIds: guard.suggestedBotIds }
            : {}),
          violatedPaths: guard.violatedPaths,
        },
      },
      true,
    ),
  };
}
