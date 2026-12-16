import type { AssistantPluginCapability, AssistantPluginPermissionScope } from './types';

export function browserPermissions(ready: boolean): AssistantPluginPermissionScope[] {
  return [
    {
      scope: 'browser.read',
      mode: 'read',
      description: 'Open pages, extract text, and capture screenshots.',
      granted: ready,
      required: true,
    },
    {
      scope: 'browser.interact',
      mode: 'write',
      description: 'Click, type, press keys, and wait on allowed browser pages after explicit authorization.',
      granted: ready,
      required: true,
    },
    {
      scope: 'browser.profile',
      mode: 'write',
      description: 'Persist the dedicated local browser profile, session metadata, and screenshots.',
      granted: ready,
      required: true,
    },
    {
      scope: 'browser.extensions',
      mode: 'write',
      description: 'List or load bounded unpacked extensions through the existing Browser provider control plane.',
      granted: ready,
      required: false,
    },
  ];
}

export function browserCapabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'browser-session',
      title: 'Browser Sessions',
      description: 'Create, list, reuse, and close persistent browser sessions.',
      scopes: ['browser.read', 'browser.profile'],
      actions: [
        'create_session',
        'list_sessions',
        'list_native_tabs',
        'reconcile_sessions',
        'close_session',
        'close_page',
        'clear_session',
      ],
    },
    {
      capabilityId: 'browser-human-handoff',
      title: 'Browser Human Handoff',
      description:
        'Present the persistent browser in the foreground, keep it open for manual verification, and resume safely.',
      scopes: ['browser.read', 'browser.profile'],
      actions: ['request_human_handoff', 'get_handoff_status', 'resolve_handoff'],
    },
    {
      capabilityId: 'browser-readonly',
      title: 'Read-only Browser',
      description: 'Navigate allowed pages, extract DOM/text, capture screenshots, and collect diagnostics.',
      scopes: ['browser.read', 'browser.profile'],
      actions: [
        'open_page',
        'navigate',
        'reload',
        'go_back',
        'wait_for_load_state',
        'get_text',
        'get_html',
        'query_selector',
        'query_all',
        'get_attribute',
        'list_frames',
        'verify_state',
        'reconcile_effect',
        'screenshot',
        'extract_links',
        'extract_tables',
        'extract_forms',
        'snapshot_interactive',
        'get_console_errors',
        'get_failed_requests',
      ],
    },
    {
      capabilityId: 'browser-extensions',
      title: 'Browser Extensions',
      description:
        'List or load unpacked extensions from policy-bounded local directories without exposing raw CDP methods.',
      scopes: ['browser.extensions', 'browser.profile'],
      actions: ['list_unpacked_extensions', 'install_unpacked_extension'],
    },
    {
      capabilityId: 'browser-interaction',
      title: 'Browser Interaction',
      description:
        'Perform explicit form and pointer interactions on HTTP(S) pages through the persistent Playwright profile.',
      scopes: ['browser.interact', 'browser.profile'],
      actions: [
        'activate_page',
        'click',
        'click_text',
        'double_click',
        'hover',
        'focus',
        'autofill_saved_password',
        'autofill_forge_vault_password',
        'type',
        'fill',
        'select_option',
        'check',
        'uncheck',
        'press',
        'keyboard_shortcut',
        'trusted_input',
        'solve_captcha',
        'dispatch_event',
        'wait_for_selector',
        'attach_local_file',
        'await_file_transfer',
      ],
    },
  ];
}
