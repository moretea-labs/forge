import type { EvidenceRef, FacadeDetailLevel, FacadeResult, FacadeStatus, SuggestedNextAction } from './types';
import { validateSuggestedNextActions } from './suggested-actions';

const PROJECT_SEMANTICS_CAPABILITY_ID = 'controller.project_semantics';

export interface BuildFacadeResultOptions<TData = Record<string, unknown>> {
  status?: FacadeStatus;
  summary: string;
  data: TData;
  evidenceRefs?: EvidenceRef[];
  warnings?: string[];
  suggestedNextActions?: SuggestedNextAction[];
  rawAvailable?: boolean;
  detailLevel?: FacadeDetailLevel;
  maxDepth?: number;
}

function projectModelFacingSuggestedAction(action: SuggestedNextAction): SuggestedNextAction {
  if (action.tool !== 'rh_project') return action;
  const payload = action.payload ?? {};
  const { repo_id, checkout_id, request_id, ...argumentsPayload } = payload;
  return {
    ...action,
    tool: 'capability_execute',
    operation: 'execute',
    payload: {
      capability_id: PROJECT_SEMANTICS_CAPABILITY_ID,
      action: action.operation,
      ...(typeof repo_id === 'string' ? { repo_id } : {}),
      ...(typeof checkout_id === 'string' ? { checkout_id } : {}),
      ...(typeof request_id === 'string' ? { request_id } : {}),
      arguments: argumentsPayload,
    },
  };
}

function boundText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}...`;
}

function boundRecord(value: unknown, depth = 0, maxDepth = 5): unknown {
  if (typeof value === 'string') return boundText(value, depth === 0 ? 4_000 : 1_000);
  if (!value || typeof value !== 'object') return value;
  if (depth >= maxDepth) return '[bounded-depth]';
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => boundRecord(entry, depth + 1, maxDepth));
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 80);
  return Object.fromEntries(entries.map(([key, entry]) => [key, boundRecord(entry, depth + 1, maxDepth)]));
}

export function buildFacadeResult<TData = Record<string, unknown>>(
  options: BuildFacadeResultOptions<TData>,
): FacadeResult<TData> {
  const suggestedNextActions = validateSuggestedNextActions(options.suggestedNextActions ?? []);
  const maxDepth =
    typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth) && options.maxDepth >= 1
      ? Math.floor(options.maxDepth)
      : 5;
  return {
    schemaVersion: 1,
    status: options.status ?? 'ok',
    summary: boundText(options.summary, 1_000),
    data: boundRecord(options.data, 0, maxDepth) as TData,
    evidenceRefs: options.evidenceRefs ?? [],
    warnings: options.warnings ?? [],
    suggestedNextActions: suggestedNextActions.actions.map(projectModelFacingSuggestedAction),
    rawAvailable: options.rawAvailable ?? false,
    detailLevel: options.detailLevel ?? 'summary',
  };
}
