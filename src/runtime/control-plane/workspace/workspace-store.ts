import { existsSync, readdirSync, realpathSync, statSync } from 'fs';
import { basename, join, resolve } from 'path';
import type {
  ProjectIdentity,
  ProjectPlacement,
  WorkspaceIdentity,
  WorkspacePlacement,
} from '../../../../packages/kernel/identity/api/index';
import {
  projectIdentity,
  projectPlacement,
  workspaceIdentity,
  workspacePlacement,
} from '../../../../packages/kernel/identity/api/index';
import {
  listControlPlaneRecords,
  listControlPlaneRecordsWithinTransaction,
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  writeControlPlaneRecord,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
  type SqliteDatabase,
} from '../persistence/sqlite-store';

export const WORKSPACE_SEMANTIC_NAMESPACE = 'workspace_semantic';
export const WORKSPACE_PLACEMENT_NAMESPACE = 'workspace_placement';
export const PROJECT_SEMANTIC_NAMESPACE = 'project_semantic';
export const PROJECT_PLACEMENT_NAMESPACE = 'project_placement';
const PROJECT_REVISION_NAMESPACE = 'project_revision';
const CONTROLLER_SCOPE = 'controller';

export interface ProjectRevisionRecord extends ProjectIdentity {
  revision: number;
  recordedAt: string;
  action:
    | 'project_semantic_create'
    | 'project_semantic_onboard'
    | 'project_semantic_write'
    | 'project_root_requirement_bound';
}

function writeProjectRevisionWithinTransaction(
  database: SqliteDatabase,
  input: { value: ProjectIdentity; revision: number; recordedAt: string; action: ProjectRevisionRecord['action'] },
): void {
  const value: ProjectRevisionRecord = {
    ...input.value,
    revision: input.revision,
    recordedAt: input.recordedAt,
    action: input.action,
  };
  writeControlPlaneRecordWithinTransaction(database, {
    namespace: PROJECT_REVISION_NAMESPACE,
    scope: value.projectId,
    key: String(value.revision),
    schemaVersion: 1,
    value,
    action: 'project_semantic_revision_record',
    expectedRevision: null,
  });
}

/** Bind the one Project root while the caller's Requirement write is in the same SQLite transaction. */
export function bindProjectRootRequirementWithinTransaction(
  database: SqliteDatabase,
  projectIdInput: string,
  requirementIdInput: string,
  recordedAt: string,
): ProjectIdentity {
  const projectId = String(projectIdInput ?? '').trim();
  const requirementId = String(requirementIdInput ?? '').trim();
  if (!projectId || !requirementId || requirementId.length > 160)
    throw new Error('PROJECT_ROOT_REQUIREMENT_ID_INVALID');
  const projects = listControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    limit: 1_000,
  });
  if (projects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
  const matches = projects.filter(({ value }) => value.projectId === projectId);
  if (matches.length !== 1)
    throw new Error(matches.length ? `PROJECT_IDENTITY_AMBIGUOUS:${projectId}` : `PROJECT_NOT_FOUND:${projectId}`);
  const current = matches[0]!;
  if ((current.value.status ?? 'active') === 'archived') throw new Error(`PROJECT_ARCHIVED:${projectId}`);
  if (current.value.rootRequirementId && current.value.rootRequirementId !== requirementId) {
    throw new Error(`PROJECT_ROOT_REQUIREMENT_ALREADY_BOUND:${projectId}:${current.value.rootRequirementId}`);
  }
  if (current.value.rootRequirementId === requirementId) return current.value;
  const updated = projectIdentity({ ...current.value, rootRequirementId: requirementId });
  const written = writeControlPlaneRecordWithinTransaction(database, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    scope: updated.workspaceId,
    key: updated.projectId,
    schemaVersion: 1,
    value: updated,
    action: 'project_root_requirement_bound',
    expectedRevision: current.revision,
  });
  writeProjectRevisionWithinTransaction(database, {
    value: written.value,
    revision: written.revision,
    recordedAt,
    action: 'project_root_requirement_bound',
  });
  return written.value;
}

export const DEFAULT_PERSONAL_WORKSPACE_ID = 'workspace-personal';
export const DEFAULT_PERSONAL_WORKSPACE_TITLE = 'Personal workspace';

export function resolveDefaultWorkspaceId(env: NodeJS.ProcessEnv = process.env): string {
  return env.FORGE_DEFAULT_WORKSPACE_ID?.trim() || DEFAULT_PERSONAL_WORKSPACE_ID;
}

export function resolveDefaultWorkspaceTitle(env: NodeJS.ProcessEnv = process.env): string {
  return env.FORGE_DEFAULT_WORKSPACE_TITLE?.trim() || DEFAULT_PERSONAL_WORKSPACE_TITLE;
}

export interface EnsureProjectWorkspaceBindingInput {
  controllerHome: string;
  preferredProjectId?: string;
  fallbackProjectId?: string;
  sourceFingerprint?: string;
  displayName: string;
  forgeInstanceId: string;
  repositoryId: string;
  defaultWorkspaceId?: string;
  defaultWorkspaceTitle?: string;
}

export interface EnsureProjectWorkspaceBindingResult {
  workspace: WorkspaceIdentity;
  project: ProjectIdentity;
  placement: ProjectPlacement;
  createdWorkspace: boolean;
  createdProject: boolean;
  createdPlacement: boolean;
}

export function writeWorkspaceIdentity(input: {
  controllerHome: string;
  value: Omit<WorkspaceIdentity, 'schemaVersion'> | WorkspaceIdentity;
  expectedRevision?: number | null;
}): ControlPlaneRecord<WorkspaceIdentity> {
  const value = workspaceIdentity(input.value);
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: WORKSPACE_SEMANTIC_NAMESPACE,
    scope: CONTROLLER_SCOPE,
    key: value.workspaceId,
    schemaVersion: 1,
    value,
    action: 'workspace_semantic_write',
    expectedRevision: input.expectedRevision,
  });
}

export function readWorkspaceIdentity(
  controllerHome: string,
  workspaceId: string,
): ControlPlaneRecord<WorkspaceIdentity> | undefined {
  return readControlPlaneRecord(controllerHome, WORKSPACE_SEMANTIC_NAMESPACE, CONTROLLER_SCOPE, workspaceId.trim());
}

export function listWorkspaceIdentities(controllerHome: string): ControlPlaneRecord<WorkspaceIdentity>[] {
  return listControlPlaneRecords<WorkspaceIdentity>(controllerHome, {
    namespace: WORKSPACE_SEMANTIC_NAMESPACE,
    scope: CONTROLLER_SCOPE,
    limit: 1_000,
  });
}

export function writeProjectIdentity(input: {
  controllerHome: string;
  value: Omit<ProjectIdentity, 'schemaVersion'> | ProjectIdentity;
  expectedRevision?: number | null;
}): ControlPlaneRecord<ProjectIdentity> {
  let value = projectIdentity(input.value);
  const workspace = readWorkspaceIdentity(input.controllerHome, value.workspaceId);
  if (!workspace) throw new Error(`PROJECT_WORKSPACE_NOT_FOUND: ${value.workspaceId}`);
  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const current = readControlPlaneRecordWithinTransaction<ProjectIdentity>(
      database,
      PROJECT_SEMANTIC_NAMESPACE,
      value.workspaceId,
      value.projectId,
    );
    if (current?.value.rootRequirementId) {
      if (value.rootRequirementId && value.rootRequirementId !== current.value.rootRequirementId) {
        throw new Error('PROJECT_ROOT_REQUIREMENT_BINDING_REQUIRES_REQUIREMENT_TRANSACTION');
      }
      value = projectIdentity({ ...value, rootRequirementId: current.value.rootRequirementId });
    } else if (value.rootRequirementId) {
      throw new Error('PROJECT_ROOT_REQUIREMENT_BINDING_REQUIRES_REQUIREMENT_TRANSACTION');
    }
    const record = writeControlPlaneRecordWithinTransaction(database, {
      namespace: PROJECT_SEMANTIC_NAMESPACE,
      scope: value.workspaceId,
      key: value.projectId,
      schemaVersion: 1,
      value,
      action: 'project_semantic_write',
      expectedRevision: input.expectedRevision,
    });
    writeProjectRevisionWithinTransaction(database, {
      value: record.value,
      revision: record.revision,
      recordedAt: record.updatedAt,
      action: record.revision === 1 ? 'project_semantic_create' : 'project_semantic_write',
    });
    return record;
  });
}

export function readProjectIdentity(
  controllerHome: string,
  workspaceId: string,
  projectId: string,
): ControlPlaneRecord<ProjectIdentity> | undefined {
  return readControlPlaneRecord(controllerHome, PROJECT_SEMANTIC_NAMESPACE, workspaceId.trim(), projectId.trim());
}

export function listProjectIdentities(
  controllerHome: string,
  workspaceId: string,
): ControlPlaneRecord<ProjectIdentity>[] {
  return listControlPlaneRecords<ProjectIdentity>(controllerHome, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    scope: workspaceId.trim(),
    limit: 1_000,
  });
}

export function listAllProjectIdentities(controllerHome: string): ControlPlaneRecord<ProjectIdentity>[] {
  return listControlPlaneRecords<ProjectIdentity>(controllerHome, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    limit: 1_000,
  });
}

export function listProjectPlacements(
  controllerHome: string,
  forgeInstanceId: string,
): ControlPlaneRecord<ProjectPlacement>[] {
  return listControlPlaneRecords<ProjectPlacement>(controllerHome, {
    namespace: PROJECT_PLACEMENT_NAMESPACE,
    scope: forgeInstanceId.trim(),
    limit: 1_000,
  });
}

export function listProjectRevisionRecords(
  controllerHome: string,
  projectId: string,
  currentRevision: number,
  limit = 200,
): ProjectRevisionRecord[] {
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 1_000));
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1)
    throw new Error('PROJECT_HISTORY_REVISION_INVALID');
  return withControlPlaneReadDatabase(controllerHome, (database) => {
    const history: ProjectRevisionRecord[] = [];
    for (let revision = currentRevision; revision >= 1 && history.length < boundedLimit; revision--) {
      const record = readControlPlaneRecordWithinTransaction<ProjectRevisionRecord>(
        database,
        PROJECT_REVISION_NAMESPACE,
        projectId.trim(),
        String(revision),
      );
      if (record) history.push(record.value);
    }
    return history;
  });
}

/** Create a Project in the existing semantic owner; only the default personal Workspace is auto-created. */
export function createProjectIdentity(input: {
  controllerHome: string;
  value: Omit<ProjectIdentity, 'schemaVersion'> | ProjectIdentity;
}): ControlPlaneRecord<ProjectIdentity> {
  const value = projectIdentity(input.value);
  if (value.rootRequirementId) throw new Error('PROJECT_ROOT_REQUIREMENT_BINDING_REQUIRES_REQUIREMENT_TRANSACTION');
  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const projects = listControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
      namespace: PROJECT_SEMANTIC_NAMESPACE,
      limit: 1_000,
    });
    if (projects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
    if (projects.some(({ value: current }) => current.projectId === value.projectId)) {
      throw new Error(`PROJECT_ALREADY_EXISTS: ${value.projectId}`);
    }
    if (
      value.sourceFingerprint &&
      projects.some(({ value: current }) => current.sourceFingerprint === value.sourceFingerprint)
    ) {
      throw new Error('PROJECT_SOURCE_IDENTITY_ALREADY_EXISTS');
    }

    let workspace = readControlPlaneRecordWithinTransaction<WorkspaceIdentity>(
      database,
      WORKSPACE_SEMANTIC_NAMESPACE,
      CONTROLLER_SCOPE,
      value.workspaceId,
    );
    if (!workspace) {
      const defaultWorkspaceId = resolveDefaultWorkspaceId();
      if (value.workspaceId !== defaultWorkspaceId)
        throw new Error(`PROJECT_WORKSPACE_NOT_FOUND: ${value.workspaceId}`);
      const workspaceValue = workspaceIdentity({
        workspaceId: value.workspaceId,
        title: resolveDefaultWorkspaceTitle(),
      });
      workspace = writeControlPlaneRecordWithinTransaction(database, {
        namespace: WORKSPACE_SEMANTIC_NAMESPACE,
        scope: CONTROLLER_SCOPE,
        key: workspaceValue.workspaceId,
        schemaVersion: 1,
        value: workspaceValue,
        action: 'workspace_semantic_onboard',
        expectedRevision: null,
      });
    }

    const record = writeControlPlaneRecordWithinTransaction(database, {
      namespace: PROJECT_SEMANTIC_NAMESPACE,
      scope: value.workspaceId,
      key: value.projectId,
      schemaVersion: 1,
      value,
      action: 'project_semantic_create',
      expectedRevision: null,
    });
    writeProjectRevisionWithinTransaction(database, {
      value: record.value,
      revision: record.revision,
      recordedAt: record.updatedAt,
      action: 'project_semantic_create',
    });
    return record;
  });
}

export function writeProjectPlacement(input: {
  controllerHome: string;
  value: Omit<ProjectPlacement, 'schemaVersion'> | ProjectPlacement;
  expectedRevision?: number | null;
}): ControlPlaneRecord<ProjectPlacement> {
  const value = projectPlacement(input.value);
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: PROJECT_PLACEMENT_NAMESPACE,
    scope: value.forgeInstanceId,
    key: value.projectId,
    schemaVersion: 1,
    value,
    action: 'project_placement_write',
    expectedRevision: input.expectedRevision,
  });
}

export function readProjectPlacement(
  controllerHome: string,
  forgeInstanceId: string,
  projectId: string,
): ControlPlaneRecord<ProjectPlacement> | undefined {
  return readControlPlaneRecord(controllerHome, PROJECT_PLACEMENT_NAMESPACE, forgeInstanceId.trim(), projectId.trim());
}

export function ensureProjectWorkspaceBinding(
  input: EnsureProjectWorkspaceBindingInput,
): EnsureProjectWorkspaceBindingResult {
  const preferredProjectId = input.preferredProjectId?.trim();
  const fallbackProjectId = input.fallbackProjectId?.trim();
  const candidateProjectId = preferredProjectId || fallbackProjectId;
  if (!candidateProjectId) throw new Error('PROJECT_PORTABLE_IDENTITY_REQUIRED');
  const sourceFingerprint = input.sourceFingerprint?.trim().toLowerCase();
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error('PROJECT_DISPLAY_NAME_INVALID');
  const defaultWorkspaceId = input.defaultWorkspaceId?.trim() || resolveDefaultWorkspaceId();
  const defaultWorkspaceTitle = input.defaultWorkspaceTitle?.trim() || resolveDefaultWorkspaceTitle();

  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const projects = listControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
      namespace: PROJECT_SEMANTIC_NAMESPACE,
      limit: 1000,
    });
    if (projects.length >= 1000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');

    const exactMatches = projects.filter(({ value }) => value.projectId === candidateProjectId);
    if (exactMatches.length > 1) throw new Error(`PROJECT_IDENTITY_AMBIGUOUS: ${candidateProjectId}`);
    const sourceMatches = sourceFingerprint
      ? projects.filter(({ value }) => value.sourceFingerprint === sourceFingerprint)
      : [];
    if (sourceMatches.length > 1) throw new Error('PROJECT_SOURCE_IDENTITY_AMBIGUOUS');

    const exact = exactMatches[0]?.value;
    const sameSource = sourceMatches[0]?.value;
    if (exact && sameSource && exact.projectId !== sameSource.projectId) {
      throw new Error(
        `PROJECT_IDENTITY_SOURCE_ALIAS_CONFLICT: project=${exact.projectId} source_project=${sameSource.projectId}`,
      );
    }
    if (preferredProjectId && sameSource && sameSource.projectId !== preferredProjectId) {
      throw new Error(
        `PROJECT_IDENTITY_SOURCE_ALIAS_CONFLICT: declared=${preferredProjectId} existing=${sameSource.projectId}`,
      );
    }

    const existingProject = exact ?? sameSource;
    if (
      existingProject?.sourceFingerprint &&
      sourceFingerprint &&
      existingProject.sourceFingerprint !== sourceFingerprint
    ) {
      throw new Error(`PROJECT_IDENTITY_SOURCE_MISMATCH: ${existingProject.projectId}`);
    }
    if (preferredProjectId && existingProject && existingProject.projectId !== preferredProjectId) {
      throw new Error(
        `PROJECT_IDENTITY_DECLARATION_MISMATCH: declared=${preferredProjectId} existing=${existingProject.projectId}`,
      );
    }

    const projectId = existingProject?.projectId ?? candidateProjectId;
    const workspaceId = existingProject?.workspaceId ?? defaultWorkspaceId;
    let workspace = readControlPlaneRecordWithinTransaction<WorkspaceIdentity>(
      database,
      WORKSPACE_SEMANTIC_NAMESPACE,
      CONTROLLER_SCOPE,
      workspaceId,
    );
    let createdWorkspace = false;
    if (!workspace) {
      if (existingProject) throw new Error(`PROJECT_WORKSPACE_IDENTITY_UNRESOLVED: ${workspaceId}`);
      const value = workspaceIdentity({ workspaceId, title: defaultWorkspaceTitle });
      workspace = writeControlPlaneRecordWithinTransaction(database, {
        namespace: WORKSPACE_SEMANTIC_NAMESPACE,
        scope: CONTROLLER_SCOPE,
        key: value.workspaceId,
        schemaVersion: 1,
        value,
        action: 'workspace_semantic_onboard',
        expectedRevision: null,
      });
      createdWorkspace = true;
    }

    let projectRecord = existingProject
      ? projects.find(
          (entry) =>
            entry.value.workspaceId === existingProject.workspaceId &&
            entry.value.projectId === existingProject.projectId,
        )
      : undefined;
    let createdProject = false;
    if (!projectRecord) {
      const value = projectIdentity({
        projectId,
        workspaceId,
        displayName,
        ...(sourceFingerprint ? { sourceFingerprint } : {}),
      });
      projectRecord = writeControlPlaneRecordWithinTransaction(database, {
        namespace: PROJECT_SEMANTIC_NAMESPACE,
        scope: workspaceId,
        key: value.projectId,
        schemaVersion: 1,
        value,
        action: 'project_semantic_onboard',
        expectedRevision: null,
      });
      writeProjectRevisionWithinTransaction(database, {
        value: projectRecord.value,
        revision: projectRecord.revision,
        recordedAt: projectRecord.updatedAt,
        action: 'project_semantic_onboard',
      });
      createdProject = true;
    }

    const placements = listControlPlaneRecordsWithinTransaction<ProjectPlacement>(database, {
      namespace: PROJECT_PLACEMENT_NAMESPACE,
      scope: input.forgeInstanceId,
      limit: 1000,
    });
    if (placements.length >= 1000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
    const repositoryPlacements = placements.filter(({ value }) => value.repositoryId === input.repositoryId);
    if (repositoryPlacements.length > 1) throw new Error('PROJECT_REPOSITORY_PLACEMENT_AMBIGUOUS');
    const repositoryPlacement = repositoryPlacements[0]?.value;
    if (repositoryPlacement && repositoryPlacement.projectId !== projectId) {
      throw new Error(
        `PROJECT_REPOSITORY_ALREADY_BOUND: repository=${input.repositoryId} existing=${repositoryPlacement.projectId} requested=${projectId}`,
      );
    }

    let placementRecord = readControlPlaneRecordWithinTransaction<ProjectPlacement>(
      database,
      PROJECT_PLACEMENT_NAMESPACE,
      input.forgeInstanceId,
      projectId,
    );
    if (placementRecord && placementRecord.value.repositoryId !== input.repositoryId) {
      throw new Error(
        `PROJECT_PLACEMENT_REPOSITORY_CONFLICT: project=${projectId} existing=${placementRecord.value.repositoryId} requested=${input.repositoryId}`,
      );
    }
    let createdPlacement = false;
    if (!placementRecord) {
      const value = projectPlacement({
        projectId,
        forgeInstanceId: input.forgeInstanceId,
        repositoryId: input.repositoryId,
      });
      placementRecord = writeControlPlaneRecordWithinTransaction(database, {
        namespace: PROJECT_PLACEMENT_NAMESPACE,
        scope: input.forgeInstanceId,
        key: projectId,
        schemaVersion: 1,
        value,
        action: 'project_placement_onboard',
        expectedRevision: null,
      });
      createdPlacement = true;
    }

    return {
      workspace: workspace.value,
      project: projectRecord.value,
      placement: placementRecord.value,
      createdWorkspace,
      createdProject,
      createdPlacement,
    };
  });
}

/** Resolve semantic project through current placement; never derive identity from a path. */
export function resolveProjectForRepositoryPlacement(input: {
  controllerHome: string;
  forgeInstanceId: string;
  repositoryId: string;
  checkoutId?: string;
  projectId?: string;
}): ProjectIdentity | undefined {
  const placements = listControlPlaneRecords<ProjectPlacement>(input.controllerHome, {
    namespace: PROJECT_PLACEMENT_NAMESPACE,
    scope: input.forgeInstanceId,
    limit: 1000,
  });
  if (placements.length >= 1000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
  const matches = placements.filter(
    ({ value }) =>
      value.repositoryId === input.repositoryId &&
      (!value.checkoutId || value.checkoutId === input.checkoutId) &&
      (!input.projectId || value.projectId === input.projectId),
  );
  if (matches.length > 1) throw new Error('PROJECT_PLACEMENT_AMBIGUOUS');
  const placement = matches[0]?.value;
  if (!placement) return undefined;
  const projects = listControlPlaneRecords<ProjectIdentity>(input.controllerHome, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    limit: 1000,
  });
  if (projects.length >= 1000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
  const identities = projects.filter(({ value }) => value.projectId === placement.projectId);
  if (identities.length !== 1) throw new Error('PROJECT_PLACEMENT_IDENTITY_UNRESOLVED');
  return identities[0]!.value;
}

export function writeWorkspacePlacement(input: {
  controllerHome: string;
  value: Omit<WorkspacePlacement, 'schemaVersion'> | WorkspacePlacement;
  expectedRevision?: number | null;
}): ControlPlaneRecord<WorkspacePlacement> {
  const value = workspacePlacement(input.value);
  const workspace = readWorkspaceIdentity(input.controllerHome, value.workspaceId);
  if (!workspace) throw new Error(`WORKSPACE_NOT_FOUND: ${value.workspaceId}`);
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: WORKSPACE_PLACEMENT_NAMESPACE,
    scope: value.forgeInstanceId,
    key: value.workspaceId,
    schemaVersion: 1,
    value,
    action: 'workspace_placement_write',
    expectedRevision: input.expectedRevision,
  });
}

export function readWorkspacePlacement(
  controllerHome: string,
  forgeInstanceId: string,
  workspaceId: string,
): ControlPlaneRecord<WorkspacePlacement> | undefined {
  return readControlPlaneRecord(
    controllerHome,
    WORKSPACE_PLACEMENT_NAMESPACE,
    forgeInstanceId.trim(),
    workspaceId.trim(),
  );
}

export function listWorkspacePlacements(
  controllerHome: string,
  forgeInstanceId: string,
): ControlPlaneRecord<WorkspacePlacement>[] {
  return listControlPlaneRecords<WorkspacePlacement>(controllerHome, {
    namespace: WORKSPACE_PLACEMENT_NAMESPACE,
    scope: forgeInstanceId.trim(),
    limit: 1_000,
  });
}

const DEFAULT_WORKSPACE_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'DerivedData',
  '.build',
  '.swiftpm',
  '.idea',
  '.vscode',
  '.Trash',
  'dist',
  'build',
]);

const PROJECT_SIGNAL_FILES = [
  '.git',
  'package.json',
  'Package.swift',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  '.obsidian',
  'AGENTS.md',
  'README.md',
];

export interface DiscoveredWorkspaceProjectCandidate {
  path: string;
  name: string;
  hasGit: boolean;
  signals: string[];
}

export function discoverWorkspaceDirectoryCandidates(input: {
  rootPath: string;
  scanDepth?: number;
  ignorePatterns?: string[];
  includePlainDirectories?: boolean;
}): DiscoveredWorkspaceProjectCandidate[] {
  const resolvedRoot = resolve(input.rootPath);
  if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) return [];
  const canonicalRoot = realpathSync(resolvedRoot);
  const maxDepth = Math.min(Math.max(1, input.scanDepth ?? 1), 3);
  const ignored = new Set([...DEFAULT_WORKSPACE_IGNORED_DIRS, ...(input.ignorePatterns ?? [])]);
  const results: DiscoveredWorkspaceProjectCandidate[] = [];

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
      const childPath = join(dir, entry.name);
      const signals = PROJECT_SIGNAL_FILES.filter((marker) => existsSync(join(childPath, marker)));
      const hasGit = signals.includes('.git');
      if (signals.length > 0 || input.includePlainDirectories) {
        results.push({
          path: childPath,
          name: basename(childPath),
          hasGit,
          signals,
        });
        if (hasGit) continue;
      }
      if (depth < maxDepth) {
        walk(childPath, depth + 1);
      }
    }
  }

  walk(canonicalRoot, 1);
  return results;
}
