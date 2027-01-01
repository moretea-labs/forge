export const DEFAULT_SAFE_PATCH_LEASE_WAIT_MS = 60_000;
export const MAX_SAFE_PATCH_LEASE_WAIT_MS = 120_000;

/**
 * Normalizes caller-provided mutation-exclusion wait budgets across all
 * sessionless direct-edit entry points (MCP facade, gateway composite,
 * Console bridge, Thin-Harness fast executor, and Agent-Job integration).
 */
export function resolveSafePatchLeaseWaitMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_SAFE_PATCH_LEASE_WAIT_MS;
  }
  return Math.min(Math.floor(raw), MAX_SAFE_PATCH_LEASE_WAIT_MS);
}

/**
 * Detects retired session-bound validation flags regardless of snake_case (MCP /
 * Thin-Harness) or camelCase (Console / JS API) caller conventions.
 */
export function hasRetiredSafePatchValidationFlags(input: Record<string, unknown> | undefined): boolean {
  if (!input) return false;
  return Boolean(
    input.validation_only === true ||
      input.validationOnly === true ||
      input.check_ids ||
      input.checkIds ||
      input.validation_request_id ||
      input.validationRequestId ||
      input.continue_on_error === true ||
      input.continueOnError === true,
  );
}

export function assertNoRetiredSafePatchValidationFlags(input: Record<string, unknown> | undefined): void {
  if (hasRetiredSafePatchValidationFlags(input)) {
    throw new Error('SAFE_PATCH_LEGACY_SESSION_RETIRED');
  }
}

export function buildAtomicPatchReviewEvidence<TReceipt>(
  applied: { receipt?: TReceipt; receipts?: TReceipt[] },
): { source: 'atomic_patch'; receipts: TReceipt[] } | undefined {
  const receipts = applied.receipts?.length ? applied.receipts : applied.receipt ? [applied.receipt] : [];
  if (receipts.length === 0) return undefined;
  return { source: 'atomic_patch', receipts };
}
