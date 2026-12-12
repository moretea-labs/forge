import { AssistantPluginError } from '../errors';
import type { InteractionSessionRecord } from '../interaction-session';
import { BATCH_KINDS, MAX_BATCH_STEPS, type AgentDeviceBatchKind } from './agent-device-manifest';

export const SIMULATOR_PROVIDER = 'ios-simulator' as const;
export const DEVICE_PROVIDER = 'ios-device' as const;

export const SENSITIVE_SEMANTICS =
  /secure\s*text|securetextfield|password|passcode|verification|one[ -]?time|otp|2fa|密码|口令|验证码|校验码|短信码|生物识别|biometric|face\s?id|touch\s?id|支付|付款|购买|下单|提交订单|确认订单|结算|checkout|payment|purchase|confirm\s+order|bank|card|cvv|身份证/i;

export interface AgentDeviceBatchStep {
  kind: AgentDeviceBatchKind;
  input: Record<string, unknown>;
}

export interface PreparedAgentDeviceBatch {
  nativeSteps: Array<{ command: AgentDeviceBatchKind; input: Record<string, unknown> }>;
  redactions: string[];
}

export function requireString(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`, { retryable: false });
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function batchInput(value: unknown, index: number): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `steps[${index}].input must be an object.`, {
      retryable: false,
    });
  }
  return value as Record<string, unknown>;
}

function assertBatchKeys(
  input: Record<string, unknown>,
  allowed: string[],
  index: number,
  kind: AgentDeviceBatchKind,
): void {
  const unexpected = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `steps[${index}] ${kind} contains unsupported fields: ${unexpected.join(', ')}`,
      { retryable: false },
    );
  }
}

export function batchInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value)))
    : fallback;
}

function assertPhysicalBatchText(record: InteractionSessionRecord, values: Array<string | undefined>): void {
  if (record.provider !== DEVICE_PROVIDER) return;
  if (values.some((value) => value && SENSITIVE_SEMANTICS.test(value))) {
    throw new AssistantPluginError(
      'IOS_DEVICE_SENSITIVE_ACTION_BLOCKED',
      'Batch steps involving credentials, verification, biometrics, checkout, purchase or payment require human interaction.',
      { retryable: false },
    );
  }
}

function nativeBatchTarget(target: string): Record<string, unknown> {
  const ref = target.match(/^@?(e\d+(?:~s\d+)?)$/i)?.[1];
  return ref ? { kind: 'ref', ref } : { kind: 'selector', selector: target };
}

export function prepareAgentDeviceBatch(rawSteps: unknown, record: InteractionSessionRecord): PreparedAgentDeviceBatch {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_BATCH_STEPS) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `steps must contain between 1 and ${MAX_BATCH_STEPS} typed entries.`,
      { retryable: false },
    );
  }

  const nativeSteps: PreparedAgentDeviceBatch['nativeSteps'] = [];
  const redactions: string[] = [];
  rawSteps.forEach((rawStep, index) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `steps[${index}] must be an object.`, {
        retryable: false,
      });
    }
    const step = rawStep as Record<string, unknown>;
    const rawKind = requireString(step.kind, `steps[${index}].kind`);
    if (!BATCH_KINDS.includes(rawKind as AgentDeviceBatchKind)) {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported batch step kind: ${rawKind}`, {
        retryable: false,
      });
    }
    const kind = rawKind as AgentDeviceBatchKind;
    const input = batchInput(step.input ?? {}, index);
    let nativeInput: Record<string, unknown>;

    switch (kind) {
      case 'snapshot': {
        assertBatchKeys(
          input,
          ['interactive', 'raw', 'depth', 'scope', 'diff', 'force_full', 'timeout_ms'],
          index,
          kind,
        );
        const scope = optionalString(input.scope);
        nativeInput = {
          ...(input.interactive === true ? { interactive: true } : {}),
          ...(input.raw === true ? { raw: true } : {}),
          ...(input.diff === true ? { diff: true } : {}),
          ...(input.force_full === true ? { forceFull: true } : {}),
          ...(scope ? { scope } : {}),
          ...(typeof input.depth === 'number' ? { depth: batchInteger(input.depth, 8, 1, 20) } : {}),
          ...(typeof input.timeout_ms === 'number'
            ? { timeoutMs: batchInteger(input.timeout_ms, 15_000, 100, 60_000) }
            : {}),
        };
        break;
      }
      case 'press': {
        assertBatchKeys(input, ['target', 'x', 'y'], index, kind);
        const target = optionalString(input.target);
        const hasPoint = typeof input.x === 'number' && typeof input.y === 'number';
        if (!target && !hasPoint) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            `steps[${index}] press requires target or x/y.`,
            { retryable: false },
          );
        }
        assertPhysicalBatchText(record, [target]);
        nativeInput = target
          ? { target: nativeBatchTarget(target), settle: true }
          : {
              target: { kind: 'point', x: Number(input.x), y: Number(input.y) },
              settle: true,
            };
        break;
      }
      case 'fill': {
        assertBatchKeys(input, ['target', 'text', 'delay_ms'], index, kind);
        const target = requireString(input.target, `steps[${index}].input.target`);
        if (typeof input.text !== 'string') {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `steps[${index}] fill requires text.`, {
            retryable: false,
          });
        }
        const text = input.text;
        assertPhysicalBatchText(record, [target, text]);
        redactions.push(text);
        nativeInput = {
          target: nativeBatchTarget(target),
          text,
          settle: true,
          ...(typeof input.delay_ms === 'number' ? { delayMs: batchInteger(input.delay_ms, 0, 0, 5_000) } : {}),
        };
        break;
      }
      case 'scroll': {
        assertBatchKeys(input, ['direction', 'amount'], index, kind);
        const direction = requireString(input.direction, `steps[${index}].input.direction`);
        if (!['up', 'down', 'left', 'right', 'top', 'bottom'].includes(direction)) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            `Unsupported batch scroll direction: ${direction}`,
            { retryable: false },
          );
        }
        nativeInput = {
          direction,
          ...(typeof input.amount === 'number' ? { amount: batchInteger(input.amount, 1, 1, 100) } : {}),
        };
        break;
      }
      case 'keyboard': {
        assertBatchKeys(input, ['action'], index, kind);
        const action = requireString(input.action, `steps[${index}].input.action`);
        if (!['status', 'dismiss'].includes(action)) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported keyboard action: ${action}`, {
            retryable: false,
          });
        }
        nativeInput = { action };
        break;
      }
      case 'wait': {
        assertBatchKeys(input, ['wait_type', 'text', 'selector', 'duration_ms', 'quiet_ms', 'timeout_ms'], index, kind);
        const waitType = optionalString(input.wait_type) ?? 'stable';
        if (!['stable', 'text', 'selector', 'duration'].includes(waitType)) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported wait type: ${waitType}`, {
            retryable: false,
          });
        }
        const timeoutMs = batchInteger(input.timeout_ms, 15_000, 100, 60_000);
        if (waitType === 'text') {
          const text = requireString(input.text, `steps[${index}].input.text`);
          assertPhysicalBatchText(record, [text]);
          nativeInput = { kind: 'text', text, timeoutMs };
        } else if (waitType === 'selector') {
          const selector = requireString(input.selector, `steps[${index}].input.selector`);
          assertPhysicalBatchText(record, [selector]);
          nativeInput = { kind: 'selector', selector, timeoutMs };
        } else if (waitType === 'duration') {
          nativeInput = {
            kind: 'duration',
            durationMs: batchInteger(input.duration_ms, 500, 0, 60_000),
          };
        } else {
          nativeInput = {
            kind: 'stable',
            quietMs: batchInteger(input.quiet_ms, 500, 100, 5_000),
            timeoutMs,
          };
        }
        break;
      }
      case 'back': {
        assertBatchKeys(input, [], index, kind);
        nativeInput = {};
        break;
      }
    }
    nativeSteps.push({ command: kind, input: nativeInput });
  });

  return { nativeSteps, redactions };
}
