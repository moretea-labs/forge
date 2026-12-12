/**
 * Canonical cross-client Detailless product & projection contract (#743 / #649 / #651).
 *
 * Mobile-ready by construction: contains zero macOS, SwiftUI, localhost,
 * Keychain, or absolute host filesystem assumptions.
 */

export const CLIENT_PRIMARY_DESTINATIONS = ['bot', 'activity', 'project', 'inbox'] as const;
export type ClientPrimaryDestination = (typeof CLIENT_PRIMARY_DESTINATIONS)[number];

export const CLIENT_UTILITY_DESTINATIONS = ['settings'] as const;
export type ClientUtilityDestination = (typeof CLIENT_UTILITY_DESTINATIONS)[number];

export type DisclosureLevel =
  | 'L0_result'
  | 'L1_summary'
  | 'L2_plan'
  | 'L3_timeline'
  | 'L4_diagnostics';

export const DISCLOSURE_LEVEL_ORDER: readonly DisclosureLevel[] = [
  'L0_result',
  'L1_summary',
  'L2_plan',
  'L3_timeline',
  'L4_diagnostics',
] as const;

export type DetaillessTaskExecutionState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_decision'
  | 'blocked'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'idle_requirement'
  | 'unknown';

export interface DetaillessNavigationRef {
  taskRef: string;
  projectId?: string;
  requirementId?: string;
  activeRunId?: string;
}

export interface DetaillessResultSummary {
  headline: string;
  delivered: boolean;
  evidenceCount: number;
  artifactRefs: string[];
}

export interface DetaillessStageSummary {
  goal: string;
  currentStage: string;
  blocker?: string;
  nextDecision?: string;
}

export interface DetaillessPlanDisclosure {
  planId?: string;
  /** Model-authored Advanced Markdown plan with optional minimal display metadata (#723 / #649). */
  planMarkdown?: string;
  acceptanceSummary?: string;
  remainingWorkCount: number;
  blockingDependencyIds: string[];
}

export interface DetaillessTimelineEntry {
  timestamp: string;
  actor: 'bot' | 'autopilot' | 'runtime' | 'user';
  summary: string;
  runId?: string;
}

export interface DetaillessDiagnosticsDisclosure {
  runId?: string;
  processId?: string;
  routeProviderId?: string;
  routeModelId?: string;
  routePrecedence?: string;
  toolCalls: number;
  turns: number;
  logRefs: string[];
}

export interface DetaillessTaskProjection {
  schemaVersion: 1;
  taskRef: string;
  title: string;
  navigationRef: DetaillessNavigationRef;
  /** True when the underlying Requirement is open/active in canonical state. */
  requirementActive: boolean;
  /** True ONLY when an authorized Run/Process is actively executing right now. */
  actuallyRunning: boolean;
  executionState: DetaillessTaskExecutionState;
  authorizationScope?: string;
  disclosureLevel: DisclosureLevel;
  l0Result: DetaillessResultSummary;
  l1Summary?: DetaillessStageSummary;
  l2Plan?: DetaillessPlanDisclosure;
  l3Timeline?: DetaillessTimelineEntry[];
  l4Diagnostics?: DetaillessDiagnosticsDisclosure;
  updatedAt: string;
}

export interface DetaillessProjectProjection {
  schemaVersion: 1;
  projectId: string;
  displayName: string;
  activeRequirementCount: number;
  actuallyRunningCount: number;
  waitingDecisionCount: number;
  blockedCount: number;
  completedCount: number;
  taskRefs: string[];
  updatedAt: string;
}

export type DetaillessInboxCategory = 'delivery' | 'decision' | 'failure';

export interface DetaillessInboxItem {
  schemaVersion: 1;
  inboxId: string;
  dedupeKey: string;
  category: DetaillessInboxCategory;
  title: string;
  summary: string;
  navigationRef: DetaillessNavigationRef;
  actionRequired?: string;
  occurrenceCount: number;
  firstSeenAt: string;
  updatedAt: string;
}

export interface DetaillessBotDelegationReceipt {
  schemaVersion: 1;
  taskRef: string;
  goal: string;
  projectId?: string;
  projectAssignedByUser: boolean;
  selectedProviderId: string;
  selectedModelId: string;
  routePrecedence: string;
  selectionMode: 'strict_pin' | 'preference' | 'auto';
  survivesClientDisconnect: true;
  l1Summary: DetaillessStageSummary;
  createdAt: string;
}

export interface MobileBoundaryViolation {
  path: string;
  reason: string;
  sample: string;
}

const FORBIDDEN_MOBILE_BOUNDARY_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b/i, reason: 'hardcoded_loopback_host' },
  { pattern: /\/Users\/[^/\s]+/i, reason: 'mac_absolute_home_path' },
  { pattern: /\b(?:SwiftUI|NSWindow|AppKit|Keychain)\b/, reason: 'macos_platform_coupling' },
];

export function findMobileBoundaryViolations(
  value: unknown,
  path = '$',
): MobileBoundaryViolation[] {
  const violations: MobileBoundaryViolation[] = [];
  if (typeof value === 'string') {
    for (const rule of FORBIDDEN_MOBILE_BOUNDARY_PATTERNS) {
      if (rule.pattern.test(value)) {
        violations.push({ path, reason: rule.reason, sample: value.slice(0, 120) });
      }
    }
    return violations;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      violations.push(...findMobileBoundaryViolations(item, `${path}[${index}]`));
    });
    return violations;
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      violations.push(...findMobileBoundaryViolations(entry, `${path}.${key}`));
    }
  }
  return violations;
}

export function assertMobileReadyClientPayload(value: unknown): void {
  const violations = findMobileBoundaryViolations(value);
  if (violations.length > 0) {
    const summary = violations.map((v) => `${v.path}:${v.reason}`).join(', ');
    throw new Error(`CLIENT_MOBILE_BOUNDARY_VIOLATION: ${summary}`);
  }
}
