export type AutopilotScopeKind = 'project' | 'requirement' | 'plan';

export type AutopilotScopeTarget =
  | {
      kind: 'project';
      projectId: string;
      repoId: string;
      checkoutId: string;
      projectRevision: number;
    }
  | {
      kind: 'requirement';
      repoId: string;
      checkoutId: string;
      requirementId: string;
      requirementRevision: number;
      requirementSpecRevision?: number;
      projectId?: string;
    }
  | {
      kind: 'plan';
      repoId: string;
      checkoutId: string;
      planId: string;
      requirementId: string;
      requirementRevision: number;
      requirementSpecRevision?: number;
      planRevision: number;
      projectId?: string;
    };

export function scopeStorageKey(scope: AutopilotScopeTarget): string {
  if (scope.kind === 'project') return `project:${scope.projectId}`;
  if (scope.kind === 'requirement') return `requirement:${scope.requirementId}`;
  return `plan:${scope.planId}`;
}

export function scopeTargetRevision(scope: AutopilotScopeTarget): number {
  if (scope.kind === 'project') return scope.projectRevision;
  if (scope.kind === 'requirement') return scope.requirementRevision;
  return scope.planRevision;
}

export function scopeAuthorizationRevision(scope: AutopilotScopeTarget): number {
  if (scope.kind === 'requirement') return scope.requirementSpecRevision ?? scope.requirementRevision;
  return scopeTargetRevision(scope);
}

export function ownerScopeForTarget(scope: AutopilotScopeTarget): string {
  return `forge-autopilot:${scope.repoId}:${scopeStorageKey(scope)}`;
}

export function scopesOverlap(left: AutopilotScopeTarget, right: AutopilotScopeTarget): boolean {
  if (left.repoId !== right.repoId) return false;
  if (left.kind === 'project' || right.kind === 'project') {
    const leftProj = left.projectId;
    const rightProj = right.projectId;
    if (leftProj && rightProj) return leftProj === rightProj;
    return true;
  }
  if (left.kind === 'requirement' && right.kind === 'requirement') {
    return left.requirementId === right.requirementId;
  }
  if (left.kind === 'plan' && right.kind === 'plan') {
    return left.planId === right.planId;
  }
  const reqId = left.kind === 'requirement' ? left.requirementId : left.requirementId;
  const otherReqId = right.kind === 'requirement' ? right.requirementId : right.requirementId;
  return reqId === otherReqId;
}
