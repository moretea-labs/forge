import { describe, expect, test } from 'bun:test';
import {
  collectPhaseEvidence,
  computeGitTurnDelta,
  evaluatePhaseExitGate,
  inferFocusTagFromPaths,
  matchPathPattern,
  verifyEvidenceRefs,
} from '../../src/runtime/bots/gate-telemetry';
import type { BotCadencePhase, BotSessionRun, BotSessionTurnRecord } from '../../src/runtime/bots/types';

function makePhase(overrides: Partial<BotCadencePhase> = {}): BotCadencePhase {
  return {
    id: 'core_implementation',
    title: 'Core implementation',
    objective: 'Ship slice',
    writePolicy: 'open',
    ...overrides,
  };
}

function makeRun(overrides: Partial<BotSessionRun> = {}): BotSessionRun {
  const now = '2026-12-24T00:00:00.000Z';
  return {
    schemaVersion: 2,
    runId: 'botrun-gate-test',
    botId: 'feature-builder',
    status: 'active',
    activePhaseIndex: 0,
    activePhaseId: 'core_implementation',
    phaseStartedAt: now,
    lastShiftAt: now,
    phaseTurns: 1,
    totalTurns: 1,
    consecutiveSameTargetTurns: 0,
    consecutiveSameFocusTurns: 0,
    consecutiveNoProgressTurns: 0,
    lastTargets: [],
    turns: [],
    shifts: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<BotSessionTurnRecord> = {}): BotSessionTurnRecord {
  return {
    turnNumber: 1,
    recordedAt: '2026-12-24T00:05:00.000Z',
    phaseId: 'core_implementation',
    summary: 'progress',
    touchedTargets: [],
    closedRequirementIds: [],
    ...overrides,
  };
}

describe('gate-telemetry', () => {
  describe('matchPathPattern', () => {
    test('handles directory prefixes, globstars, wildcards, and normalization', () => {
      expect(matchPathPattern('', 'src/**')).toBe(false);
      expect(matchPathPattern('src/a.ts', '')).toBe(false);
      expect(matchPathPattern('./src\\runtime\\bots\\a.ts', 'src/runtime/bots/**')).toBe(true);
      expect(matchPathPattern('src/runtime/bots', 'src/runtime/bots/**')).toBe(true);
      expect(matchPathPattern('src/runtime/bots/a.ts', 'src/runtime/bots/')).toBe(true);
      expect(matchPathPattern('apps/desktop/Foo.swift', '**/*.swift')).toBe(true);
      expect(matchPathPattern('apps/desktop/Localizable.strings', '**/Localizable.strings')).toBe(true);
      expect(matchPathPattern('src/a.test.ts', '*.test.ts')).toBe(true);
      expect(matchPathPattern('src/runtime/a.test.ts', 'src/runtime/*.test.ts')).toBe(true);
      expect(matchPathPattern('src/other/a.test.ts', 'src/runtime/*.test.ts')).toBe(false);
      expect(matchPathPattern('docs/DESIGN.md', 'design.md')).toBe(true);
    });
  });

  describe('computeGitTurnDelta', () => {
    test('returns sorted changed/new paths and handles null currMtimes', () => {
      expect(computeGitTurnDelta({ 'a.ts': 1 }, null)).toEqual([]);
      const delta = computeGitTurnDelta(
        { 'a.ts': 10, 'b.ts': 20 },
        { 'c.ts': 30, 'a.ts': 10, 'b.ts': 25 },
      );
      expect(delta).toEqual(['b.ts', 'c.ts']);
    });

    test('caps returned delta at 64 entries', () => {
      const curr: Record<string, number> = {};
      for (let i = 0; i < 80; i += 1) {
        curr[`file-${String(i).padStart(2, '0')}.ts`] = i;
      }
      const delta = computeGitTurnDelta({}, curr);
      expect(delta).toHaveLength(64);
      expect(delta[0]).toBe('file-00.ts');
      expect(delta[63]).toBe('file-63.ts');
    });
  });

  describe('inferFocusTagFromPaths', () => {
    test('matches first rule where all paths satisfy the rule', () => {
      const rules = [
        { focusTag: ' UI ', pathPatterns: ['apps/desktop-native/**'] },
        { focusTag: 'Bots', pathPatterns: ['src/runtime/bots/**', 'tests/runtime/bot-*.test.ts'] },
      ];
      expect(inferFocusTagFromPaths([], rules)).toBeNull();
      expect(inferFocusTagFromPaths(['src/runtime/bots/a.ts'], undefined)).toBeNull();
      expect(inferFocusTagFromPaths(['apps/desktop-native/A.swift'], rules)).toBe('ui');
      expect(inferFocusTagFromPaths(['src/runtime/bots/a.ts', 'tests/runtime/bot-a.test.ts'], rules)).toBe('bots');
      expect(inferFocusTagFromPaths(['src/runtime/bots/a.ts', 'README.md'], rules)).toBeNull();
    });
  });

  describe('verifyEvidenceRefs', () => {
    test('validates commit, process, check, requirement, and rejects placeholders/unknowns', () => {
      const result = verifyEvidenceRefs(
        [
          '   ',
          'commit:1234567abcdef',
          'commit:not-a-sha',
          'commit:',
          'process:proc_12345',
          'process:todo',
          'process:ok',
          'process:ab',
          'check:bun-test:passed',
          'check:bun-test:failed',
          'check:bun-test:fail',
          'requirement:REQ-123',
          'requirement:skip',
          'unknown:abc123',
        ],
        undefined,
      );
      expect(result.verifiedRefs).toEqual([
        'commit:1234567abcdef',
        'process:proc_12345',
        'check:bun-test:passed',
        'requirement:REQ-123',
      ]);
      expect(result.unverifiedRefs).toEqual([
        'commit:not-a-sha',
        'commit:',
        'process:todo',
        'process:ok',
        'process:ab',
        'check:bun-test:failed',
        'check:bun-test:fail',
        'requirement:skip',
        'unknown:abc123',
      ]);
    });
  });

  describe('evaluatePhaseExitGate', () => {
    test('hard-blocks readonly recorded mutations and warns only on non-derived ambient git drift without peers', () => {
      const readonlyPhase = makePhase({ writePolicy: 'readonly' });
      const run = makeRun();

      const hard = evaluatePhaseExitGate({
        phase: readonlyPhase,
        run,
        mergedArtifacts: {},
        effectiveTargets: [],
        newlyModifiedGitTargets: [],
        recordedMutationPaths: ['src/runtime/bots/a.ts'],
        phaseEvidenceRefs: [],
        verifiedEvidenceRefs: [],
      });
      expect(hard.passed).toBe(false);
      expect(hard.violatedPaths).toEqual(['src/runtime/bots/a.ts']);
      expect(hard.reasons).toEqual(['READONLY_PHASE_MUTATION: src/runtime/bots/a.ts']);

      const ambient = evaluatePhaseExitGate({
        phase: readonlyPhase,
        run,
        mergedArtifacts: {},
        effectiveTargets: [],
        newlyModifiedGitTargets: ['dist/out.js', 'apps/web/build/index.js', 'src/live.ts'],
        hasPeerActiveRuns: false,
        phaseEvidenceRefs: [],
        verifiedEvidenceRefs: [],
      });
      expect(ambient.passed).toBe(true);
      expect(ambient.warnings).toEqual(['READONLY_PHASE_GIT_ADVISORY: src/live.ts']);

      const withPeer = evaluatePhaseExitGate({
        phase: readonlyPhase,
        run,
        mergedArtifacts: {},
        effectiveTargets: [],
        newlyModifiedGitTargets: ['src/live.ts'],
        hasPeerActiveRuns: true,
        phaseEvidenceRefs: [],
        verifiedEvidenceRefs: [],
      });
      expect(withPeer.passed).toBe(true);
      expect(withPeer.warnings).toEqual([]);
    });

    test('emits soft warning for scoped out-of-bounds targets and enforces exitGate checks', () => {
      const phase = makePhase({
        writePolicy: 'scoped',
        exitGate: {
          requireSelectedRequirement: true,
          requiredArtifactKeys: ['auditScope', 'discoveredIssues'],
          requireEvidenceRefs: true,
          requireVerifiedEvidence: true,
          denyPathPatterns: ['secrets/**'],
        },
      });
      const failed = evaluatePhaseExitGate({
        phase,
        run: makeRun({ activeRequirementId: null, allowedPaths: ['src/runtime/bots/**'] }),
        mergedArtifacts: { auditScope: 'ok', discoveredIssues: '   ' },
        effectiveTargets: ['README.md', 'secrets/key.pem'],
        newlyModifiedGitTargets: [],
        phaseEvidenceRefs: [],
        verifiedEvidenceRefs: [],
      });
      expect(failed.passed).toBe(false);
      expect(failed.warnings).toEqual(['SCOPED_SCOPE_ADVISORY: README.md, secrets/key.pem']);
      expect(failed.missingArtifactKeys).toEqual(['discoveredIssues']);
      expect(failed.violatedPaths).toEqual(['secrets/key.pem']);
      expect(failed.reasons).toContain('MISSING_SELECTED_REQUIREMENT');
      expect(failed.reasons).toContain('MISSING_REQUIRED_ARTIFACTS: discoveredIssues');
      expect(failed.reasons).toContain('MISSING_EVIDENCE_REFS');
      expect(failed.reasons).toContain(
        'MISSING_VERIFIED_EVIDENCE (accepted prefixes: process:<id>, check:<id>, requirement:<id>)',
      );
      expect(failed.reasons).toContain('DENIED_PATH_MUTATION: secrets/key.pem');
    });
  });

  describe('collectPhaseEvidence', () => {
    test('filters by phaseId, phaseStartedAt, and normalized activeRequirementId', () => {
      const turns = [
        makeTurn({
          turnNumber: 1,
          recordedAt: '2026-12-24T00:01:00.000Z',
          selectedRequirementId: 'REQ-1',
          evidenceRefs: ['old-ref'],
          verifiedEvidenceRefs: ['check:old'],
        }),
        makeTurn({
          turnNumber: 2,
          recordedAt: '2026-12-24T00:05:00.000Z',
          phaseId: 'other_phase',
          selectedRequirementId: 'REQ-1',
          evidenceRefs: ['other-phase-ref'],
        }),
        makeTurn({
          turnNumber: 3,
          recordedAt: '2026-12-24T00:06:00.000Z',
          selectedRequirementId: 'REQ-2',
          evidenceRefs: ['other-req-ref'],
        }),
        makeTurn({
          turnNumber: 4,
          recordedAt: '2026-12-24T00:07:00.000Z',
          selectedRequirementId: 'REQ-1',
          evidenceRefs: ['check:a', 'process:b'],
          verifiedEvidenceRefs: ['check:a'],
        }),
        makeTurn({
          turnNumber: 5,
          recordedAt: '2026-12-24T00:08:00.000Z',
          selectedRequirementId: 'REQ-1',
          evidenceRefs: ['check:a', 'requirement:REQ-1'],
          verifiedEvidenceRefs: ['check:a', 'requirement:REQ-1'],
        }),
      ];
      const collected = collectPhaseEvidence(turns, 'core_implementation', '2026-12-24T00:05:00.000Z', 'REQ-1');
      expect(collected).toEqual({
        phaseEvidenceRefs: ['check:a', 'process:b', 'requirement:REQ-1'],
        verifiedEvidenceRefs: ['check:a', 'requirement:REQ-1'],
      });
    });

    test('compares timestamps numerically across timezone offsets and rejects invalid dates', () => {
      const turns = [
        makeTurn({
          turnNumber: 1,
          // 08:59:59+09:00 == 23:59:59Z (before 00:00:00Z)
          recordedAt: '2026-12-24T08:59:59+09:00',
          selectedRequirementId: 'REQ-TZ',
          evidenceRefs: ['check:before-tz'],
          verifiedEvidenceRefs: ['check:before-tz'],
        }),
        makeTurn({
          turnNumber: 2,
          // 09:00:00+09:00 == 00:00:00Z (equal to start)
          recordedAt: '2026-12-24T09:00:00+09:00',
          selectedRequirementId: 'REQ-TZ',
          evidenceRefs: ['check:equal-tz'],
          verifiedEvidenceRefs: ['check:equal-tz'],
        }),
        makeTurn({
          turnNumber: 3,
          recordedAt: 'not-a-timestamp',
          selectedRequirementId: 'REQ-TZ',
          evidenceRefs: ['check:invalid-ts'],
          verifiedEvidenceRefs: ['check:invalid-ts'],
        }),
      ];
      expect(collectPhaseEvidence(turns, 'core_implementation', '2026-12-24T00:00:00.000Z', 'REQ-TZ')).toEqual({
        phaseEvidenceRefs: ['check:equal-tz'],
        verifiedEvidenceRefs: ['check:equal-tz'],
      });
      expect(collectPhaseEvidence(turns, 'core_implementation', 'invalid-start', 'REQ-TZ')).toEqual({
        phaseEvidenceRefs: [],
        verifiedEvidenceRefs: [],
      });
    });

    test('enforces commit SHA format guard even when repoRoot is provided', () => {
      const res = verifyEvidenceRefs(
        ['commit:HEAD', 'commit:main', 'commit:--verify', 'commit:abcdef123456'],
        process.cwd(),
      );
      expect(res.unverifiedRefs).toContain('commit:HEAD');
      expect(res.unverifiedRefs).toContain('commit:main');
      expect(res.unverifiedRefs).toContain('commit:--verify');
    });
  });
});
