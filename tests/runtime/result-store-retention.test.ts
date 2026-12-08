import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  cleanupControllerResultStore,
  readControllerResult,
  searchControllerResult,
  writeControllerResult,
} from '../../src/runtime/evidence/result-store';

const homes: string[] = [];

function home(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-result-retention-'));
  homes.push(value);
  return value;
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('controller result store retention', () => {
  test('reclaims expired result payload, record, and locator while retaining recent results', () => {
    const controllerHome = home();
    const old = writeControllerResult({
      controllerHome,
      repoId: 'repo-a',
      sessionId: 'session-a',
      principalId: 'principal-a',
      kind: 'inspection',
      value: { payload: 'old' },
    });
    const fresh = writeControllerResult({
      controllerHome,
      repoId: 'repo-a',
      sessionId: 'session-a',
      principalId: 'principal-a',
      kind: 'inspection',
      value: { payload: 'fresh' },
    });
    const root = join(controllerHome, 'system', 'outputs', 'results');
    const oldRecord = join(root, 'records', `${old.resultId}.json`);
    const oldData = join(root, 'data', `${old.resultId}.json`);
    const freshRecord = join(root, 'records', `${fresh.resultId}.json`);

    const base = Date.now();
    const first = cleanupControllerResultStore(controllerHome, {
      nowMs: base + 6 * 24 * 60 * 60_000,
      ttlMs: 7 * 24 * 60 * 60_000,
      maxRemovals: 10,
    });
    expect(first.removed).toBe(0);
    expect(existsSync(oldRecord)).toBe(true);

    const second = cleanupControllerResultStore(controllerHome, {
      nowMs: base + 8 * 24 * 60 * 60_000,
      ttlMs: 7 * 24 * 60 * 60_000,
      maxRemovals: 1,
    });
    expect(second.eligible).toBe(2);
    expect(second.removed).toBe(1);
    expect(second.budgetExhausted).toBe(true);
    expect(existsSync(oldRecord) || existsSync(freshRecord)).toBe(true);

    const removedId = second.removedResultIds[0]!;
    const kept = removedId === old.resultId ? fresh : old;
    const keptPayload = removedId === old.resultId ? 'fresh' : 'old';
    expect(existsSync(join(root, 'records', `${removedId}.json`))).toBe(false);
    expect(existsSync(join(root, 'data', `${removedId}.json`))).toBe(false);
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: `result://${removedId}`,
        sessionId: 'session-a',
        principalId: 'principal-a',
      }),
    ).toThrow('RESULT_LOCATOR_NOT_FOUND');
    expect(
      readControllerResult({
        controllerHome,
        resultRef: kept.resultRef,
        sessionId: 'session-a',
        principalId: 'principal-a',
      }).items,
    ).toContain(keptPayload);
  });

  test('zero removal budget reports eligibility without deleting', () => {
    const controllerHome = home();
    const result = writeControllerResult({
      controllerHome,
      sessionId: 'session-b',
      principalId: 'principal-b',
      kind: 'generic',
      value: 'retain-me',
    });
    const report = cleanupControllerResultStore(controllerHome, {
      nowMs: Date.now() + 8 * 24 * 60 * 60_000,
      ttlMs: 7 * 24 * 60 * 60_000,
      maxRemovals: 0,
    });
    expect(report.eligible).toBe(1);
    expect(report.removed).toBe(0);
    expect(report.budgetExhausted).toBe(true);
    expect(existsSync(join(controllerHome, 'system', 'outputs', 'results', 'records', `${result.resultId}.json`))).toBe(
      true,
    );
  });

  test('protects active result references from TTL eviction while reclaiming unreferenced expired results (#742)', () => {
    const controllerHome = home();
    const pinned = writeControllerResult({
      controllerHome,
      repoId: 'repo-p',
      sessionId: 'session-p',
      principalId: 'principal-p',
      kind: 'validation',
      value: { evidence: 'must-retain' },
    });
    const disposable = writeControllerResult({
      controllerHome,
      repoId: 'repo-p',
      sessionId: 'session-p',
      principalId: 'principal-p',
      kind: 'command',
      value: { evidence: 'can-evict' },
    });

    const report = cleanupControllerResultStore(controllerHome, {
      nowMs: Date.now() + 10 * 24 * 60 * 60_000,
      ttlMs: 7 * 24 * 60 * 60_000,
      maxRemovals: 10,
      protectedResultIds: [pinned.resultId],
    });
    expect(report.protectedSkipped).toBe(1);
    expect(report.eligible).toBe(1);
    expect(report.removed).toBe(1);
    expect(report.removedResultIds).toEqual([disposable.resultId]);

    expect(
      readControllerResult({
        controllerHome,
        resultRef: pinned.resultRef,
        sessionId: 'session-p',
        principalId: 'principal-p',
      }).items,
    ).toContain('must-retain');
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: disposable.resultRef,
        sessionId: 'session-p',
        principalId: 'principal-p',
      }),
    ).toThrow('RESULT_LOCATOR_NOT_FOUND');
  });

  test('preserves UTF-16 surrogate pairs across oversized pagination and search boundaries (#742)', () => {
    const controllerHome = home();
    // Place multi-byte emoji and CJK Ext-B surrogate pairs straddling exact 4096-code-unit page boundaries
    const payload =
      'a'.repeat(4095) +
      '🚀' +
      'b'.repeat(4094) +
      '𠀀' +
      'c'.repeat(200) +
      '\nMATCH_TARGET_' +
      'x'.repeat(1986) +
      '🚀tail';
    const record = writeControllerResult({
      controllerHome,
      sessionId: 'session-u',
      principalId: 'principal-u',
      kind: 'command',
      value: payload,
    });

    const hasLoneSurrogate = (chunk: string): boolean => {
      for (let i = 0; i < chunk.length; i += 1) {
        const code = chunk.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = chunk.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    let cursor: number | undefined = 0;
    let reassembled = '';
    let pages = 0;
    while (cursor !== undefined) {
      const page = readControllerResult({
        controllerHome,
        resultRef: record.resultRef,
        sessionId: 'session-u',
        principalId: 'principal-u',
        cursor,
        limit: 1,
      });
      const chunk = String(page.items);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      reassembled += chunk;
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(reassembled).toBe(payload);

    // Search snippet truncation at 2000 code units must also never split a surrogate pair
    const found = searchControllerResult({
      controllerHome,
      resultRef: record.resultRef,
      sessionId: 'session-u',
      principalId: 'principal-u',
      query: 'MATCH_TARGET_',
    });
    expect(found.matches.length).toBe(1);
    expect(hasLoneSurrogate(found.matches[0]!.text)).toBe(false);

    // Cross-session / principal isolation remains fail-closed
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: record.resultRef,
        sessionId: 'other-session',
        principalId: 'principal-u',
      }),
    ).toThrow('RESULT_ACCESS_DENIED');
  });
});
