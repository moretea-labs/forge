import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import { listActiveRootRequirements } from '../control-plane/persistence/requirement-hierarchy';
import {
  readFirstPartyDesignKnowledge,
  readFirstPartyIosEngineeringKnowledge,
  type FirstPartyDesignKnowledge,
  type FirstPartyKnowledgeId,
} from './first-party-design-knowledge';
import type { BoundedContextItem } from './intent-context-resolver';

export interface WorkingContextSignals {
  projectDisplayName?: string;
  projectTags?: string[];
  techStack: string[];
  activeRootRequirements: Array<{ requirementId: string; title: string; outcomeStatement: string }>;
  workingFiles: string[];
  userQuery?: string;
  alreadyPresentedIds?: ReadonlySet<string>;
}

export interface FirstPartyKnowledgeUnit {
  unitId: string;
  packId: FirstPartyKnowledgeId;
  packVersion: string;
  digest: string;
  heading: string;
  granularity: 'principle' | 'pattern' | 'detail';
  text: string;
  tokens: Set<string>;
  sourceProvenance: string[];
}

export interface ContextualKnowledgeActivationResult {
  signals: {
    techStack: string[];
    activeRootRequirementIds: string[];
    workingFileCount: number;
    queryTokenCount: number;
  };
  items: BoundedContextItem[];
  dedupedCount: number;
  packStatuses: Array<{ id: FirstPartyKnowledgeId; status: FirstPartyDesignKnowledge['status']; reason?: string }>;
}

const TOKEN_RE = /[a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}/gi;

export function tokenizeSignals(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_RE) ?? [];
  const out: string[] = [];
  for (const token of matches) {
    out.push(token);
    // For longer CJK phrases, add 2-char bigrams so natural Chinese queries match pack headings cleanly.
    if (/^[\u4e00-\u9fff]{3,}$/.test(token)) {
      for (let i = 0; i < token.length - 1; i += 1) {
        out.push(token.slice(i, i + 2));
      }
    }
  }
  return out;
}

/**
 * Lightweight, read-only repository tech-stack detector from observable files.
 * Never hardcodes personal project names or fixed intent-to-skill routes.
 */
export function detectRepositoryTechStack(repoRoot: string | undefined, workingFiles: readonly string[] = []): string[] {
  const stack = new Set<string>();
  if (repoRoot && existsSync(repoRoot)) {
    try {
      const entries = readdirSync(repoRoot);
      const has = (name: string) => entries.includes(name);
      if (has('package.json') || has('tsconfig.json')) {
        stack.add('typescript');
        stack.add('node');
        if (has('package.json')) {
          try {
            const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
              dependencies?: Record<string, string>;
              devDependencies?: Record<string, string>;
            };
            const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
            if (deps.react || deps['react-dom'] || deps.next) {
              stack.add('react');
              stack.add('ui');
              stack.add('ux');
              stack.add('design');
            }
            if (deps.tailwindcss || deps['@tailwindcss/vite']) {
              stack.add('tailwind');
              stack.add('ui');
              stack.add('design');
            }
          } catch {
            // Ignore malformed package.json
          }
        }
      }
      if (has('Package.swift') || entries.some((e) => e.endsWith('.xcodeproj') || e.endsWith('.xcworkspace'))) {
        stack.add('swift');
        stack.add('swiftui');
        stack.add('ios');
        stack.add('xcode');
        stack.add('ui');
      }
      if (has('Cargo.toml')) stack.add('rust');
      if (has('pyproject.toml') || has('requirements.txt')) stack.add('python');
      if (has('apps') || has('ui') || has('components') || existsSync(join(repoRoot, 'apps/desktop-native'))) {
        stack.add('ui');
        stack.add('ux');
        stack.add('design');
        if (existsSync(join(repoRoot, 'apps/desktop-native'))) {
          stack.add('swift');
          stack.add('swiftui');
          stack.add('macos');
        }
      }
    } catch {
      // Unreadable root degrades cleanly to empty stack signals.
    }
  }
  for (const file of workingFiles) {
    const ext = extname(file).toLowerCase();
    if (ext === '.swift') {
      stack.add('swift');
      stack.add('swiftui');
      stack.add('ios');
      stack.add('ui');
    } else if (ext === '.tsx' || ext === '.css' || ext === '.scss') {
      stack.add('ui');
      stack.add('ux');
      stack.add('design');
      stack.add('typescript');
    } else if (ext === '.ts' || ext === '.mts') {
      stack.add('typescript');
    } else if (ext === '.rs') {
      stack.add('rust');
    }
    if (/(?:^|\/)(?:ui|views?|components?|design|styles?)\//i.test(file)) {
      stack.add('ui');
      stack.add('ux');
      stack.add('design');
    }
  }
  return [...stack].sort();
}

export function parseFirstPartyPackUnits(pack: FirstPartyDesignKnowledge): FirstPartyKnowledgeUnit[] {
  if (pack.status !== 'ready' || !pack.content || !pack.digest) return [];
  const lines = pack.content.split(/\r?\n/);
  const sections: Array<{ heading: string; level: number; body: string[] }> = [];
  let current: { heading: string; level: number; body: string[] } | undefined;

  for (const line of lines) {
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      if (current && current.body.join('\n').trim().length > 0) sections.push(current);
      current = { heading: headingMatch[2]!.trim(), level: headingMatch[1]!.length, body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current && current.body.join('\n').trim().length > 0) sections.push(current);

  const packVersion = pack.packVersion ?? 'v1';
  const digestShort = pack.digest.replace(/^sha256:/, '').slice(0, 12);
  const packTopicHints =
    pack.id === 'design-ui-ux'
      ? 'ui ux design layout visual swiftui component interaction 界面 设计 交互 视觉 布局'
      : 'ios ipados swift swiftui xcode simulator testflight signing apple 苹果 真机 模拟器';

  return sections.map((section, index) => {
    const rawBody = section.body.join('\n').trim();
    const text = `[${pack.id} | ${section.heading}]\n${rawBody}`.slice(0, 1400);
    const granularity: FirstPartyKnowledgeUnit['granularity'] =
      section.level <= 2 ? 'principle' : rawBody.length > 600 ? 'detail' : 'pattern';
    const tokens = new Set(tokenizeSignals(`${packTopicHints} ${section.heading} ${rawBody}`));
    return {
      unitId: `first-party:${pack.id}:${index + 1}@${digestShort}`,
      packId: pack.id,
      packVersion,
      digest: pack.digest!,
      heading: section.heading,
      granularity,
      text,
      tokens,
      sourceProvenance: pack.sourceProvenance ?? [],
    };
  });
}

/**
 * Build multi-signal working context from live Forge state (root requirements,
 * tech stack, working files, project tags, and optional user query).
 */
export function buildWorkingContextSignals(input: {
  controllerHome: string;
  repoId?: string;
  projectId?: string;
  projectDisplayName?: string;
  projectTags?: string[];
  repoRoot?: string;
  workingFiles?: string[];
  userQuery?: string;
  alreadyPresentedIds?: ReadonlySet<string>;
}): WorkingContextSignals {
  const workingFiles = (input.workingFiles ?? []).slice(0, 40);
  const techStack = detectRepositoryTechStack(input.repoRoot, workingFiles);
  const activeRootRequirements =
    input.repoId || input.projectId
      ? listActiveRootRequirements(
          { controllerHome: input.controllerHome },
          { repoId: input.repoId, projectId: input.projectId, limit: 6 },
        ).map((node) => ({
          requirementId: node.requirementId,
          title: node.title,
          outcomeStatement: node.outcomeStatement,
        }))
      : [];
  return {
    ...(input.projectDisplayName ? { projectDisplayName: input.projectDisplayName } : {}),
    ...(input.projectTags?.length ? { projectTags: input.projectTags } : {}),
    techStack,
    activeRootRequirements,
    workingFiles,
    ...(input.userQuery?.trim() ? { userQuery: input.userQuery.trim() } : {}),
    ...(input.alreadyPresentedIds ? { alreadyPresentedIds: input.alreadyPresentedIds } : {}),
  };
}

/**
 * Synthesize a rich multi-signal recall query so short or ambiguous user turns
 * (e.g. "继续" / "continue") still activate context from active root goals,
 * tech stack, and modified working objects.
 */
export function buildMultiSignalRecallQuery(signals: WorkingContextSignals): string {
  const parts: string[] = [];
  if (signals.userQuery) parts.push(signals.userQuery);
  if (signals.projectDisplayName) parts.push(signals.projectDisplayName);
  if (signals.projectTags?.length) parts.push(signals.projectTags.slice(0, 6).join(' '));
  if (signals.techStack.length) parts.push(signals.techStack.join(' '));
  for (const req of signals.activeRootRequirements.slice(0, 3)) {
    parts.push(`${req.title} ${req.outcomeStatement.slice(0, 160)}`);
  }
  if (signals.workingFiles.length) {
    parts.push(signals.workingFiles.slice(0, 8).join(' '));
  }
  return parts.join(' ').trim().slice(0, 1200);
}

/**
 * Activate relevant granular units from versioned first-party knowledge packs
 * based on continuous multi-signal relevance (no hardcoded intent/stage routing).
 */
export function activateContextualFirstPartyKnowledge(input: {
  signals: WorkingContextSignals;
  scope: ScopeRef;
  packageRoot?: string;
  maxItems?: number;
  maxBytes?: number;
}): ContextualKnowledgeActivationResult {
  const maxItems = Math.min(6, Math.max(1, Math.trunc(input.maxItems ?? 3)));
  const maxBytes = Math.min(12 * 1024, Math.max(1024, Math.trunc(input.maxBytes ?? 4 * 1024)));

  const packs = [
    readFirstPartyDesignKnowledge(input.packageRoot),
    readFirstPartyIosEngineeringKnowledge(input.packageRoot),
  ];
  const packStatuses = packs.map((p) => ({
    id: p.id,
    status: p.status,
    ...(p.reason ? { reason: p.reason } : {}),
  }));

  const queryTokens = new Set(tokenizeSignals(input.signals.userQuery ?? ''));
  const contextText = [
    input.signals.projectDisplayName ?? '',
    ...(input.signals.projectTags ?? []),
    ...input.signals.techStack,
    ...input.signals.activeRootRequirements.map((r) => `${r.title} ${r.outcomeStatement}`),
    ...input.signals.workingFiles,
  ].join(' ');
  const contextTokens = new Set(tokenizeSignals(contextText));
  const combinedTokens = new Set([...queryTokens, ...contextTokens]);

  const scored: Array<{ unit: FirstPartyKnowledgeUnit; score: number; matched: string[] }> = [];
  let dedupedCount = 0;

  for (const pack of packs) {
    for (const unit of parseFirstPartyPackUnits(pack)) {
      if (input.signals.alreadyPresentedIds?.has(unit.unitId)) {
        dedupedCount += 1;
        continue;
      }
      let score = 0;
      const matched: string[] = [];
      for (const token of combinedTokens) {
        if (!unit.tokens.has(token)) continue;
        const weight = queryTokens.has(token) ? 1.5 : 1.0;
        score += weight;
        if (matched.length < 8) matched.push(token);
      }
      if (score <= 0) continue;
      // Favor concise principle/pattern units slightly over dense detail units on tie.
      const granularityBonus = unit.granularity === 'principle' ? 0.35 : unit.granularity === 'pattern' ? 0.2 : 0;
      scored.push({ unit, score: Number((score + granularityBonus).toFixed(4)), matched });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.unit.unitId.localeCompare(b.unit.unitId));

  const items: BoundedContextItem[] = [];
  let bytes = 0;
  for (const entry of scored) {
    if (items.length >= maxItems) break;
    const itemBytes = Buffer.byteLength(entry.unit.text, 'utf8') + 160;
    if (items.length > 0 && bytes + itemBytes > maxBytes) break;
    bytes += itemBytes;
    items.push({
      memoryId: entry.unit.unitId,
      layer: 'knowledge',
      scope: { kind: input.scope.kind, id: input.scope.id },
      text: entry.unit.text,
      score: entry.score,
      revision: 1,
      concepts: [entry.unit.packId, entry.unit.granularity, ...entry.matched.slice(0, 4)],
      facets: ['first_party_knowledge', entry.unit.granularity],
      provenance: {
        sourceKind: 'knowledge',
        sourceId: `forge_first_party:${entry.unit.packId}@${entry.unit.packVersion}`,
        recordedAt: new Date(0).toISOString(),
        evidenceRefs: [entry.unit.digest, ...entry.unit.sourceProvenance.slice(0, 4)],
      },
      reasons: [
        {
          signal: 'lexical',
          score: entry.score,
          detail: `multi_signal_overlap:${entry.matched.join(',')}`,
        },
      ],
      activationPath: [`first_party:${entry.unit.packId}:${entry.unit.heading}`],
    });
  }

  return {
    signals: {
      techStack: input.signals.techStack,
      activeRootRequirementIds: input.signals.activeRootRequirements.map((r) => r.requirementId),
      workingFileCount: input.signals.workingFiles.length,
      queryTokenCount: queryTokens.size,
    },
    items,
    dedupedCount,
    packStatuses,
  };
}
