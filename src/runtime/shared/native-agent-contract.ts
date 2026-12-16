import type { RoutableModelCandidate } from '../../../packages/kernel/models/api';

export const DIRECT_TOOL_NAMES = ['read_file', 'edit_file', 'run_command', 'run_test'] as const;
export type DirectToolName = (typeof DIRECT_TOOL_NAMES)[number];

export interface NativeToolResultRecord {
  receiptId?: string;
  stepIndex: number;
  toolName: DirectToolName;
  argsDigest: string;
  ok: boolean;
  outcome: 'succeeded' | 'failed' | 'unknown_effect';
  summary: string;
  content?: string;
  sha256?: string;
  exitCode?: number;
  output?: string;
  passed?: number;
  failed?: number;
  error?: string;
  recordedAt: string;
}

export interface NativeAgentBudgetState {
  maxSteps: number;
  maxTokens?: number;
  spentSteps: number;
  spentTokens: number;
}

export interface NativeProviderTurnResponse {
  kind: 'tool_call' | 'complete' | 'quota_exhausted';
  toolCall?: { name: DirectToolName; args: Record<string, unknown>; idempotencyKey?: string };
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  summary?: string;
  evidenceRef?: string;
}

export type NativeProviderTransport = (input: {
  provider: RoutableModelCandidate;
  credentialRef: string;
  stepIndex: number;
  runId: string;
  taskId: string;
  objective?: string;
  contextRefs: string[];
  completedTools: DirectToolName[];
  toolResults: NativeToolResultRecord[];
  lastToolResult?: NativeToolResultRecord;
  budgets: NativeAgentBudgetState;
  signal: AbortSignal;
}) => Promise<NativeProviderTurnResponse>;
