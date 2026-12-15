import { getProcessRecord } from '../../execution/process-runtime/store';
import { processCheckCompletionReceipt } from '../../execution/process-runtime/check-receipt';

export function checkIdentity(ref: string) {
  // Display suffixes and the Forge URI prefix never create a second physical outcome.
  return /^(?:forge:)?process:(proc_[A-Za-z0-9_-]{1,128})(?::[^\r\n]{1,384})?$/.exec(ref)?.[1];
}

export function verifiedLearningCheck(
  home: string,
  repoId: string,
  checkoutId: string,
  principal: string,
  ref: string,
  now: string,
) {
  const processId = checkIdentity(ref);
  if (!processId || !principal || !checkoutId) return undefined;
  try {
    const record = getProcessRecord(home, repoId, processId);
    if (!record || record.principalId !== principal || !record.terminalWritten) return undefined;
    const receipt = processCheckCompletionReceipt(record, { repoId, checkoutId, processId });
    return receipt.status === 'passed' && Date.parse(receipt.finishedAt) <= Date.parse(now) ? processId : undefined;
  } catch {
    return undefined;
  }
}
