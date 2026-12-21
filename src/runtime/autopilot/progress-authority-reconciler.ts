/**
 * Per-Project Progress Authority & Delivery Checklist Reconciler (#723 items 7 & 8).
 *
 * Resolves each project's authoritative progress source before deriving delivery context:
 * - Ledger-backed projects: Forge Requirement/Plan + project Markdown release/regression ledger
 * - Issue-tracked projects: GitHub Issues (#36/#37/#44) + acceptance matrix
 * - Default projects: Forge Requirement/Plan only
 *
 * Reconciles Markdown checklists and GitHub Issue trees into a single deterministic
 * FiniteDeliveryTarget without inventing completion percentages or trusting un-evidenced checkmarks.
 */

import type {
  DeliveryChecklistItem,
  DeliveryItemPriority,
  DeliveryItemStage,
  DeliveryTargetMode,
  FiniteDeliveryTarget,
  ProgressAuthorityKind,
  ProjectProgressAuthority,
} from './delivery-target-resolver';

export interface ResolveProgressAuthorityInput {
  projectId: string;
  anchorRef: string;
  explicitAuthorityKind?: ProgressAuthorityKind;
  ledgerPaths?: string[];
  issueRefs?: string[];
}

export function resolveProjectProgressAuthority(
  input: ResolveProgressAuthorityInput,
): ProjectProgressAuthority {
  const projectId = input.projectId.trim();
  const anchorRef = input.anchorRef.trim();
  if (!projectId) throw new Error('PROGRESS_AUTHORITY_PROJECT_ID_REQUIRED');
  if (!anchorRef) throw new Error('PROGRESS_AUTHORITY_ANCHOR_REF_REQUIRED');

  const ledgerPaths = (input.ledgerPaths ?? []).map((p) => p.trim()).filter(Boolean);
  const issueRefs = (input.issueRefs ?? []).map((r) => r.trim()).filter(Boolean);

  const authorityKind: ProgressAuthorityKind =
    input.explicitAuthorityKind ??
    (ledgerPaths.length > 0
      ? 'forge_requirement_and_markdown_ledger'
      : issueRefs.length > 0
        ? 'github_issues_and_matrix'
        : 'forge_requirement_only');

  return {
    projectId,
    authorityKind,
    anchorRef,
    ...(ledgerPaths.length > 0 ? { ledgerPaths } : {}),
    ...(issueRefs.length > 0 ? { issueRefs } : {}),
  };
}

export interface ReconcileMarkdownLedgerInput {
  markdown: string;
  sourcePath: string;
  defaultStage?: DeliveryItemStage;
}

const OUT_OF_SCOPE_HEADING_RE = /(?:out[\s_-]+of[\s_-]+scope|deferred|post[\s_-]+release|backlog|future)/i;
const CHECKBOX_LINE_RE = /^\s*-\s*\[([ xX])\]\s+(.+)$/;
const PRIORITY_RE = /\[(P[012])\]/i;
const EXPLICIT_ID_RE = /\[id:([a-zA-Z0-9._#/-]+)\]/i;
const ISSUE_NUM_RE = /\(#(\d+)\)/;
const BLOCKING_RE = /\[(?:BLOCKING|DEFECT|BLOCKER)\]|blocking\s+defect/i;
const OUT_OF_SCOPE_ITEM_RE = /\[OUT_OF_SCOPE\]/i;
const BLOCKED_REASON_RE = /\bblocked\s*:\s*([^|;]+)/i;
const EVIDENCE_RE = /\bevidence\s*:\s*([^|;]+)/i;

export function reconcileMarkdownLedgerItems(
  input: ReconcileMarkdownLedgerInput,
): DeliveryChecklistItem[] {
  const lines = input.markdown.split(/\r?\n/);
  const defaultStage: DeliveryItemStage = input.defaultStage ?? 'interaction_acceptance';
  const items: DeliveryChecklistItem[] = [];
  let sectionInScope = true;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const headingMatch = /^\s*#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      sectionInScope = !OUT_OF_SCOPE_HEADING_RE.test(headingMatch[1]!);
      continue;
    }

    const boxMatch = CHECKBOX_LINE_RE.exec(line);
    if (!boxMatch) continue;

    const checked = boxMatch[1]!.toLowerCase() === 'x';
    const rawBody = boxMatch[2]!.trim();

    const idMatch = EXPLICIT_ID_RE.exec(rawBody);
    const issueMatch = ISSUE_NUM_RE.exec(rawBody);
    const id = idMatch
      ? idMatch[1]!.trim()
      : issueMatch
        ? `issue-${issueMatch[1]!}`
        : `${input.sourcePath}#L${idx + 1}`;

    const priorityMatch = PRIORITY_RE.exec(rawBody);
    const priority = (priorityMatch ? priorityMatch[1]!.toUpperCase() : 'P1') as DeliveryItemPriority;

    const inScope = sectionInScope && !OUT_OF_SCOPE_ITEM_RE.test(rawBody);
    const isBlockingDefect = BLOCKING_RE.test(rawBody);

    const blockedMatch = BLOCKED_REASON_RE.exec(rawBody);
    const blockedReason = blockedMatch ? blockedMatch[1]!.trim() : undefined;

    const evidenceMatch = EVIDENCE_RE.exec(rawBody);
    const evidenceRefs = evidenceMatch
      ? evidenceMatch[1]!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const title = rawBody
      .replace(EXPLICIT_ID_RE, '')
      .replace(PRIORITY_RE, '')
      .replace(/\[(?:BLOCKING|DEFECT|BLOCKER|OUT_OF_SCOPE)\]/gi, '')
      .replace(BLOCKED_REASON_RE, '')
      .replace(EVIDENCE_RE, '')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const status: DeliveryChecklistItem['status'] = blockedReason
      ? 'blocked'
      : checked
        ? 'accepted'
        : 'remaining';

    items.push({
      id,
      title: title || id,
      priority,
      inScope,
      isBlockingDefect,
      stage: isBlockingDefect ? 'development' : defaultStage,
      status,
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : checked ? { evidenceRefs: [] } : {}),
      ...(blockedReason ? { blockedReason } : {}),
    });
  }

  return items;
}

export interface RawGitHubIssueRecord {
  number: number;
  title: string;
  state: 'open' | 'closed';
  labels?: string[];
  milestone?: string;
  inScope?: boolean;
  stage?: DeliveryItemStage;
  evidenceRefs?: string[];
  blockedReason?: string;
  activeOwnerRunId?: string;
  createdAt?: string;
}

export interface ReconcileGitHubIssueTreeInput {
  issues: readonly RawGitHubIssueRecord[];
  frozenMilestone?: string;
  frozenScopeLabels?: string[];
  defaultStage?: DeliveryItemStage;
}

export function reconcileGitHubIssueTreeItems(
  input: ReconcileGitHubIssueTreeInput,
): DeliveryChecklistItem[] {
  const defaultStage: DeliveryItemStage = input.defaultStage ?? 'interaction_acceptance';
  const frozenMilestone = input.frozenMilestone?.trim().toLowerCase();
  const frozenLabels = (input.frozenScopeLabels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);

  return input.issues.map((issue) => {
    const labelsLower = (issue.labels ?? []).map((l) => l.trim().toLowerCase());

    const priority: DeliveryItemPriority = labelsLower.includes('p0')
      ? 'P0'
      : labelsLower.includes('p1')
        ? 'P1'
        : 'P2';

    const isBlockingDefect =
      labelsLower.includes('blocking') ||
      labelsLower.includes('blocker') ||
      labelsLower.includes('release-blocker') ||
      (labelsLower.includes('bug') && priority === 'P0');

    let inScope: boolean;
    if (typeof issue.inScope === 'boolean') {
      inScope = issue.inScope;
    } else if (frozenMilestone || frozenLabels.length > 0) {
      const milestoneMatch = frozenMilestone ? issue.milestone?.trim().toLowerCase() === frozenMilestone : false;
      const labelMatch = frozenLabels.some((fl) => labelsLower.includes(fl));
      inScope = milestoneMatch || labelMatch;
    } else {
      inScope = !labelsLower.includes('out-of-scope') && !labelsLower.includes('deferred');
    }

    const isBlocked = Boolean(issue.blockedReason?.trim()) || labelsLower.includes('blocked');
    const status: DeliveryChecklistItem['status'] = isBlocked
      ? 'blocked'
      : issue.state === 'closed'
        ? 'accepted'
        : 'remaining';

    const evidenceRefs = (issue.evidenceRefs ?? []).map((r) => r.trim()).filter(Boolean);

    return {
      id: `gh-#${issue.number}`,
      title: issue.title.trim(),
      priority,
      inScope,
      isBlockingDefect,
      stage: issue.stage ?? (isBlockingDefect ? 'development' : defaultStage),
      status,
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : issue.state === 'closed' ? { evidenceRefs: [] } : {}),
      ...(issue.blockedReason?.trim() ? { blockedReason: issue.blockedReason.trim() } : {}),
      ...(issue.activeOwnerRunId?.trim() ? { activeOwnerRunId: issue.activeOwnerRunId.trim() } : {}),
      ...(issue.createdAt ? { createdAt: issue.createdAt } : {}),
    };
  });
}

export interface ReconcileFiniteDeliveryTargetInput {
  targetId: string;
  title: string;
  mode: DeliveryTargetMode;
  frozen: boolean;
  authorityInput: ResolveProgressAuthorityInput;
  requirementItems?: readonly DeliveryChecklistItem[];
  markdownLedgers?: readonly ReconcileMarkdownLedgerInput[];
  githubIssueTree?: ReconcileGitHubIssueTreeInput;
}

export function reconcileFiniteDeliveryTarget(
  input: ReconcileFiniteDeliveryTargetInput,
): FiniteDeliveryTarget {
  const authority = resolveProjectProgressAuthority(input.authorityInput);
  const byId = new Map<string, DeliveryChecklistItem>();

  const addItems = (list: readonly DeliveryChecklistItem[]) => {
    for (const item of list) {
      byId.set(item.id, item);
    }
  };

  if (input.requirementItems) addItems(input.requirementItems);
  for (const ledger of input.markdownLedgers ?? []) {
    addItems(reconcileMarkdownLedgerItems(ledger));
  }
  if (input.githubIssueTree) {
    addItems(reconcileGitHubIssueTreeItems(input.githubIssueTree));
  }

  const items = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));

  return {
    targetId: input.targetId.trim(),
    title: input.title.trim(),
    mode: input.mode,
    frozen: input.frozen,
    authority,
    items,
  };
}


export interface EphemeralPlanOutlineNode {
  anchor: string;
  title: string;
  depth: number;
  checked?: boolean;
  status?: string;
  detail?: string;
  ref?: string;
}

const OUTLINE_META_TAG_RE = /\s*\[(anchor|status|detail|ref):\s*([^\]]+)\]/gi;

/**
 * Parses model-authored Advanced Markdown into minimal display metadata nodes
 * without creating PlanStep/Task/Execution business entities (#723).
 * Status/detail/ref are model-reported presentation hints and never grant authority.
 */
export function parseEphemeralPlanOutline(markdown: string): EphemeralPlanOutlineNode[] {
  const lines = markdown.split(/\r?\n/);
  const nodes: EphemeralPlanOutlineNode[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const boxMatch = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    const bulletMatch = boxMatch ? null : /^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    const match = boxMatch ?? bulletMatch;
    if (!match) continue;

    const indent = match[1]!.length;
    const depth = Math.min(Math.floor(indent / 2), 4);
    const checked = boxMatch ? boxMatch[2]!.toLowerCase() === 'x' : undefined;
    let rawTitle = (boxMatch ? boxMatch[3]! : match[2]!).trim();

    let anchor: string | undefined;
    let status: string | undefined;
    let detail: string | undefined;
    let ref: string | undefined;

    OUTLINE_META_TAG_RE.lastIndex = 0;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = OUTLINE_META_TAG_RE.exec(rawTitle)) !== null) {
      const key = tagMatch[1]!.toLowerCase();
      const val = tagMatch[2]!.trim();
      if (!val) continue;
      if (key === 'anchor') anchor = val;
      else if (key === 'status') status = val;
      else if (key === 'detail') detail = val;
      else if (key === 'ref') ref = val;
    }

    const title = rawTitle.replace(OUTLINE_META_TAG_RE, '').trim();
    if (!title) continue;

    nodes.push({
      anchor: anchor ?? `L${idx + 1}`,
      title,
      depth,
      ...(checked !== undefined ? { checked } : {}),
      ...(status ? { status } : {}),
      ...(detail ? { detail } : {}),
      ...(ref ? { ref } : {}),
    });
  }
  return nodes;
}
