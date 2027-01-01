/**
 * Crash-window recovery helpers between process request claim, durable record
 * creation, lease acquisition, and OS runner spawn.
 *
 * Fail-closed invariants:
 * - Never delete fresh orphaned request bindings or trigger blind replay.
 * - Reconcile `starting` records as `failed` (`PROCESS_PRESPAWN_ABANDONED`) only
 *   when no OS PID, no command descriptor, and no exit receipt exist.
 */

import { existsSync } from 'fs';
import { listControlPlaneRecords } from '../../control-plane/persistence/sqlite-store';
import { getProcessRecord } from './store';
import type { ManagedProcessRecord, ProcessRequestBinding } from './types';

export function listOrphanedProcessRequestBindings(
  controllerHome: string,
  repoId: string,
  options: { maxRows?: number } = {},
): ProcessRequestBinding[] {
  const maxRows = Math.max(1, Math.min(Math.trunc(options.maxRows ?? 500), 5_000));
  const records = listControlPlaneRecords<ProcessRequestBinding>(controllerHome, {
    namespace: 'process_request_binding',
    scope: repoId,
    limit: maxRows,
  });
  const orphaned: ProcessRequestBinding[] = [];
  for (const record of records) {
    const binding = record.value;
    if (
      !binding ||
      binding.schemaVersion !== 1 ||
      binding.repoId !== repoId ||
      !binding.requestId?.trim() ||
      !binding.processId?.trim()
    ) {
      continue;
    }
    if (!getProcessRecord(controllerHome, binding.repoId, binding.processId)) {
      orphaned.push(binding);
    }
  }
  return orphaned;
}

export function findOrphanedPreRecordRequestIds(
  controllerHome: string,
  repoId: string,
  artifactPaths: (processId: string) => { descriptorPath: string; exitReceiptPath: string },
): string[] {
  return listOrphanedProcessRequestBindings(controllerHome, repoId)
    .filter((binding) => {
      const { descriptorPath, exitReceiptPath } = artifactPaths(binding.processId);
      return !existsSync(descriptorPath) && !existsSync(exitReceiptPath);
    })
    .map((binding) => binding.requestId);
}

export function reconcilePreSpawnRestartRecord(input: {
  record: ManagedProcessRecord;
  descriptorPath: string;
  exitReceiptPath: string;
  completePreSpawnAbandoned: () => ManagedProcessRecord | undefined;
  sanitizeArtifacts: (record: ManagedProcessRecord) => void;
}): { handled: boolean; leaseReleased: boolean } {
  if (input.record.status !== 'starting' || input.record.identity) {
    return { handled: false, leaseReleased: false };
  }
  if (existsSync(input.descriptorPath) || existsSync(input.exitReceiptPath)) {
    return { handled: false, leaseReleased: false };
  }
  const hadUnreleasedLeases = input.record.leasesReleased !== true && (input.record.leaseRefs?.length ?? 0) > 0;
  const completed = input.completePreSpawnAbandoned();
  if (completed) {
    input.sanitizeArtifacts(completed);
    return { handled: true, leaseReleased: Boolean(hadUnreleasedLeases && completed.leasesReleased) };
  }
  return { handled: true, leaseReleased: false };
}
