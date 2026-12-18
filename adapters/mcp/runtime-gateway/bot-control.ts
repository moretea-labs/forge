import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { evaluateBotWriteGuard } from '../../../src/runtime/bots';
import { classifyRepositoryCommand } from '../../../src/core/repository-command/classification';
import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  checkpointBotSessionTurn,
  completeBotSessionRun,
  deleteBotProfile,
  deleteBotSessionRun,
  evaluateBotSessionDirective,
  evolveBotProfile,
  gcBotSpecialists,
  getBotProfile,
  handoffBotSession,
  inspectProjectBots,
  listBotProfiles,
  listBotSessionRuns,
  openBotSession,
  readBotSessionRun,
  recordBotMutationReceipt,
  resolveBoundWorkflowSummary,
  rollbackBotProfile,
  setBotGovernance,
  shiftBotSessionPhase,
  spawnSpecialist,
  upsertBotProfile,
  type BotCadencePolicy,
  type BotEvolutionPolicy,
  type BotLifecycle,
  type BotShiftReason,
  type BotTier,
} from '../../../src/runtime/bots';
import { result } from './result-adapter';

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
    return result(
      openBotSession(controllerHome, {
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
      }),
    );
  }

  if (action === 'session_directive') {
    const runId = requiredString(input, 'run_id');
    return result(evaluateBotSessionDirective(controllerHome, runId, optionalDate(input.now)));
  }

  if (action === 'session_checkpoint') {
    const runId = requiredString(input, 'run_id');
    const summary = requiredString(input, 'summary');
    return result(
      checkpointBotSessionTurn(controllerHome, {
        runId,
        summary,
        focusTag: optionalString(input, 'focus_tag'),
        selectedRequirementId: optionalString(input, 'selected_requirement_id'),
        touchedTargets: optionalStringArray(input, 'touched_targets'),
        allowedPaths: optionalStringArray(input, 'allowed_paths'),
        closedRequirementIds: optionalStringArray(input, 'closed_requirement_ids'),
        evidenceRefs: optionalStringArray(input, 'evidence_refs'),
        artifacts: optionalStringMap(input, 'artifacts'),
        forceShift: input.force_shift === true,
        nextPhaseId: optionalString(input, 'next_phase_id'),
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
      rawOutcome === 'clean' || rawOutcome === 'failed' || rawOutcome === 'cancelled'
        ? rawOutcome
        : undefined;
    return result(
      completeBotSessionRun(controllerHome, {
        runId,
        summary: optionalString(input, 'summary'),
        outcome,
        now: optionalDate(input.now),
      }),
    );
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

  if (action === 'get_run') {
    const runId = requiredString(input, 'run_id');
    return result({ run: readBotSessionRun(controllerHome, runId) });
  }

  if (action === 'delete_run') {
    const runId = requiredString(input, 'run_id');
    const deleted = deleteBotSessionRun(controllerHome, runId);
    return result({ runId, deleted });
  }

  if (action === 'session_handoff') {
    const fromRunId = requiredString(input, 'from_run_id');
    const targetBotId = requiredString(input, 'target_bot_id');
    return result(
      handoffBotSession(controllerHome, {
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
      }),
    );
  }

  if (action === 'project_bots') {
    const repoId = requiredString(input, 'repo_id');
    return result(inspectProjectBots(controllerHome, repoId, optionalDate(input.now)));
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

export function guardBotDirectEditApply(
  ctx: MultiRepositoryMcpToolContext,
  args: Record<string, unknown>,
  input: Record<string, unknown>,
): CallToolResult | undefined {
  const botRunId = typeof input.bot_run_id === 'string' ? input.bot_run_id.trim() : '';
  if (!botRunId) return undefined;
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
    repoId: typeof args.repo_id === 'string' ? args.repo_id.trim() || undefined : undefined,
    targetPaths: opPaths,
    isMutating: true,
    operation: 'direct_edit',
  });
  if (guard.allowed) {
    if (opPaths.length > 0) {
      recordBotMutationReceipt(ctx.controllerHome, {
        botRunId,
        targetPaths: opPaths,
        operation: 'direct_edit',
      });
    }
    return undefined;
  }
  return result(
    {
      error: {
        code: 'BOT_WRITE_GUARD_BLOCKED',
        message: `BOT_WRITE_GUARD_BLOCKED: ${guard.reasons.join(' | ')}`,
        phaseId: guard.phaseId,
        writePolicy: guard.writePolicy,
        violatedPaths: guard.violatedPaths,
      },
    },
    true,
  );
}

export function guardBotExecuteCommand(
  ctx: MultiRepositoryMcpToolContext,
  args: Record<string, unknown>,
): CallToolResult | undefined {
  if (args.dry_run === true) return undefined;
  const botRunId = typeof args.bot_run_id === 'string' ? args.bot_run_id.trim() : '';
  if (!botRunId) return undefined;
  const mutationPaths = Array.isArray(args.mutation_paths)
    ? args.mutation_paths.map(String).map((p) => p.trim()).filter(Boolean)
    : [];
  const rawCmd =
    args.command !== undefined
      ? (args.command as string | string[])
      : typeof args.shell_command === 'string'
        ? args.shell_command
        : '';
  const cmdClass = rawCmd ? classifyRepositoryCommand(rawCmd) : { risk: 'local_write' as const };
  const isMutating = cmdClass.risk !== 'readonly' || mutationPaths.length > 0;
  const guard = evaluateBotWriteGuard({
    controllerHome: ctx.controllerHome,
    botRunId,
    repoId: typeof args.repo_id === 'string' ? args.repo_id.trim() || undefined : undefined,
    targetPaths: mutationPaths,
    isMutating,
    operation: 'execute_command',
  });
  if (guard.allowed) {
    if (isMutating && mutationPaths.length > 0) {
      recordBotMutationReceipt(ctx.controllerHome, {
        botRunId,
        targetPaths: mutationPaths,
        operation: 'execute_command',
      });
    }
    return undefined;
  }
  return result(
    {
      error: {
        code: 'BOT_WRITE_GUARD_BLOCKED',
        message: `BOT_WRITE_GUARD_BLOCKED: ${guard.reasons.join(' | ')}`,
        phaseId: guard.phaseId,
        writePolicy: guard.writePolicy,
        violatedPaths: guard.violatedPaths,
      },
    },
    true,
  );
}
