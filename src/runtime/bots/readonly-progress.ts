import type { BotPhaseWritePolicy, BotSessionTurnRecord } from './types';

export function shouldPreservePhaseArtifactsOnReset(
  previousPhaseId: string | undefined,
  nextPhaseId: string,
  prevWritePolicy: BotPhaseWritePolicy,
): boolean {
  return previousPhaseId === nextPhaseId && prevWritePolicy === 'readonly';
}

export function hasNewReadonlyAuditArtifact(
  writePolicy: BotPhaseWritePolicy | undefined,
  newArtifacts: Record<string, string>,
  prevTurn: BotSessionTurnRecord | undefined,
): boolean {
  if (writePolicy !== 'readonly') return false;
  return Object.entries(newArtifacts).some(([k, v]) => {
    const trimmed = v.trim();
    return Boolean(trimmed) && trimmed !== (prevTurn?.artifacts?.[k]?.trim() ?? '');
  });
}
