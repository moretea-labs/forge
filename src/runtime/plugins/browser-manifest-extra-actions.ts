import type { AssistantPluginActionDescriptor } from './types';

type SchemaBuilder = (extra: Record<string, unknown>, required: string[]) => Record<string, unknown>;
type ResourceClaimList = Array<{ resource: 'remote' | 'provider-state'; mode: 'read' | 'write' | 'exclusive' }>;

export function browserExtraActions(deps: {
  interactSchema: SchemaBuilder;
  sessionTargetSchema: SchemaBuilder;
  readRemote: ResourceClaimList;
  writeRemote: ResourceClaimList;
}): AssistantPluginActionDescriptor[] {
  const { interactSchema, sessionTargetSchema, readRemote, writeRemote } = deps;
  return [
    {
      actionId: 'solve_captcha',
      title: 'Inspect and solve CAPTCHA',
      description:
        'Capture the current viewport, inspect any visible CAPTCHA challenge (image grid, text click, slider, or checkbox) using local vision, and optionally execute humanized trusted pointer actions.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['browser.interact', 'browser.profile'],
      resourceClaims: writeRemote,
      argumentsSchema: interactSchema(
        {
          execute: { type: 'boolean' },
          hint: { type: 'string', maxLength: 500 },
          max_clicks: { type: 'number', minimum: 1, maximum: 9 },
        },
        ['session_id'],
      ),
    },
    {
      actionId: 'dispatch_event',
      title: 'Dispatch DOM event',
      description:
        'Dispatch one named bubbling/composed DOM CustomEvent on an explicit selector after authorization. No arbitrary JavaScript payload is accepted.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['browser.interact', 'browser.profile'],
      resourceClaims: writeRemote,
      argumentsSchema: interactSchema(
        { selector: { type: 'string' }, event: { type: 'string', minLength: 1, maxLength: 64 } },
        ['selector', 'event'],
      ),
    },
    {
      actionId: 'wait_for_selector',
      title: 'Wait for selector',
      description: 'Wait for a selector state on an allowed page after authorization.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['browser.interact', 'browser.profile'],
      resourceClaims: readRemote,
      argumentsSchema: sessionTargetSchema(
        {
          selector: { type: 'string' },
          state: { type: 'string', enum: ['attached', 'detached', 'visible', 'hidden'] },
        },
        ['selector'],
      ),
    },
    {
      actionId: 'attach_local_file',
      title: 'Attach local file(s)',
      description:
        'Attach allowed local files to input[type=file]. Paths are repository-relative by default; optional target_key makes them relative to an existing caller-owned local-system read grant (e.g. Downloads). Does not drive a macOS Open Panel or submit the upload form.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['browser.interact', 'browser.profile'],
      resourceClaims: writeRemote,
      argumentsSchema: interactSchema(
        {
          selector: { type: 'string' },
          file_path: { type: 'string' },
          file_paths: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' } },
          target_key: { type: 'string' },
        },
        ['selector'],
      ),
    },
    {
      actionId: 'await_file_transfer',
      title: 'Await file transfer',
      description:
        'Capture a browser download into bounded artifact storage after authorization. Never auto-opens downloaded files.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 120_000,
      cancellable: true,
      idempotent: false,
      scopes: ['browser.interact', 'browser.profile'],
      resourceClaims: writeRemote,
      argumentsSchema: interactSchema({ selector: { type: 'string' }, suggested_name: { type: 'string' } }, [
        'selector',
      ]),
    },
    {
      actionId: 'close_page',
      title: 'Close session',
      description: 'Remove saved session metadata while keeping the persistent profile.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 15_000,
      cancellable: true,
      idempotent: true,
      scopes: ['browser.read', 'browser.profile'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { session_id: { type: 'string' } },
        required: ['session_id'],
        additionalProperties: false,
      },
    },
  ];
}
