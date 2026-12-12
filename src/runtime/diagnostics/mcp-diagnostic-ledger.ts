import { closeSync, existsSync, openSync, readSync, statSync } from 'fs';
import { appendFile, mkdir, rename, rm, stat } from 'fs/promises';
import { join, resolve } from 'path';

const MCP_DIAGNOSTIC_MAX_BYTES = 32 * 1024 * 1024;
const MCP_DIAGNOSTIC_MAX_PENDING_ENTRIES = 4_096;
const MCP_DIAGNOSTIC_MAX_BATCH_BYTES = 256 * 1024;
const MCP_DIAGNOSTIC_LEDGER_CACHE_LIMIT = 256;

interface PendingDiagnosticLedger {
  readonly root: string;
  readonly fileName: string;
  pending: string[];
  pendingBytes: number;
  inFlightCount: number;
  enqueuedCount: number;
  writtenCount: number;
  droppedQueueFullCount: number;
  droppedWriteErrorCount: number;
  writeFailureCount: number;
  lastDroppedAt?: string;
  lastWriteErrorAt?: string;
  lastWriteErrorCode?: string;
  drain?: Promise<void>;
}

export interface McpDiagnosticLedgerIntegrity {
  fileName: string;
  pendingCount: number;
  pendingBytes: number;
  enqueuedCount: number;
  writtenCount: number;
  droppedQueueFullCount: number;
  droppedWriteErrorCount: number;
  writeFailureCount: number;
  lastDroppedAt?: string;
  lastWriteErrorAt?: string;
  lastWriteErrorCode?: string;
}

export interface McpDiagnosticIntegritySnapshot {
  integrity: 'complete' | 'degraded';
  totalEnqueuedCount: number;
  totalWrittenCount: number;
  totalDroppedQueueFullCount: number;
  totalDroppedWriteErrorCount: number;
  totalWriteFailureCount: number;
  malformedTailLineCount: number;
  readFailed: boolean;
  ledgers: McpDiagnosticLedgerIntegrity[];
}

export interface DiagnosticTailReadResult<T> {
  items: T[];
  malformedLineCount: number;
  readFailed: boolean;
}

const diagnosticLedgers = new Map<string, PendingDiagnosticLedger>();

function ledgerFor(controllerHome: string, fileName: string): PendingDiagnosticLedger {
  const root = join(resolve(controllerHome), 'audit');
  const key = `${root}\0${fileName}`;
  let ledger = diagnosticLedgers.get(key);
  if (!ledger) {
    if (diagnosticLedgers.size >= MCP_DIAGNOSTIC_LEDGER_CACHE_LIMIT) {
      for (const [candidateKey, candidate] of diagnosticLedgers) {
        if (!candidate.drain && candidate.pending.length === 0) {
          diagnosticLedgers.delete(candidateKey);
          break;
        }
      }
    }
    ledger = {
      root,
      fileName,
      pending: [],
      pendingBytes: 0,
      inFlightCount: 0,
      enqueuedCount: 0,
      writtenCount: 0,
      droppedQueueFullCount: 0,
      droppedWriteErrorCount: 0,
      writeFailureCount: 0,
    };
    diagnosticLedgers.set(key, ledger);
  }
  return ledger;
}

async function existingSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function rotateLedger(path: string): Promise<void> {
  const previous = `${path}.previous`;
  // This is diagnostic evidence, not a control-plane authority. Keep one bounded
  // previous segment so a stalled disk cannot turn unbounded telemetry into MCP
  // dispatch latency.
  await rm(previous, { force: true });
  await rename(path, previous);
}

async function drainLedger(ledger: PendingDiagnosticLedger): Promise<void> {
  const path = join(ledger.root, ledger.fileName);
  await mkdir(ledger.root, { recursive: true, mode: 0o700 });
  let size = await existingSize(path);
  while (ledger.pending.length > 0) {
    const records: string[] = [];
    let bytes = 0;
    while (ledger.pending.length > 0 && (records.length === 0 || bytes < MCP_DIAGNOSTIC_MAX_BATCH_BYTES)) {
      const record = ledger.pending.shift()!;
      ledger.pendingBytes -= Buffer.byteLength(record);
      records.push(record);
      bytes += Buffer.byteLength(record);
    }
    ledger.inFlightCount = records.length;
    if (size > 0 && size + bytes > MCP_DIAGNOSTIC_MAX_BYTES) {
      await rotateLedger(path);
      size = 0;
    }
    const batch = records.join('');
    await appendFile(path, batch, 'utf-8');
    ledger.writtenCount += records.length;
    ledger.inFlightCount = 0;
    size += bytes;
  }
}

function extractDiagnosticErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if (error instanceof Error && error.name) return error.name;
  return 'WRITE_FAILED';
}

function scheduleLedgerDrain(ledger: PendingDiagnosticLedger): void {
  if (ledger.drain) return;
  ledger.drain = drainLedger(ledger)
    // Observability is deliberately best-effort. A write failure must not turn
    // into a failed tool request or retain an unbounded queue in memory.
    .catch((error: unknown) => {
      const now = new Date().toISOString();
      const dropped = ledger.inFlightCount + ledger.pending.length;
      ledger.inFlightCount = 0;
      ledger.pending.length = 0;
      ledger.pendingBytes = 0;
      ledger.writeFailureCount += 1;
      ledger.droppedWriteErrorCount += dropped;
      ledger.lastWriteErrorAt = now;
      ledger.lastWriteErrorCode = extractDiagnosticErrorCode(error);
      if (dropped > 0) ledger.lastDroppedAt = now;
    })
    .finally(() => {
      ledger.drain = undefined;
      if (ledger.pending.length > 0) scheduleLedgerDrain(ledger);
    });
}

export function appendDiagnostic(controllerHome: string, fileName: string, value: Record<string, unknown>): void {
  const ledger = ledgerFor(controllerHome, fileName);
  if (ledger.pending.length >= MCP_DIAGNOSTIC_MAX_PENDING_ENTRIES) {
    ledger.droppedQueueFullCount += 1;
    ledger.lastDroppedAt = new Date().toISOString();
    return;
  }
  const record = `${JSON.stringify(value)}\n`;
  ledger.pending.push(record);
  ledger.pendingBytes += Buffer.byteLength(record);
  ledger.enqueuedCount += 1;
  scheduleLedgerDrain(ledger);
}

/** Wait for queued diagnostic evidence in tests and explicit diagnostic consumers. */
export async function flushMcpDiagnostics(controllerHome?: string): Promise<void> {
  const ledgers = controllerHome
    ? [...diagnosticLedgers.values()].filter((ledger) => ledger.root === join(resolve(controllerHome), 'audit'))
    : [...diagnosticLedgers.values()];
  await Promise.all(
    ledgers.map(async (ledger) => {
      while (ledger.drain) await ledger.drain;
    }),
  );
}

export function readDiagnosticTailWithIntegrity<T>(
  controllerHome: string,
  fileName: string,
  maxBytes: number,
): DiagnosticTailReadResult<T> {
  const path = join(resolve(controllerHome), 'audit', fileName);
  if (!existsSync(path)) return { items: [], malformedLineCount: 0, readFailed: false };
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, maxBytes);
    const start = Math.max(0, size - length);
    const buffer = Buffer.alloc(length);
    fd = openSync(path, 'r');
    const read = readSync(fd, buffer, 0, length, start);
    let text = buffer.subarray(0, read).toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    const items: T[] = [];
    let malformedLineCount = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as T;
        if (parsed && typeof parsed === 'object') {
          items.push(parsed);
        } else {
          malformedLineCount += 1;
        }
      } catch {
        malformedLineCount += 1;
      }
    }
    return { items, malformedLineCount, readFailed: false };
  } catch {
    return { items: [], malformedLineCount: 0, readFailed: true };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readDiagnosticTail<T>(controllerHome: string, fileName: string, maxBytes: number): T[] {
  return readDiagnosticTailWithIntegrity<T>(controllerHome, fileName, maxBytes).items;
}

export function buildDiagnosticIntegritySnapshot(
  controllerHome: string,
  options: { malformedTailLineCount?: number; readFailed?: boolean } = {},
): McpDiagnosticIntegritySnapshot {
  const auditRoot = join(resolve(controllerHome), 'audit');
  const ledgers: McpDiagnosticLedgerIntegrity[] = [];
  let totalEnqueuedCount = 0;
  let totalWrittenCount = 0;
  let totalDroppedQueueFullCount = 0;
  let totalDroppedWriteErrorCount = 0;
  let totalWriteFailureCount = 0;

  for (const ledger of diagnosticLedgers.values()) {
    if (ledger.root !== auditRoot) continue;
    totalEnqueuedCount += ledger.enqueuedCount;
    totalWrittenCount += ledger.writtenCount;
    totalDroppedQueueFullCount += ledger.droppedQueueFullCount;
    totalDroppedWriteErrorCount += ledger.droppedWriteErrorCount;
    totalWriteFailureCount += ledger.writeFailureCount;
    ledgers.push({
      fileName: ledger.fileName,
      pendingCount: ledger.pending.length,
      pendingBytes: ledger.pendingBytes,
      enqueuedCount: ledger.enqueuedCount,
      writtenCount: ledger.writtenCount,
      droppedQueueFullCount: ledger.droppedQueueFullCount,
      droppedWriteErrorCount: ledger.droppedWriteErrorCount,
      writeFailureCount: ledger.writeFailureCount,
      ...(ledger.lastDroppedAt ? { lastDroppedAt: ledger.lastDroppedAt } : {}),
      ...(ledger.lastWriteErrorAt ? { lastWriteErrorAt: ledger.lastWriteErrorAt } : {}),
      ...(ledger.lastWriteErrorCode ? { lastWriteErrorCode: ledger.lastWriteErrorCode } : {}),
    });
  }
  ledgers.sort((left, right) => left.fileName.localeCompare(right.fileName));
  const malformedTailLineCount = options.malformedTailLineCount ?? 0;
  const readFailed = options.readFailed ?? false;
  const degraded =
    totalDroppedQueueFullCount > 0 ||
    totalDroppedWriteErrorCount > 0 ||
    totalWriteFailureCount > 0 ||
    malformedTailLineCount > 0 ||
    readFailed;

  return {
    integrity: degraded ? 'degraded' : 'complete',
    totalEnqueuedCount,
    totalWrittenCount,
    totalDroppedQueueFullCount,
    totalDroppedWriteErrorCount,
    totalWriteFailureCount,
    malformedTailLineCount,
    readFailed,
    ledgers,
  };
}

export function readMcpDiagnosticIntegrity(controllerHome: string): McpDiagnosticIntegritySnapshot {
  return buildDiagnosticIntegritySnapshot(controllerHome);
}
