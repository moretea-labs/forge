import type { FACADE_TOOLS } from '../../src/runtime/control-plane/facade/types';

/** Preferred ChatGPT-facing facade tools. Must stay small and stable. */
export const PREFERRED_FACADE_TOOL_NAMES = [
  'rh_access',
  'rh_status',
  'rh_inbox',
  'rh_context',
  'capability_execute',
] as const satisfies readonly (typeof FACADE_TOOLS)[number][];

/**
 * Bounded public tool surface for model routing, discovery, and connector freshness.
 * Atomic/internal handlers may remain registered behind these stable facades, but
 * tools/list must not publish them as additional top-level model choices.
 */
export const PREFERRED_CONTROLLER_TOOL_NAMES = [
  // Agent-direct path. Search uses execute_command. rh_* stays registered below
  // for frozen connectors and optional Requirement/Plan progress.
  'read_repository_file',
  'execute_command',

  // Repository selection / bootstrap.
  'repository_list',
  'repository_get',
  'repository_register',

  // Focused checks through Process Runtime.
  'run_check',

  // Protected Computer preparation/input and other plugin atomics stay behind
  // the stable plugin dispatcher instead of widening top-level discovery.

  // One typed plugin dispatcher. Plugin discovery/action schemas stay routed
  // through rh_context(capability_id=plugin.<plugin>.<action>) to avoid widening
  // the preferred list with every plugin atomic.
  'plugin_action_execute',

  // Managed Process Runtime lifecycle (attach / poll / cancel — never re-exec).
  // Host execution requires execute_command(scope=host) with explicit process:exec Grant.
  'process_get',
  'process_wait',
  'process_logs',
  'process_cancel',

  // Evidence reads remain explicit; approval/mutation atomics stay behind facades.
  'result_read',
  'result_search',

  // Optional progress overlay and frozen connector facades. Not the first tools.
  ...PREFERRED_FACADE_TOOL_NAMES,
] as const;
