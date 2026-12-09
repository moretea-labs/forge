import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { boundedRuntimeResult } from '../../adapters/mcp/runtime-gateway/bounded-result-runtime';
import {
  cleanupControllerResultStore,
  readControllerResult,
  searchControllerResult,
  writeControllerResult,
} from '../../src/runtime/evidence/result-store';
import { collectOutput } from '../../src/runtime/repositories/command-process';

const homes: string[] = [];

function createHome(prefix = 'forge-result-742-'): string {
  const value = mkdtempSync(join(tmpdir(), prefix));
  homes.push(value);
  return value;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('Result Runtime integrity (#742)', () => {
  test('collectOutput bounds oversized stdout/stderr without UTF-8 corruption or silent truncation', () => {
    const emojiStream = collectOutput(10);
    // 7 ASCII bytes + 4-byte emoji (11 bytes total): byte 10 cuts mid-emoji.
    emojiStream.write('aaaaaaa🚀');
    const emojiResult = emojiStream.complete();
    expect(emojiResult).not.toContain('\uFFFD');
    expect(emojiResult).toBe('aaaaaaa\n[output truncated after 10 bytes]');

    const cjkStream = collectOutput(8);
    // 6 ASCII bytes + 3-byte CJK char + extra tail.
    cjkStream.write('123456中尾');
    const cjkResult = cjkStream.complete();
    expect(cjkResult).not.toContain('\uFFFD');
    expect(cjkResult).toBe('123456\n[output truncated after 8 bytes]');

    const exactPlusOne = collectOutput(10);
    exactPlusOne.write('abcdefghij');
    exactPlusOne.write('K');
    expect(exactPlusOne.complete()).toBe('abcdefghij\n[output truncated after 10 bytes]');
  });

  test('externalizes oversized nested JSON with Unicode-safe preview, exact schema round-trip, and search', () => {
    const controllerHome = createHome();
    // Place a UTF-16 surrogate pair across the 4096-code-unit preview boundary.
    const nestedPayload = {
      schemaVersion: 2,
      status: 'verified',
      nested: {
        summary: 'p'.repeat(4020) + '🚀𠀀' + 'q'.repeat(120),
        metrics: { count: 42, ratio: 0.995, flags: [true, false, null] },
      },
      records: Array.from({ length: 450 }, (_, index) => ({
        id: `rec_${index}`,
        label: index === 321 ? 'NEEDLE_UNICODE_🚀_EXACT' : `entry_${index}_${'x'.repeat(120)}`,
      })),
    };

    const bounded = boundedRuntimeResult(
      {
        controllerHome,
        repoId: 'repo_742',
        sessionId: 'sess_primary',
        principalId: 'principal_primary',
        controllerInstanceId: 'inst_742',
      },
      nestedPayload,
    );
    expect(bounded.externalized).toBe(true);
    const envelope = bounded.value as {
      externalized: boolean;
      truncated: boolean;
      resultRef: string;
      resultId: string;
      sessionId: string;
      preview: string;
      detailPointer: { tool: string; arguments: { session_id: string; result_ref: string } };
    };
    expect(envelope.truncated).toBe(true);
    expect(envelope.detailPointer.tool).toBe('result_read');
    expect(hasLoneSurrogate(envelope.preview)).toBe(false);

    // Reassemble full nested JSON via paginated result_read and verify exact schema equality.
    let cursor: number | undefined = 0;
    let reassembled = '';
    let pages = 0;
    while (cursor !== undefined) {
      const page = readControllerResult({
        controllerHome,
        resultRef: envelope.resultRef,
        sessionId: 'sess_primary',
        principalId: 'principal_primary',
        cursor,
        limit: 4,
      });
      const chunk = String(page.items);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      reassembled += chunk;
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(64);
    }
    expect(pages).toBeGreaterThan(2);
    expect(JSON.parse(reassembled)).toEqual(nestedPayload);

    // Bounded search locates nested record without returning full payload.
    const found = searchControllerResult({
      controllerHome,
      resultRef: envelope.resultRef,
      sessionId: 'sess_primary',
      principalId: 'principal_primary',
      query: 'NEEDLE_UNICODE_🚀_EXACT',
      limit: 5,
    });
    expect(found.matches.length).toBe(1);
    expect(found.matches[0]?.text).toContain('NEEDLE_UNICODE_🚀_EXACT');
    expect(hasLoneSurrogate(found.matches[0]!.text)).toBe(false);
  });

  test('fails closed on tampered/missing capture and enforces session/principal continuation boundaries', () => {
    const controllerHome = createHome();
    const stored = writeControllerResult({
      controllerHome,
      repoId: 'repo_742',
      sessionId: 'sess_alpha',
      principalId: 'principal_alpha',
      kind: 'command',
      value: { ok: true, output: 'durable-once-only-effect' },
    });

    // Cross-session or cross-principal access must fail closed.
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: stored.resultRef,
        sessionId: 'sess_other',
        principalId: 'principal_alpha',
      }),
    ).toThrow('RESULT_ACCESS_DENIED');
    expect(() =>
      searchControllerResult({
        controllerHome,
        resultRef: stored.resultRef,
        sessionId: 'sess_alpha',
        principalId: 'principal_other',
        query: 'durable',
      }),
    ).toThrow('RESULT_ACCESS_DENIED');

    // Tampering with stored payload bytes must fail closed with fingerprint mismatch (no false success).
    const dataFile = join(controllerHome, 'system', 'outputs', 'results', 'data', `${stored.resultId}.json`);
    writeFileSync(dataFile, JSON.stringify({ ok: true, output: 'tampered' }));
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: stored.resultRef,
        sessionId: 'sess_alpha',
        principalId: 'principal_alpha',
      }),
    ).toThrow('OUTPUT_HANDLE_FINGERPRINT_MISMATCH');

    // Protected references survive TTL cleanup while expired unreferenced captures are reclaimed cleanly.
    const protectedRecord = writeControllerResult({
      controllerHome,
      sessionId: 'sess_alpha',
      principalId: 'principal_alpha',
      kind: 'validation',
      value: { protected: true },
    });
    const report = cleanupControllerResultStore(controllerHome, {
      nowMs: Date.now() + 10 * 24 * 60 * 60_000,
      ttlMs: 7 * 24 * 60 * 60_000,
      maxRemovals: 10,
      protectedResultIds: [protectedRecord.resultId],
    });
    expect(report.protectedSkipped).toBe(1);
    expect(report.removedResultIds).toContain(stored.resultId);
    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: stored.resultRef,
        sessionId: 'sess_alpha',
        principalId: 'principal_alpha',
      }),
    ).toThrow('RESULT_LOCATOR_NOT_FOUND');
    expect(
      readControllerResult({
        controllerHome,
        resultRef: protectedRecord.resultRef,
        sessionId: 'sess_alpha',
        principalId: 'principal_alpha',
      }).items,
    ).toContain('"protected": true');
  });
});
