import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import type { RepositoryRecord } from '../../core/repository/types';
import { controllerSystemRoot, repositoryControllerRoot } from '../../effects/controller-home';
import type { ResolvedExecutionIdentity } from '../control-plane/execution/execution-identity';
import { FORGE_INSTANCE_PROCESS_SCOPE_KEY } from '../execution/process-runtime/process-scope';
import { getProcessHandle, spawnManagedProcess, waitForProcess } from '../execution/process-runtime/runtime';
import { getProcessRecord, getProcessRequestBinding } from '../execution/process-runtime/store';
import type { ProcessHandle } from '../execution/process-runtime/types';
import { resolveTrustedNodeExecutable } from '../shared/trusted-node-executable';
import type { AssistantPluginActionRequest } from './types';

interface LightweightPluginActionEnvelope {
  schemaVersion: 1;
  controllerHome: string;
  /** Legacy repository envelope coordinate; absent for ForgeInstance-scoped controller plugins. */
  repoId?: string;
  scope?: { kind: 'controller' } | { kind: 'repository'; repoId: string };
  request: Omit<AssistantPluginActionRequest, 'signal'>;
}

function privateAtomicWrite(path: string, content: string): void {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
}

function serializePluginActionEnvelope(
  controllerHome: string,
  scope: { kind: 'controller' } | { kind: 'repository'; repository: RepositoryRecord },
  request: AssistantPluginActionRequest,
): string {
  const { signal: _signal, ...serializableRequest } = request;
  const envelope: LightweightPluginActionEnvelope =
    scope.kind === 'controller'
      ? {
          schemaVersion: 1,
          controllerHome,
          scope: { kind: 'controller' },
          request: serializableRequest,
        }
      : {
          schemaVersion: 1,
          controllerHome,
          repoId: scope.repository.repoId,
          scope: { kind: 'repository', repoId: scope.repository.repoId },
          request: serializableRequest,
        };
  return `${JSON.stringify(envelope)}\n`;
}

export interface LightweightPluginActionStart {
  handle: ProcessHandle;
  requestSha256: string;
}

export interface LightweightPluginActionRuntimeInvocation {
  executable: string;
  argsPrefix: string[];
  identity: 'compiled_release_sidecar' | 'package_release_node' | 'source_node';
}

function trustedNodeExecutable(explicit?: string): string {
  const executable = explicit?.trim() || resolveTrustedNodeExecutable().executable;
  if (!executable) {
    throw new Error(
      'NODE_EXECUTABLE_UNAVAILABLE: plugin sidecar requires a bundled sidecar or trusted Node executable',
    );
  }
  return executable;
}

export function resolveLightweightPluginActionRuntimeInvocation(
  options: { releasePath?: string; execPath?: string; sourceDir?: string; nodeExecutable?: string } = {},
): LightweightPluginActionRuntimeInvocation {
  const releasePath = (options.releasePath ?? process.env.FORGE_RELEASE_PATH)?.trim();
  if (releasePath) {
    const releaseRoot = resolve(releasePath);
    const compiledSidecar = join(releaseRoot, 'forge-plugin-action-sidecar');
    if (existsSync(compiledSidecar)) {
      return { executable: compiledSidecar, argsPrefix: [], identity: 'compiled_release_sidecar' };
    }
    const packageSidecar = join(releaseRoot, 'package', 'src', 'cli', 'github', 'plugin-action-sidecar.ts');
    const packageLoader = join(releaseRoot, 'package', 'src', 'runtime', 'shared', 'node-ts-loader.mjs');
    if (existsSync(packageSidecar) && existsSync(packageLoader)) {
      return {
        executable: trustedNodeExecutable(options.nodeExecutable),
        argsPrefix: ['--loader', packageLoader, packageSidecar],
        identity: 'package_release_node',
      };
    }
    throw new Error(
      `RUNTIME_PLUGIN_ACTION_SIDECAR_UNAVAILABLE: immutable Runtime release has no plugin action sidecar: ${releaseRoot}`,
    );
  }

  const execPath = options.execPath ?? process.execPath;
  const compiledSidecar = join(dirname(execPath), 'forge-plugin-action-sidecar');
  if (existsSync(compiledSidecar)) {
    return { executable: compiledSidecar, argsPrefix: [], identity: 'compiled_release_sidecar' };
  }

  const sourceDir = options.sourceDir ?? import.meta.dir;
  const sourceSidecar = resolve(sourceDir, '../../cli/github/plugin-action-sidecar.ts');
  const sourceLoader = resolve(sourceDir, '../shared/node-ts-loader.mjs');
  if (existsSync(sourceSidecar) && existsSync(sourceLoader)) {
    return {
      executable: trustedNodeExecutable(options.nodeExecutable),
      argsPrefix: ['--loader', sourceLoader, sourceSidecar],
      identity: 'source_node',
    };
  }
  throw new Error(
    `RUNTIME_PLUGIN_ACTION_SIDECAR_UNAVAILABLE: no CLI-composed plugin action sidecar or loader is available from ${sourceDir}`,
  );
}

async function startManagedPluginActionInScope(input: {
  controllerHome: string;
  scope: { kind: 'controller' } | { kind: 'repository'; repository: RepositoryRecord };
  request: AssistantPluginActionRequest;
  interactiveWaitMs?: number;
  timeoutMs: number;
}): Promise<LightweightPluginActionStart> {
  const repository = input.scope.kind === 'repository' ? input.scope.repository : undefined;
  const scopeKey = repository ? repository.repoId : FORGE_INSTANCE_PROCESS_SCOPE_KEY;
  const checkoutId = repository?.activeCheckoutId;
  const scopeRoot = repository
    ? repositoryControllerRoot(input.controllerHome, repository.repoId)
    : controllerSystemRoot(input.controllerHome);
  const cwd = repository ? repository.canonicalRoot : scopeRoot;

  const requestToken = createHash('sha256')
    .update(`${scopeKey}\u0000${input.request.requestId}`)
    .digest('hex')
    .slice(0, 24);
  const requestRoot = join(scopeRoot, 'plugin-action-processes');
  const requestPath = join(requestRoot, `${requestToken}.request.json`);
  const bytes = serializePluginActionEnvelope(input.controllerHome, input.scope, input.request);
  const requestSha256 = createHash('sha256').update(bytes).digest('hex');

  const assertRequestFileMatches = (): void => {
    if (!existsSync(requestPath)) return;
    const existingBytes = readFileSync(requestPath, 'utf8');
    if (createHash('sha256').update(existingBytes).digest('hex') !== requestSha256) {
      throw new Error(
        `PROCESS_REQUEST_CONFLICT: plugin request ${input.request.requestId} already has different arguments`,
      );
    }
  };

  const principalId = input.request.origin.actor?.trim() || undefined;
  const existingBinding = getProcessRequestBinding(input.controllerHome, scopeKey, checkoutId, input.request.requestId);
  if (existingBinding) {
    if ((existingBinding.principalId?.trim() || undefined) !== principalId) {
      throw new Error(`PROCESS_REQUEST_ID_CONFLICT: ${input.request.requestId} (bound to processId=${existingBinding.processId})`);
    }
    assertRequestFileMatches();
    const existing = getProcessHandle(input.controllerHome, scopeKey, existingBinding.processId);
    if (!existing) {
      throw new Error(
        `PROCESS_REQUEST_INCOMPLETE: plugin request ${input.request.requestId} is bound to missing process ${existingBinding.processId}; refusing re-execution`,
      );
    }
    const processRecord = getProcessRecord(input.controllerHome, scopeKey, existingBinding.processId);
    if (processRecord && (processRecord.principalId?.trim() || undefined) !== principalId) {
      throw new Error(`PROCESS_REQUEST_ID_CONFLICT: ${input.request.requestId} (bound to processId=${existingBinding.processId}, status=${existing.status})`);
    }
    if (
      processRecord?.origin?.requestSemanticFingerprint &&
      processRecord.origin.requestSemanticFingerprint !== requestSha256
    ) {
      throw new Error(
        `PROCESS_REQUEST_CONFLICT: plugin request ${input.request.requestId} already has different arguments`,
      );
    }
    return { handle: { ...existing, deduplicated: true, requestId: input.request.requestId }, requestSha256 };
  }

  if (existsSync(requestPath)) {
    assertRequestFileMatches();
  } else {
    privateAtomicWrite(requestPath, bytes);
  }

  const invocation = resolveLightweightPluginActionRuntimeInvocation();
  const executionIdentity: ResolvedExecutionIdentity = !repository
    ? Object.freeze({
        schemaVersion: 1 as const,
        authority: 'forge_instance' as const,
        repositoryId: scopeKey,
        checkoutId: scopeKey,
        canonicalRoot: cwd,
      })
    : Object.freeze({
        schemaVersion: 1 as const,
        authority: 'ephemeral_workspace' as const,
        repositoryId: scopeKey,
        checkoutId: checkoutId!,
        canonicalRoot: cwd,
      });
  const handle = await spawnManagedProcess({
    controllerHome: input.controllerHome,
    repoId: scopeKey,
    ...(checkoutId ? { checkoutId } : {}),
    principalId: input.request.origin.actor?.trim() || undefined,
    executionIdentity,
    commandId: `plugin-action:${input.request.requestId}`,
    trustedRuntimeChild: 'plugin_action_sidecar',
    command: {
      kind: 'argv',
      executable: invocation.executable,
      args: [...invocation.argsPrefix, '--request', requestPath, '--expected-sha256', requestSha256],
      cwd,
    },
    interactiveWaitMs: Math.max(0, input.interactiveWaitMs ?? 750),
    timeoutMs: input.timeoutMs,
    maxOutputBytes: 64 * 1024,
    origin: {
      surface: 'mcp',
      toolName: 'plugin_action_execute',
      requestId: input.request.requestId,
      requestSemanticFingerprint: requestSha256,
    },
    signal: input.request.signal,
  });
  return { handle, requestSha256 };
}

export async function startManagedControllerPluginAction(input: {
  controllerHome: string;
  request: AssistantPluginActionRequest;
  interactiveWaitMs?: number;
  timeoutMs: number;
}): Promise<LightweightPluginActionStart> {
  return startManagedPluginActionInScope({
    controllerHome: input.controllerHome,
    scope: { kind: 'controller' },
    request: input.request,
    interactiveWaitMs: input.interactiveWaitMs,
    timeoutMs: input.timeoutMs,
  });
}

export async function startManagedPluginAction(input: {
  controllerHome: string;
  repository: RepositoryRecord;
  request: AssistantPluginActionRequest;
  interactiveWaitMs?: number;
  timeoutMs: number;
}): Promise<LightweightPluginActionStart> {
  return startManagedPluginActionInScope({
    controllerHome: input.controllerHome,
    scope: { kind: 'repository', repository: input.repository },
    request: input.request,
    interactiveWaitMs: input.interactiveWaitMs,
    timeoutMs: input.timeoutMs,
  });
}

export async function waitManagedControllerPluginAction(
  controllerHome: string,
  processId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProcessHandle> {
  return waitForProcess(controllerHome, FORGE_INSTANCE_PROCESS_SCOPE_KEY, processId, { timeoutMs, signal });
}

export async function waitManagedPluginAction(
  controllerHome: string,
  repoId: string,
  processId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProcessHandle> {
  return waitForProcess(controllerHome, repoId, processId, { timeoutMs, signal });
}
