import {
  authorizeScopedAutopilot,
  executeScopedAutopilotTurn,
  resumeScopedAutopilot,
  startScopedAutopilot,
  type AutopilotScopeTarget,
} from '../autopilot/multi-scope';
import type { AutopilotPolicy } from '../autopilot/types';

export interface ComposerAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ComposerState {
  text: string;
  attachments: ComposerAttachment[];
  busy: boolean;
  error?: string;
  canSend: boolean;
  canStop: boolean;
}

export type ComposerAction =
  | { type: 'set_text'; text: string }
  | { type: 'add_attachment'; attachment: ComposerAttachment }
  | { type: 'remove_attachment'; id: string }
  | { type: 'submit'; hasShiftModifier?: boolean }
  | { type: 'stop' }
  | { type: 'set_busy'; busy: boolean }
  | { type: 'set_error'; error?: string }
  | { type: 'clear_sent' };

function computeComposerFlags(
  text: string,
  attachments: ComposerAttachment[],
  busy: boolean,
): Pick<ComposerState, 'canSend' | 'canStop'> {
  const hasPayload = text.trim().length > 0 || attachments.length > 0;
  return {
    canSend: !busy && hasPayload,
    canStop: busy,
  };
}

export function createComposerState(initialText = ''): ComposerState {
  return {
    text: initialText,
    attachments: [],
    busy: false,
    ...computeComposerFlags(initialText, [], false),
  };
}

export function reduceComposerState(
  state: ComposerState,
  action: ComposerAction,
): { state: ComposerState; effect?: 'send' | 'stop' | 'newline' } {
  switch (action.type) {
    case 'set_text': {
      const next: ComposerState = {
        ...state,
        text: action.text,
        error: undefined,
        ...computeComposerFlags(action.text, state.attachments, state.busy),
      };
      return { state: next };
    }
    case 'add_attachment': {
      const attachments = [...state.attachments, action.attachment];
      return {
        state: {
          ...state,
          attachments,
          error: undefined,
          ...computeComposerFlags(state.text, attachments, state.busy),
        },
      };
    }
    case 'remove_attachment': {
      const attachments = state.attachments.filter((item) => item.id !== action.id);
      return {
        state: {
          ...state,
          attachments,
          ...computeComposerFlags(state.text, attachments, state.busy),
        },
      };
    }
    case 'submit': {
      if (action.hasShiftModifier) {
        const text = `${state.text}\n`;
        return {
          state: {
            ...state,
            text,
            ...computeComposerFlags(text, state.attachments, state.busy),
          },
          effect: 'newline',
        };
      }
      if (!state.canSend) return { state };
      return {
        state: {
          ...state,
          busy: true,
          error: undefined,
          ...computeComposerFlags(state.text, state.attachments, true),
        },
        effect: 'send',
      };
    }
    case 'stop': {
      if (!state.canStop) return { state };
      return {
        state: {
          ...state,
          busy: false,
          ...computeComposerFlags(state.text, state.attachments, false),
        },
        effect: 'stop',
      };
    }
    case 'set_busy': {
      return {
        state: {
          ...state,
          busy: action.busy,
          ...computeComposerFlags(state.text, state.attachments, action.busy),
        },
      };
    }
    case 'set_error': {
      // Preserve text & attachments on error so the user never loses their draft
      return {
        state: {
          ...state,
          busy: false,
          error: action.error,
          ...computeComposerFlags(state.text, state.attachments, false),
        },
      };
    }
    case 'clear_sent': {
      return {
        state: createComposerState(''),
      };
    }
  }
}

export type MicrophonePermission = 'not_determined' | 'granted' | 'denied';
export type VoiceSessionStatus =
  | 'idle'
  | 'listening'
  | 'draft_ready'
  | 'interrupted'
  | 'cancelled'
  | 'permission_denied';

export interface VoiceInputState {
  permission: MicrophonePermission;
  locale: string;
  status: VoiceSessionStatus;
  editableTranscript: string;
  autoSend: false;
  canInvokeToolsAutonomously: false;
  accessibilityLabel: string;
}

export function createVoiceInputState(
  permission: MicrophonePermission = 'not_determined',
  locale = 'zh-CN',
): VoiceInputState {
  return {
    permission,
    locale,
    status: permission === 'denied' ? 'permission_denied' : 'idle',
    editableTranscript: '',
    autoSend: false,
    canInvokeToolsAutonomously: false,
    accessibilityLabel: `Voice input (${locale})`,
  };
}

export function transitionVoiceInput(
  state: VoiceInputState,
  event:
    | { type: 'start'; permission?: MicrophonePermission }
    | { type: 'transcript_chunk'; text: string }
    | { type: 'stop_to_draft' }
    | { type: 'interrupt' }
    | { type: 'cancel' }
    | { type: 'edit_draft'; text: string },
): VoiceInputState {
  const permission = event.type === 'start' && event.permission ? event.permission : state.permission;
  if (event.type === 'start') {
    if (permission !== 'granted') {
      return {
        ...state,
        permission,
        status: 'permission_denied',
        autoSend: false,
        canInvokeToolsAutonomously: false,
      };
    }
    return {
      ...state,
      permission,
      status: 'listening',
      autoSend: false,
      canInvokeToolsAutonomously: false,
    };
  }
  if (event.type === 'transcript_chunk') {
    if (state.status !== 'listening') return state;
    const editableTranscript = state.editableTranscript
      ? `${state.editableTranscript} ${event.text}`.trim()
      : event.text.trim();
    return {
      ...state,
      editableTranscript,
      autoSend: false,
      canInvokeToolsAutonomously: false,
    };
  }
  if (event.type === 'stop_to_draft') {
    return {
      ...state,
      status: 'draft_ready',
      autoSend: false,
      canInvokeToolsAutonomously: false,
    };
  }
  if (event.type === 'interrupt') {
    return {
      ...state,
      status: 'interrupted',
      autoSend: false,
      canInvokeToolsAutonomously: false,
    };
  }
  if (event.type === 'cancel') {
    return {
      ...state,
      status: 'cancelled',
      editableTranscript: '',
      autoSend: false,
      canInvokeToolsAutopilot: undefined,
      canInvokeToolsAutonomously: false,
    } as VoiceInputState;
  }
  return {
    ...state,
    editableTranscript: event.text,
    status: 'draft_ready',
    autoSend: false,
    canInvokeToolsAutonomously: false,
  };
}

export interface ExecutionApprovalRequest {
  controllerHome: string;
  target: AutopilotScopeTarget;
  expectedRequirementRevision: number;
  expectedPlanRevision?: number;
  modelAcceptedPlan: boolean;
  userConfirmedExecution: boolean;
  policy?: Partial<AutopilotPolicy>;
}

export function authorizeApprovedClientExecution(request: ExecutionApprovalRequest) {
  // Planning/refinement (modelAcceptedPlan) is never user execution authorization.
  if (!request.userConfirmedExecution) {
    throw new Error('USER_EXECUTION_APPROVAL_REQUIRED');
  }
  const actualReqRev =
    request.target.kind === 'project' ? request.target.projectRevision : request.target.requirementRevision;
  if (actualReqRev !== request.expectedRequirementRevision) {
    throw new Error('STALE_REVISION_APPROVAL_DENIED');
  }
  if (
    request.target.kind === 'plan' &&
    request.expectedPlanRevision !== undefined &&
    request.target.planRevision !== request.expectedPlanRevision
  ) {
    throw new Error('STALE_PLAN_REVISION_APPROVAL_DENIED');
  }
  authorizeScopedAutopilot({
    controllerHome: request.controllerHome,
    target: request.target,
    confirmAuthorization: true,
    policy: request.policy,
  });
  return startScopedAutopilot({
    controllerHome: request.controllerHome,
    target: request.target,
  });
}

export { executeScopedAutopilotTurn, resumeScopedAutopilot };
