import { existsSync, realpathSync, statSync } from 'fs';
import { basename, dirname, resolve, sep } from 'path';
import {
  listWorkspacePlacements,
  readWorkspaceIdentity,
  writeWorkspaceIdentity,
  writeWorkspacePlacement,
} from '../control-plane/workspace/workspace-store';
import { loadRepositoryRegistry, registerRepository } from '../repositories/registry';
import {
  authorizeWorkspaceTargetGrant,
  listActiveWorkspaceTargetGrants,
  type WorkspaceTargetAccess,
} from './target-grant';
import type { WorkspaceKind } from '../../../packages/kernel/identity/api/index';

export type WorkspaceGovernanceTier =
  | 'L0_metadata'
  | 'L1_content_write'
  | 'L2_structural'
  | 'L3_destructive_or_sensitive';

export type WorkspaceOperationKind =
  | 'discover_projects'
  | 'update_tags'
  | 'update_aliases'
  | 'update_display_name'
  | 'reindex_pks'
  | 'read_metadata'
  | 'read_file'
  | 'write_file'
  | 'create_note'
  | 'update_note'
  | 'create_directory'
  | 'move_within_workspace'
  | 'rename_disk_directory'
  | 'register_project'
  | 'delete_directory'
  | 'delete_project_files'
  | 'move_across_workspaces'
  | 'access_restricted_path';

export type WorkspaceOnboardingChoice = 'allow_once' | 'always_allow_project' | 'register_parent_workspace' | 'deny';

export interface WorkspaceGovernanceDecision {
  status: 'allowed' | 'needs_confirmation' | 'needs_onboarding' | 'denied';
  tier: WorkspaceGovernanceTier;
  operation: WorkspaceOperationKind;
  canonicalPath: string;
  workspaceId?: string;
  projectId?: string;
  reason: string;
  suggestedChoices?: WorkspaceOnboardingChoice[];
  suggestedWorkspaceRoot?: string;
  projectCandidatePath?: string;
}

const L0_OPERATIONS = new Set<WorkspaceOperationKind>([
  'discover_projects',
  'update_tags',
  'update_aliases',
  'update_display_name',
  'reindex_pks',
  'read_metadata',
]);

const L1_OPERATIONS = new Set<WorkspaceOperationKind>(['read_file', 'write_file', 'create_note', 'update_note']);

const L2_OPERATIONS = new Set<WorkspaceOperationKind>([
  'create_directory',
  'move_within_workspace',
  'rename_disk_directory',
  'register_project',
]);

export function classifyWorkspaceOperation(operation: WorkspaceOperationKind): WorkspaceGovernanceTier {
  if (L0_OPERATIONS.has(operation)) return 'L0_metadata';
  if (L1_OPERATIONS.has(operation)) return 'L1_content_write';
  if (L2_OPERATIONS.has(operation)) return 'L2_structural';
  return 'L3_destructive_or_sensitive';
}

function userHomePath(): string | undefined {
  const home = process.env.HOME || process.env.USERPROFILE;
  return home ? resolve(home) : undefined;
}

export function isSensitiveSystemPath(targetPath: string): string | undefined {
  const normalized = resolve(targetPath);
  const exactDenied = new Set([
    '/',
    '/Applications',
    '/Library',
    '/System',
    '/Users',
    '/etc',
    '/home',
    '/private/etc',
    '/private/var',
    '/var',
  ]);
  if (
    exactDenied.has(normalized) ||
    normalized.startsWith('/System/') ||
    normalized.startsWith('/Library/') ||
    normalized.startsWith('/private/etc/')
  ) {
    return 'path is system-owned or too broad';
  }
  const home = userHomePath();
  if (home && normalized === home) return 'path is the entire user home directory';
  const lower = normalized.toLowerCase();
  const sensitiveSegments = [
    '/.ssh',
    '/.gnupg',
    '/.aws',
    '/.kube',
    '/.config/gcloud',
    '/library/keychains',
    '/library/application support/com.apple',
  ];
  for (const seg of sensitiveSegments) {
    if (lower === seg || lower.includes(`${seg}/`) || lower.endsWith(seg)) {
      return `path touches sensitive system directory (${seg})`;
    }
  }
  return undefined;
}

function isPathInside(targetPath: string, rootPath: string): boolean {
  const normTarget = canonicalizeExistingOrNearest(targetPath);
  const normRoot = canonicalizeExistingOrNearest(rootPath);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${sep}`);
}

function canonicalizeExistingOrNearest(targetPath: string): string {
  const resolved = resolve(targetPath);
  if (existsSync(resolved)) return realpathSync(resolved);
  let cursor = dirname(resolved);
  const tail: string[] = [basename(resolved)];
  while (cursor && cursor !== dirname(cursor)) {
    if (existsSync(cursor)) {
      return resolve(realpathSync(cursor), ...tail.reverse());
    }
    tail.push(basename(cursor));
    cursor = dirname(cursor);
  }
  return resolved;
}

export function resolveOrProposeWorkspaceAccess(input: {
  controllerHome: string;
  forgeInstanceId: string;
  ownerScope: string;
  targetPath: string;
  operation: WorkspaceOperationKind;
  restrictedSubpaths?: string[];
}): WorkspaceGovernanceDecision {
  const canonicalPath = canonicalizeExistingOrNearest(input.targetPath);
  const tier = classifyWorkspaceOperation(input.operation);

  const sensitiveReason = isSensitiveSystemPath(canonicalPath);
  if (sensitiveReason) {
    return {
      status: 'denied',
      tier,
      operation: input.operation,
      canonicalPath,
      reason: `SENSITIVE_PATH_FORBIDDEN: ${sensitiveReason}`,
    };
  }

  for (const restricted of input.restrictedSubpaths ?? []) {
    if (isPathInside(canonicalPath, restricted)) {
      return {
        status: 'needs_confirmation',
        tier: 'L3_destructive_or_sensitive',
        operation: 'access_restricted_path',
        canonicalPath,
        reason: 'Target path is inside a restricted sensitivity boundary.',
      };
    }
  }

  const registry = loadRepositoryRegistry(input.controllerHome);
  const matchedProject = registry.repositories.find(
    (repo) => repo.enabled && !repo.removedAt && isPathInside(canonicalPath, repo.canonicalRoot),
  );

  const placements = listWorkspacePlacements(input.controllerHome, input.forgeInstanceId);
  const matchedWorkspace = placements.find((p) => isPathInside(canonicalPath, p.value.rootPath));

  const activeGrants = listActiveWorkspaceTargetGrants(input.controllerHome, new Date(), input.ownerScope);
  const matchedGrant = activeGrants.find((g) => isPathInside(canonicalPath, g.rootPath));

  const workspaceId = matchedProject?.workspaceId ?? matchedWorkspace?.value.workspaceId ?? matchedGrant?.workspaceId;
  const workspaceMeta = workspaceId ? readWorkspaceIdentity(input.controllerHome, workspaceId)?.value : undefined;
  const effectiveAccess: WorkspaceTargetAccess =
    matchedGrant?.access ?? workspaceMeta?.defaultAccess ?? (matchedProject ? 'read_write' : 'read_only');

  const isManaged = Boolean(matchedProject || matchedWorkspace || matchedGrant);
  if (!isManaged) {
    const projectCandidate =
      existsSync(canonicalPath) && statSync(canonicalPath).isDirectory() ? canonicalPath : dirname(canonicalPath);
    const parentCandidate = dirname(projectCandidate);
    const canSuggestParent = !isSensitiveSystemPath(parentCandidate) && parentCandidate !== projectCandidate;
    return {
      status: 'needs_onboarding',
      tier,
      operation: input.operation,
      canonicalPath,
      reason: 'Target path is not yet managed by any Forge Workspace or Project.',
      suggestedChoices: canSuggestParent
        ? ['allow_once', 'always_allow_project', 'register_parent_workspace', 'deny']
        : ['allow_once', 'always_allow_project', 'deny'],
      projectCandidatePath: projectCandidate,
      ...(canSuggestParent ? { suggestedWorkspaceRoot: parentCandidate } : {}),
    };
  }

  if (tier === 'L3_destructive_or_sensitive') {
    return {
      status: 'needs_confirmation',
      tier,
      operation: input.operation,
      canonicalPath,
      workspaceId,
      projectId: matchedProject?.repoId,
      reason: 'Destructive or sensitive operation always requires explicit confirmation.',
    };
  }

  if (tier === 'L0_metadata') {
    return {
      status: 'allowed',
      tier,
      operation: input.operation,
      canonicalPath,
      workspaceId,
      projectId: matchedProject?.repoId,
      reason: 'L0 metadata maintenance is silently allowed inside managed boundaries.',
    };
  }

  if (tier === 'L1_content_write') {
    if (input.operation === 'read_file' || effectiveAccess === 'read_write') {
      return {
        status: 'allowed',
        tier,
        operation: input.operation,
        canonicalPath,
        workspaceId,
        projectId: matchedProject?.repoId,
        reason: 'L1 content operation allowed by Workspace/Project access policy.',
      };
    }
    return {
      status: 'needs_confirmation',
      tier,
      operation: input.operation,
      canonicalPath,
      workspaceId,
      projectId: matchedProject?.repoId,
      reason: 'Workspace/Project is currently read-only; write requires confirmation.',
    };
  }

  // L2_structural
  return {
    status: 'needs_confirmation',
    tier,
    operation: input.operation,
    canonicalPath,
    workspaceId,
    projectId: matchedProject?.repoId,
    reason: 'L2 structural directory change requires confirmation.',
  };
}

export function applyWorkspaceOnboardingDecision(input: {
  controllerHome: string;
  forgeInstanceId: string;
  ownerScope: string;
  choice: WorkspaceOnboardingChoice;
  projectCandidatePath: string;
  suggestedWorkspaceRoot?: string;
  workspaceKind?: WorkspaceKind;
  workspaceTitle?: string;
  displayName?: string;
}): {
  accepted: boolean;
  workspaceId?: string;
  projectId?: string;
  grantTargetKey?: string;
} {
  if (input.choice === 'deny') {
    return { accepted: false };
  }

  const candidate = canonicalizeExistingOrNearest(input.projectCandidatePath);
  if (isSensitiveSystemPath(candidate)) {
    throw new Error('SENSITIVE_PATH_FORBIDDEN');
  }

  if (input.choice === 'allow_once') {
    const grant = authorizeWorkspaceTargetGrant(input.controllerHome, {
      targetKey: `once_${basename(candidate)}_${Date.now()}`,
      rootPath: candidate,
      expiresInMinutes: 60,
      reason: 'One-time interactive allow for unregistered directory',
      access: 'read_write',
      scope: 'directory',
      ownerScope: input.ownerScope,
      controllerInstanceId: input.forgeInstanceId,
    });
    return { accepted: true, grantTargetKey: grant.targetKey };
  }

  if (input.choice === 'register_parent_workspace' && input.suggestedWorkspaceRoot) {
    const wsRoot = canonicalizeExistingOrNearest(input.suggestedWorkspaceRoot);
    if (isSensitiveSystemPath(wsRoot)) {
      throw new Error('SENSITIVE_PATH_FORBIDDEN');
    }
    const workspaceId = `ws_${basename(wsRoot)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')}`;
    writeWorkspaceIdentity({
      controllerHome: input.controllerHome,
      value: {
        workspaceId,
        title: input.workspaceTitle?.trim() || basename(wsRoot),
        kind: input.workspaceKind ?? 'code_workspace',
        pksPolicy: 'auto_index',
        defaultAccess: 'read_write',
      },
    });
    writeWorkspacePlacement({
      controllerHome: input.controllerHome,
      value: {
        workspaceId,
        forgeInstanceId: input.forgeInstanceId,
        rootPath: wsRoot,
        autoDiscoverProjects: true,
        scanDepth: 1,
      },
    });
    const project = registerRepository({
      path: candidate,
      controllerHome: input.controllerHome,
      allowNonGit: true,
      workspaceId,
      displayName: input.displayName?.trim() || basename(candidate),
    });
    return { accepted: true, workspaceId, projectId: project.repoId };
  }

  // always_allow_project
  const project = registerRepository({
    path: candidate,
    controllerHome: input.controllerHome,
    allowNonGit: true,
    displayName: input.displayName?.trim() || basename(candidate),
  });
  const grant = authorizeWorkspaceTargetGrant(input.controllerHome, {
    targetKey: `project_${project.repoId}`,
    rootPath: project.canonicalRoot,
    expiresInMinutes: 60 * 24 * 365,
    reason: 'Always allow silent project registration',
    access: 'read_write',
    scope: project.repositoryType === 'directory' ? 'directory' : 'project',
    ownerScope: input.ownerScope,
    controllerInstanceId: input.forgeInstanceId,
  });
  return { accepted: true, projectId: project.repoId, grantTargetKey: grant.targetKey };
}
