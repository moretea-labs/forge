import { readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import { resolveProjectForRepositoryPlacement } from '../../../src/runtime/control-plane/workspace/workspace-store';
import { publishProjectBroadcast } from '../../../src/runtime/control-plane/project-broadcast';

export interface AutoBroadcastStatus {
  status: 'published' | 'duplicate' | 'skipped' | 'failed';
  projectId?: string;
  broadcastId?: string;
  reason?: string;
}

export function tryAutoBroadcastBotOutcome(
  controllerHome: string,
  input: {
    repoId?: string;
    botId: string;
    runId: string;
    idempotencyKey: string;
    type: 'fact' | 'delivery';
    severity: 'info' | 'important';
    title: string;
    summary: string;
    observedAt?: string;
    requirementId?: string;
  },
): AutoBroadcastStatus {
  const repoId = input.repoId?.trim();
  if (!repoId) return { status: 'skipped', reason: 'NO_REPO_ID' };
  const summary = input.summary.trim();
  if (!summary) return { status: 'skipped', reason: 'EMPTY_SUMMARY' };
  try {
    const instance = readForgeInstanceIdentity(controllerHome);
    if (!instance) return { status: 'skipped', reason: 'NO_FORGE_INSTANCE' };
    const projectId = resolveProjectForRepositoryPlacement({
      controllerHome,
      forgeInstanceId: instance.instanceId,
      repositoryId: repoId,
    })?.projectId;
    if (!projectId) return { status: 'skipped', reason: 'NO_CANONICAL_PROJECT' };
    const published = publishProjectBroadcast(controllerHome, {
      projectId,
      idempotencyKey: input.idempotencyKey,
      type: input.type,
      epistemicKind: 'fact',
      severity: input.severity,
      title: input.title,
      summary,
      ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      author: { kind: 'agent', id: input.botId },
      provenance: {
        source: 'bot.control',
        runId: input.runId,
        ...(input.requirementId ? { requirementId: input.requirementId } : {}),
      },
      audience: { kind: 'all_project_agents' },
    });
    return {
      status: published.kind === 'duplicate' ? 'duplicate' : 'published',
      projectId,
      broadcastId: published.record.value.broadcastId,
    };
  } catch (err) {
    return {
      status: 'failed',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
