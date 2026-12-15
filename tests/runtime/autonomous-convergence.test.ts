import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createRequirement,
  listActiveRootRequirements,
  readRequirement,
  resolveRequirementAncestry,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import { evaluateArchitectureWriteGuard } from '../../src/runtime/control-plane/facade/architecture-write-feedback';
import { applySessionlessMutationBatch } from '../../src/runtime/repositories/safe-patch';
import { assertArchitectureCommitAllowed } from '../../src/runtime/execution/thin-harness/fast-git-commit';
import {
  activateContextualFirstPartyKnowledge,
  buildMultiSignalRecallQuery,
  detectRepositoryTechStack,
} from '../../src/runtime/context/contextual-knowledge-activator';
import { classifyMemoryLayer } from '../../src/runtime/context/intent-context-resolver';
import { persistDirectControllerLearning } from '../../src/runtime/context/direct-controller-learning';
import { consolidateMemories } from '../../packages/kernel/cognition/application/consolidation-service';
import type { MemoryUnit } from '../../packages/kernel/cognition/api/index';
import {
  BASELINE_RANKING_WEIGHTS,
  buildDesensitizedRankingSample,
  desensitizeFeedbackText,
  evaluateShadowRanking,
  trainPairwiseRankingWeights,
} from '../../src/runtime/context/learning-ranking';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/api/index';
import { ensureProjectWorkspaceBinding } from '../../src/runtime/control-plane/workspace/workspace-store';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function initGitRepo(root: string): void {
  execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root, stdio: 'ignore' });
}

function writePolicy(root: string, maxLines = 20): void {
  const policyDir = path.join(root, 'scripts', 'testing');
  mkdirSync(policyDir, { recursive: true });
  writeFileSync(
    path.join(policyDir, 'architecture-fitness-policy.json'),
    JSON.stringify({
      schemaVersion: 'forge-architecture-fitness-policy/v1',
      trustedBaseRef: 'HEAD',
      sourceRoots: ['src', 'adapters'],
      supportedExtensions: ['.ts', '.tsx'],
      classifications: {
        excludedPatterns: [],
        testPatterns: ['tests/**'],
      },
      budgets: {
        default: {
          advisoryLines: Math.floor(maxLines / 2),
          maxLines,
          maxStatementsPerLine: 2.5,
          minStatementsForDensityCheck: 20,
        },
        roles: [],
      },
      forbiddenEdges: [
        {
          id: 'runtime-no-adapter-import',
          fromPrefix: 'src/runtime/',
          toPrefix: 'adapters/',
          description: 'Runtime modules must not import adapter modules.',
        },
      ],
      cycles: {
        blockNewFileCycles: true,
        blockWorsenedFileCycles: true,
        blockNewModuleCycles: true,
        blockWorsenedModuleCycles: true,
      },
      maxExclusionPatterns: 24,
      exceptions: [],
    }),
    'utf8',
  );
}

describe('Pillar 1: Root Requirement Management', () => {
  test('supports multi-root trees per project, project-less requirements, safe CAS reparenting, and live ancestry', () => {
    withTempDir('forge-p1-', (controllerHome) => {
      const instance = ensureForgeInstanceIdentity({ controllerHome });
      ensureProjectWorkspaceBinding({
        controllerHome,
        forgeInstanceId: instance.instanceId,
        repositoryId: 'repo_alpha',
        preferredProjectId: 'proj_alpha',
        displayName: 'Project Alpha',
      });
      const rootA = createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-ROOT-A',
          projectId: 'proj_alpha',
          title: 'Root Goal A',
          outcomeStatement: 'First independent root requirement in project alpha',
          isRoot: true,
        },
      );
      const rootB = createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-ROOT-B',
          projectId: 'proj_alpha',
          title: 'Root Goal B',
          outcomeStatement: 'Second independent root requirement in project alpha',
          isRoot: true,
        },
      );
      const projectless = createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-PROJECTLESS',
          title: 'Cross-cutting Goal',
          outcomeStatement: 'Project-less requirement',
          isRoot: true,
        },
      );

      expect(rootA.rootRequirementId).toBe('REQ-ROOT-A');
      expect(rootB.rootRequirementId).toBe('REQ-ROOT-B');
      expect(projectless.projectId).toBeUndefined();

      const child = createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-CHILD',
          projectId: 'proj_alpha',
          parentRequirementId: 'REQ-ROOT-A',
          title: 'Child Requirement',
          outcomeStatement: 'Child under Root A',
        },
      );
      const grandchild = createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-GRANDCHILD',
          projectId: 'proj_alpha',
          parentRequirementId: 'REQ-CHILD',
          title: 'Grandchild Requirement',
          outcomeStatement: 'Grandchild under Child',
        },
      );
      expect(grandchild.rootRequirementId).toBe('REQ-ROOT-A');

      // Reparenting without allowReparent must fail
      expect(() =>
        reviseRequirementSemantic(
          { controllerHome },
          'REQ-CHILD',
          {
            expectedRevision: child.revision ?? 1,
            parentRequirementId: 'REQ-ROOT-B',
          },
        ),
      ).toThrow();

      // Safe CAS reparenting with allowReparent atomically propagates rootRequirementId to descendants
      const moved = reviseRequirementSemantic(
        { controllerHome },
        'REQ-CHILD',
        {
          expectedRevision: child.revision ?? 1,
          parentRequirementId: 'REQ-ROOT-B',
          allowReparent: true,
        },
      );
      expect(moved.parentRequirementId).toBe('REQ-ROOT-B');
      expect(moved.rootRequirementId).toBe('REQ-ROOT-B');

      const updatedGrandchild = readRequirement({ controllerHome }, 'REQ-GRANDCHILD');
      expect(updatedGrandchild?.value.rootRequirementId).toBe('REQ-ROOT-B');

      const ancestry = resolveRequirementAncestry({ controllerHome }, 'REQ-GRANDCHILD');
      expect(ancestry?.rootRequirement.requirementId).toBe('REQ-ROOT-B');
      expect(ancestry?.ancestors.map((item) => item.requirementId)).toEqual(['REQ-ROOT-B', 'REQ-CHILD']);

      const roots = listActiveRootRequirements({ controllerHome }, { projectId: 'proj_alpha' });
      expect(roots.map((item) => item.requirementId).sort()).toEqual(['REQ-ROOT-A', 'REQ-ROOT-B']);
    });
  });
});

describe('Pillar 2: Mechanical Architecture Constraints', () => {
  test('blocks new over-limit files, legacy growth, forbidden edges, density evasion, policy tampering, and allows atomic extraction', () => {
    withTempDir('forge-p2-', (repoRoot) => {
      initGitRepo(repoRoot);
      writePolicy(repoRoot, 15);
      mkdirSync(path.join(repoRoot, 'src', 'runtime'), { recursive: true });
      mkdirSync(path.join(repoRoot, 'adapters'), { recursive: true });

      const legacyFile = path.join(repoRoot, 'src', 'runtime', 'legacy-giant.ts');
      const legacyLines = Array.from({ length: 25 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
      writeFileSync(legacyFile, legacyLines, 'utf8');
      writeFileSync(path.join(repoRoot, 'adapters', 'gateway.ts'), 'export const gw = 1;\n', 'utf8');

      execFileSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' });

      // 1. New over-limit file blocked pre-write by safe-patch
      const overLimitContent = Array.from({ length: 20 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n';
      const testRepo = {
        repoId: 'repo_p2_test',
        canonicalRoot: repoRoot,
        pathPolicy: { readGlobs: ['**'], writeGlobs: ['**'], denyGlobs: [] },
      } as unknown as Parameters<typeof applySessionlessMutationBatch>[0];
      const createRes = applySessionlessMutationBatch(testRepo, {
        operations: [{ type: 'create', path: 'src/runtime/too-big.ts', content: overLimitContent }],
      });
      expect(createRes.status).toBe('failed');
      expect(createRes.failures[0]?.code).toBe('ARCHITECTURE_VIOLATION');

      // 2. Legacy oversized file growth blocked
      const grownGuard = evaluateArchitectureWriteGuard(repoRoot, [
        { path: 'src/runtime/legacy-giant.ts', exists: true, content: legacyLines + 'export const extra = 1;\n' },
      ]);
      expect(grownGuard.allowed).toBe(false);
      expect(grownGuard.violations.some((v) => v.ruleId === 'arch.file-budget.ratchet-growth')).toBe(true);

      // 3. Forbidden dependency edge blocked
      const edgeGuard = evaluateArchitectureWriteGuard(repoRoot, [
        { path: 'src/runtime/bad-edge.ts', exists: true, content: "import { gw } from '../../adapters/gateway';\nexport const x = gw;\n" },
      ]);
      expect(edgeGuard.allowed).toBe(false);
      expect(edgeGuard.violations.some((v) => v.ruleId === 'arch.dependency.forbidden-edge')).toBe(true);

      // 4. Statement density evasion blocked
      const packedLine = Array.from({ length: 25 }, (_, i) => `const a${i} = ${i};`).join(' ');
      const densityGuard = evaluateArchitectureWriteGuard(repoRoot, [
        { path: 'src/runtime/packed.ts', exists: true, content: `${packedLine}\nexport const ok = 1;\n` },
      ]);
      expect(densityGuard.allowed).toBe(false);
      expect(densityGuard.violations.some((v) => v.ruleId === 'arch.file-budget.density-evasion')).toBe(true);

      // 5. Policy tampering in same change blocked
      const tamperGuard = evaluateArchitectureWriteGuard(repoRoot, [
        {
          path: 'scripts/testing/architecture-fitness-policy.json',
          exists: true,
          content: JSON.stringify({ version: 1, defaultMaxLines: 9999 }),
        },
        { path: 'src/runtime/too-big.ts', exists: true, content: overLimitContent },
      ]);
      expect(tamperGuard.allowed).toBe(false);
      expect(tamperGuard.violations.some((v) => v.ruleId === 'arch.policy.tampered-baseline')).toBe(true);

      // 6. Atomic multi-file extraction shrinking legacy file + clean helper succeeds
      const shrunkLegacy = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
      const extractedHelper = Array.from({ length: 10 }, (_, i) => `export const h${i} = ${i};`).join('\n') + '\n';
      const atomicGuard = evaluateArchitectureWriteGuard(repoRoot, [
        { path: 'src/runtime/legacy-giant.ts', exists: true, content: shrunkLegacy },
        { path: 'src/runtime/legacy-helper.ts', exists: true, content: extractedHelper },
      ]);
      expect(atomicGuard.allowed).toBe(true);

      // 7. Pre-commit guard blocks staged violation
      writeFileSync(path.join(repoRoot, 'src', 'runtime', 'staged-bad.ts'), overLimitContent, 'utf8');
      expect(() => assertArchitectureCommitAllowed(repoRoot, ['src/runtime/staged-bad.ts'])).toThrow(
        /ARCHITECTURE_GATE_BLOCKED/,
      );
    });
  });
});

describe('Pillar 3: Contextual Knowledge Activation', () => {
  test('activates built-in knowledge packs from multi-signal context on short queries and deduplicates per session', () => {
    withTempDir('forge-p3-', (repoRoot) => {
      writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: 'demo-ui', dependencies: { react: '^19.0.0', tailwindcss: '^4.0.0' } }),
        'utf8',
      );
      const stack = detectRepositoryTechStack(repoRoot);
      expect(stack).toContain('react');
      expect(stack).toContain('tailwind');

      const signals = {
        userQuery: '继续',
        techStack: stack,
        workingFiles: ['apps/desktop-native/src/DesignCard.tsx'],
        activeRootRequirements: [
          {
            requirementId: 'REQ-UI-1',
            title: 'UI Typography Spacing Surface Hierarchy',
            outcomeStatement: 'Deliver crisp macOS borderless UI layout and spacing',
          },
        ],
      };

      const query = buildMultiSignalRecallQuery(signals);
      expect(query).toContain('react');
      expect(query).toContain('DesignCard');

      const scope = { schemaVersion: 1 as const, kind: 'project' as const, id: 'proj_ui' };
      const first = activateContextualFirstPartyKnowledge({
        signals,
        scope,
        maxItems: 3,
      });
      expect(first.items.length).toBeGreaterThan(0);

      const sessionDelivered = new Set(first.items.map((item) => item.memoryId));
      const second = activateContextualFirstPartyKnowledge({
        signals: { ...signals, alreadyPresentedIds: sessionDelivered },
        scope,
        maxItems: 3,
      });
      expect(second.dedupedCount).toBeGreaterThanOrEqual(first.items.length);
      for (const item of second.items) {
        expect(sessionDelivered.has(item.memoryId)).toBe(false);
      }
    });
  });
});

describe('Pillar 4: Knowledge Governance & Continuous Self-Learning', () => {
  test('classifies memory vs knowledge layers using multi-signal metadata', () => {
    expect(classifyMemoryLayer('knowledge')).toBe('knowledge');
    expect(classifyMemoryLayer('controller', { facets: ['portability.portable'] })).toBe('knowledge');
    expect(classifyMemoryLayer('system', { facets: ['consolidated'] })).toBe('knowledge');
    expect(classifyMemoryLayer('controller', { scopeKind: 'workspace' })).toBe('knowledge');
    expect(classifyMemoryLayer('experience', { facets: ['outcome'] })).toBe('memory');
  });

  test('verifies authorized source/doc/requirement/user_correction evidence fail-closed in direct learning', () => {
    withTempDir('forge-p4-', (dir) => {
      const controllerHome = path.join(dir, 'home');
      const repoRoot = path.join(dir, 'repo');
      mkdirSync(controllerHome, { recursive: true });
      mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
      writeFileSync(path.join(repoRoot, 'docs', 'architecture.md'), '# Architecture\n', 'utf8');

      const instance = ensureForgeInstanceIdentity({ controllerHome });
      ensureProjectWorkspaceBinding({
        controllerHome,
        forgeInstanceId: instance.instanceId,
        repositoryId: 'repo_test',
        preferredProjectId: 'proj_test',
        displayName: 'Test Project',
      });
      createRequirement(
        { controllerHome },
        {
          requirementId: 'REQ-VERIFIED-1',
          projectId: 'proj_test',
          title: 'Verified Req',
          outcomeStatement: 'Verified requirement summary',
          isRoot: true,
        },
      );

      // Valid multi-source evidence refs succeed
      const okResult = persistDirectControllerLearning({
        controllerHome,
        repository: { repoId: 'repo_test', activeCheckoutId: 'checkout_test', canonicalRoot: repoRoot },
        principalId: 'principal_test',
        signals: [
          {
            scopeKind: 'project',
            kind: 'pattern',
            valence: 'positive',
            summary: 'Architecture doc verified pattern',
            concepts: ['architecture', 'docs'],
            facets: ['pattern'],
            admissionSource: 'explicit_human',
            portability: 'local',
            salience: 0.7,
            confidence: 0.85,
            utility: 0.8,
            evidenceRefs: [
              'doc:docs/architecture.md',
              'requirement:REQ-VERIFIED-1',
              'user_correction:corr_20261215',
            ],
            counterEvidenceRefs: [],
          },
        ],
      });
      expect(okResult.storedMemoryIds.length).toBe(1);

      // Unverified / path traversal evidence refs fail closed
      expect(() =>
        persistDirectControllerLearning({
          controllerHome,
          repository: { repoId: 'repo_test', activeCheckoutId: 'checkout_test', canonicalRoot: repoRoot },
          principalId: 'principal_test',
          signals: [
            {
              scopeKind: 'project',
              kind: 'pattern',
              valence: 'positive',
              summary: 'Fake ref attempt',
              concepts: ['security'],
              facets: ['pattern'],
              admissionSource: 'explicit_human',
              portability: 'local',
              salience: 0.5,
              confidence: 0.5,
              utility: 0.5,
              evidenceRefs: ['source:../etc/passwd'],
              counterEvidenceRefs: [],
            },
          ],
        }),
      ).toThrow(/COGNITION_DIRECT_LEARNING_EVIDENCE_UNAVAILABLE/);
    });
  });

  test('distinguishes independent corroboration from same-source derivation during consolidation', () => {
    const scope = { schemaVersion: 1 as const, kind: 'project' as const, id: 'proj_c' };
    const now = '2026-12-15T00:00:00.000Z';
    const baseUnit = (id: string, sourceId: string, evidenceRefs: string[]): MemoryUnit => ({
      schemaVersion: 1,
      id,
      revision: 1,
      scope,
      facets: ['pattern', 'valence.positive'],
      canonicalText: 'Always keep control plane thin and verify evidence fail-closed',
      concepts: ['control-plane', 'thin-architecture', 'fail-closed'],
      provenance: { sourceKind: 'controller', sourceId, recordedAt: now, evidenceRefs },
      confidence: 0.7,
      utility: 0.7,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });

    // Same evidence ref repeated across two entries must NOT boost confidence
    const sameEvidence = consolidateMemories(
      scope,
      [
        baseUnit('m1', 'src-a', ['doc:README.md']),
        baseUnit('m2', 'src-b', ['doc:README.md']),
      ],
      now,
    );
    expect(sameEvidence.candidates.length).toBe(1);
    expect(sameEvidence.candidates[0]!.memory.confidence).toBeCloseTo(0.7, 5);

    // Independent sourceIds AND independent evidenceRefs DO boost confidence
    const independent = consolidateMemories(
      scope,
      [
        baseUnit('m1', 'src-a', ['doc:README.md']),
        baseUnit('m2', 'src-b', ['commit:abcdef1']),
      ],
      now,
    );
    expect(independent.candidates.length).toBe(1);
    expect(independent.candidates[0]!.memory.confidence).toBeCloseTo(0.75, 5);
  });

  test('desensitizes ranking samples, trains pairwise weights, and enforces shadow replay gating', () => {
    expect(desensitizeFeedbackText('Check /Users/alice/secret/app.ts with token sk-1234567890abcdef')).not.toContain(
      '/Users/alice',
    );
    expect(desensitizeFeedbackText('Check /Users/alice/secret/app.ts with token sk-1234567890abcdef')).not.toContain(
      'sk-1234567890abcdef',
    );

    const samples = [];
    for (let i = 0; i < 16; i += 1) {
      samples.push(
        buildDesensitizedRankingSample({
          queryKey: `q_${i}`,
          memoryAddress: `mem_pos_${i}`,
          axis: 'association',
          useful: true,
          features: {
            lexicalOverlap: 0.2,
            scopeProximity: 0.9,
            freshness: 0.9,
            confidence: 0.9,
            utility: 0.95,
            positiveFeedbackRatio: 0.95,
            negativeFeedbackRatio: 0.0,
          },
        }),
      );
      samples.push(
        buildDesensitizedRankingSample({
          queryKey: `q_${i}`,
          memoryAddress: `mem_neg_${i}`,
          axis: 'association',
          useful: false,
          features: {
            lexicalOverlap: 0.85,
            scopeProximity: 0.3,
            freshness: 0.3,
            confidence: 0.4,
            utility: 0.2,
            positiveFeedbackRatio: 0.0,
            negativeFeedbackRatio: 0.9,
          },
        }),
      );
    }

    const trained = trainPairwiseRankingWeights(samples);
    expect(trained.positiveFeedbackRatio).toBeGreaterThan(BASELINE_RANKING_WEIGHTS.positiveFeedbackRatio);

    const evalSmall = evaluateShadowRanking({
      replaySamples: samples.slice(0, 4),
      candidateWeights: trained,
      minPairs: 12,
    });
    expect(evalSmall.recommendedMode).toBe('baseline');
  });
});
