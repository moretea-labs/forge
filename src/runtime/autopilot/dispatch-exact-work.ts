import { getPlanContract, isCurrentPlanContract, planSemanticView } from '../control-plane/facade/plan-contract-store';
import {
  currentRequirementSemanticRevision,
  currentRequirementSpecRevision,
  readRequirement,
} from '../control-plane/persistence/requirement-store';

export interface DispatchRevisionRef {
  id: string;
  revision: number;
}

export interface ExactDispatchWork {
  projectId: string;
  requirement: DispatchRevisionRef;
  plan?: DispatchRevisionRef;
  action: string;
  deliverable: string;
}

/** Constructed by the trusted server adapter. Never decode this from DispatchSyncRequest. */
export interface AuthorizedExactDispatchWork {
  executorId: string;
  accountId: string;
  work: ExactDispatchWork;
}

export interface ExactDispatchWorkAuthority {
  requirement(id: string):
    | (DispatchRevisionRef & {
        projectId?: string;
        repoId?: string;
        specRevision?: number;
        ready: boolean;
      })
    | undefined;
  plan(id: string):
    | (DispatchRevisionRef & {
        requirementId?: string;
        requirementRevision?: number;
        requirementBasisSpecRevision?: number;
        current: boolean;
      })
    | undefined;
}

export function canonicalExactDispatchWorkAuthority(controllerHome: string): ExactDispatchWorkAuthority {
  return {
    requirement(id) {
      const current = readRequirement({ controllerHome }, id)?.value;
      if (!current) return undefined;
      return {
        id: current.requirementId,
        revision: currentRequirementSemanticRevision(current),
        specRevision: currentRequirementSpecRevision(current),
        projectId: current.projectId,
        repoId: current.repoId,
        ready:
          !current.needsAttention &&
          !current.reconcileRequired &&
          (current.state === 'planned' || current.state === 'active'),
      };
    },
    plan(id) {
      const plan = getPlanContract({ controllerHome }, id);
      if (!plan) return undefined;
      const view = planSemanticView(plan);
      return {
        id: view.planId,
        revision: view.revision,
        requirementId: view.requirementId,
        requirementRevision: view.requirementBasisRevision,
        requirementBasisSpecRevision: view.requirementBasisSpecRevision,
        current: isCurrentPlanContract(plan) && (plan.status === 'approved' || plan.status === 'executing'),
      };
    },
  };
}

function validRef(ref: DispatchRevisionRef | undefined): ref is DispatchRevisionRef {
  return Boolean(
    ref && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0,
  );
}

/** Only projects a validated semantic snapshot. No task selection, store, renewal, or permissions. */
export function sealExactDispatchWork(
  work: ExactDispatchWork | undefined,
  project: { id: string; repositoryId?: string },
  authority: ExactDispatchWorkAuthority | undefined,
): { work: ExactDispatchWork; prompt: string } | undefined {
  if (
    !work ||
    !authority ||
    work.projectId !== project.id ||
    !validRef(work.requirement) ||
    (work.plan !== undefined && !validRef(work.plan))
  )
    return undefined;
  const action = typeof work.action === 'string' ? work.action.trim() : '';
  const deliverable = typeof work.deliverable === 'string' ? work.deliverable.trim() : '';
  if (!action || !deliverable || action.length > 260 || deliverable.length > 180) return undefined;

  const prompt = [
    `Requirement: ${work.requirement.id}@${work.requirement.revision}`,
    ...(work.plan ? [`Plan: ${work.plan.id}@${work.plan.revision}`] : []),
    `Action: ${action}`,
    `Deliverable: ${deliverable}`,
  ].join('\n');
  // Spark's transport cannot accept a longer prompt without truncation.
  if (prompt.length > 580) return undefined;

  try {
    const current = authority.requirement(work.requirement.id);
    if (
      !current?.ready ||
      current.id !== work.requirement.id ||
      current.revision !== work.requirement.revision ||
      (current.projectId
        ? current.projectId !== project.id
        : !(current.repoId && current.repoId === project.repositoryId))
    )
      return undefined;
    if (work.plan) {
      const plan = authority.plan(work.plan.id);
      if (
        !plan?.current ||
        plan.id !== work.plan.id ||
        plan.revision !== work.plan.revision ||
        plan.requirementId !== current.id ||
        plan.requirementRevision !== current.revision ||
        (plan.requirementBasisSpecRevision !== undefined &&
          current.specRevision !== undefined &&
          plan.requirementBasisSpecRevision !== current.specRevision)
      )
        return undefined;
    }
  } catch {
    // Missing/unavailable canonical authority is not evidence of current work.
    return undefined;
  }
  const revision = (ref: DispatchRevisionRef) => ({ id: ref.id, revision: ref.revision });
  return {
    work: {
      projectId: work.projectId,
      requirement: revision(work.requirement),
      ...(work.plan ? { plan: revision(work.plan) } : {}),
      action,
      deliverable,
    },
    prompt,
  };
}
