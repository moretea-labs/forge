import { performance } from 'perf_hooks';
import { AssistantPluginError } from '../errors';
import { interactionTargetIdentifiers, type InteractionSessionRecord } from '../interaction-session';
import type { AssistantPluginActionExecutionInput } from '../types';
import { JD_IOS_APP_ADAPTER, findSemanticNode, findSemanticRef, normalizedSemanticRef } from './app-adapters';
import {
  batchInteger,
  DEVICE_PROVIDER,
  optionalString,
  prepareAgentDeviceBatch,
  requireString,
  SENSITIVE_SEMANTICS,
  type AgentDeviceBatchStep,
} from './agent-device-batch';
import {
  bounded,
  capabilityProfile,
  redactExactText,
  selectTarget,
  type AgentDeviceEntry,
} from './agent-device-runtime';
import {
  boundedVisibleText,
  containsControlCharacter,
  failWorkflowSession,
  interactiveRef,
  isExactEvidenceWaitMiss,
  isStaleAccessibilityRefError,
  readAgentDeviceInteraction,
  recoverExactWaitEvidence,
  requireRecord,
  runSessionBatch,
  runSessionBatchAttempt,
  runSessionCommand,
  runSessionSnapshotAttempt,
} from './agent-device-sessions';

const JD_BUNDLE_ID = 'com.360buy.jdmobile';
const MAX_JD_QUERY_LENGTH = 120;

function validateJdQuery(value: unknown): string {
  const query = requireString(value, 'query');
  if (query.length > MAX_JD_QUERY_LENGTH || containsControlCharacter(query)) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `query must be at most ${MAX_JD_QUERY_LENGTH} printable characters.`,
      { retryable: false },
    );
  }
  if (SENSITIVE_SEMANTICS.test(query)) {
    throw new AssistantPluginError(
      'IOS_DEVICE_SENSITIVE_ACTION_BLOCKED',
      'JD search accepts product-information queries only; credentials, verification, checkout, purchase and payment semantics are blocked.',
      { retryable: false },
    );
  }
  return query;
}

function subActionInput(
  input: AssistantPluginActionExecutionInput,
  actionId: string,
  args: Record<string, unknown>,
): AssistantPluginActionExecutionInput {
  return { ...input, actionId, args, requestId: `${input.requestId}:${actionId}` };
}

interface JdSearchTargets {
  editableTarget?: string;
  entryTarget?: string;
  submitTarget?: string;
}

function discoverJdSearchTargets(snapshot: unknown, preferredTarget?: string): JdSearchTargets {
  const adapter = JD_IOS_APP_ADAPTER.search!;
  const preferredRef = normalizedSemanticRef(preferredTarget);
  const preferredNode = preferredRef
    ? findSemanticNode(snapshot, (node) => normalizedSemanticRef(node.ref) === preferredRef)
    : undefined;
  const editableTarget =
    preferredNode && adapter.isEditableSearchField(preferredNode)
      ? preferredRef
      : findSemanticRef(snapshot, adapter.isEditableSearchField);
  const entryTarget =
    preferredNode && adapter.isSearchEntry(preferredNode)
      ? preferredRef
      : findSemanticRef(snapshot, adapter.isSearchEntry);
  return {
    editableTarget,
    entryTarget,
    submitTarget: findSemanticRef(snapshot, adapter.isSubmit),
  };
}

export async function executeJdSearch(
  input: AssistantPluginActionExecutionInput,
  executeAction: (subInput: AssistantPluginActionExecutionInput) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const workflowStartedAt = performance.now();
  const timingsMs = {
    targetSelection: 0,
    open: 0,
    targetDiscovery: 0,
    navigation: 0,
    interactionAndEvidence: 0,
    screenshot: 0,
    close: 0,
    total: 0,
  };
  const targetSelectionStartedAt = performance.now();
  const query = validateJdQuery(input.args.query);
  const deviceSelector = requireString(input.args.device, 'device');
  const requestedInteractionId = optionalString(input.args.interaction_id);
  const keepSession =
    typeof input.args.keep_session === 'boolean' ? input.args.keep_session : Boolean(requestedInteractionId);
  const captureScreenshot =
    typeof input.args.capture_screenshot === 'boolean' ? input.args.capture_screenshot : !requestedInteractionId;
  let selected: AgentDeviceEntry;
  let interaction: InteractionSessionRecord | undefined;
  let sessionReused = false;
  let deviceInventoryRequests = 0;

  if (requestedInteractionId) {
    interaction = requireRecord(
      subActionInput(input, 'agent_device_jd_search', {
        interaction_id: requestedInteractionId,
      }),
    );
    if (interaction.provider !== DEVICE_PROVIDER || interaction.instructions !== JD_BUNDLE_ID) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'interaction_id must reference an active physical-iPhone JD session opened for com.360buy.jdmobile.',
        {
          retryable: false,
          details: {
            interactionId: interaction.interactionId,
            provider: interaction.provider,
            app: interaction.instructions,
          },
        },
      );
    }
    selected = {
      platform: 'ios',
      appleOs: 'ios',
      id: interaction.targetId,
      name: deviceSelector,
      kind: 'device',
      target: 'mobile',
      booted: true,
      aliases: interactionTargetIdentifiers(interaction),
    };
    sessionReused = true;
  } else {
    deviceInventoryRequests += 1;
    selected = selectTarget(input, deviceSelector);
    if (selected.kind !== 'device') {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'agent_device_jd_search requires one exact connected physical iPhone.',
        {
          retryable: false,
          details: { device: { id: selected.id, name: selected.name, kind: selected.kind } },
        },
      );
    }
  }
  timingsMs.targetSelection = performance.now() - targetSelectionStartedAt;

  if (!interaction) {
    const sharedArgs = {
      device: selected.name,
      team_id: optionalString(input.args.team_id),
      runner_bundle_id: optionalString(input.args.runner_bundle_id),
      developer_dir: optionalString(input.args.developer_dir),
    };
    const openStartedAt = performance.now();
    const opened = await executeAction(
      subActionInput(input, 'agent_device_open', {
        ...sharedArgs,
        app: JD_BUNDLE_ID,
        // Foreground an already-running app by default. Relaunch is opt-in because
        // it restarts app state and pays another cold-start/navigation cost.
        relaunch: input.args.relaunch === true,
      }),
    );
    interaction = opened.interaction as InteractionSessionRecord | undefined;
    timingsMs.open = performance.now() - openStartedAt;
  }
  if (!interaction) {
    throw new AssistantPluginError('AGENT_DEVICE_OPEN_FAILED', 'agent-device did not return an interaction for JD.', {
      retryable: false,
    });
  }
  const interactionId = interaction.interactionId;
  const record = requireRecord(subActionInput(input, 'agent_device_batch', { interaction_id: interactionId }));
  let finalSnapshot: Record<string, unknown> | undefined;
  let screenshot: Record<string, unknown> | undefined;
  const resultText = optionalString(input.args.result_text);
  const resultSelector = optionalString(input.args.result_selector);
  const exactResultWait = Boolean(resultText || resultSelector);
  const resultScope = optionalString(input.args.result_scope);
  const snapshotDepth = batchInteger(input.args.snapshot_depth, 20, 1, 20);
  let accessibilityEvidenceTier: 'exact_wait' | 'scoped_snapshot' | 'full_snapshot' = exactResultWait
    ? 'exact_wait'
    : resultScope
      ? 'scoped_snapshot'
      : 'full_snapshot';
  let initialAccessibilitySnapshot = false;
  let staleRefRecovery = false;
  let exactWaitFallback = false;
  let accessibilitySnapshotRequests = 0;
  let navigationSnapshotRequests = 0;
  let searchFlow: 'explicit_selector' | 'explicit_target' | 'direct_editable' | 'navigated_from_entry' =
    'direct_editable';
  let nativeBatchRequests = 0;
  let nativeBatchSteps = 0;
  let targetDiscoveryStartedAt = 0;
  let interactionStartedAt = 0;
  try {
    // Stable selectors can address an already-focused editable control without
    // a discovery round trip. Snapshot-scoped refs are always revalidated before
    // mutation because app foregrounding or a page transition may invalidate them.
    const explicitSelector = optionalString(input.args.search_selector);
    const explicitTarget = optionalString(input.args.search_target);
    let searchTarget = explicitSelector;
    let discoveredSubmitTarget: string | undefined;
    if (explicitSelector) searchFlow = 'explicit_selector';
    if (!searchTarget && explicitTarget && !normalizedSemanticRef(explicitTarget)) {
      searchTarget = explicitTarget;
      searchFlow = 'explicit_target';
    }

    targetDiscoveryStartedAt = performance.now();
    if (!searchTarget) {
      initialAccessibilitySnapshot = true;
      accessibilitySnapshotRequests += 1;
      const discovery = JD_IOS_APP_ADAPTER.search!.discovery;
      let initialSnapshot: Record<string, unknown>;
      try {
        initialSnapshot = await runSessionSnapshotAttempt(
          input,
          record,
          {
            interactiveOnly: discovery.interactiveOnly,
            raw: discovery.raw,
            depth: discovery.depth,
            scope: discovery.scope,
          },
          'AGENT_DEVICE_SNAPSHOT_FAILED',
          30_000,
        );
      } catch (error) {
        return failWorkflowSession(input, record, error, keepSession);
      }
      const initialTargets = discoverJdSearchTargets(initialSnapshot, explicitTarget);
      const initialEntryTarget =
        initialTargets.entryTarget ?? interactiveRef(initialSnapshot, /搜索|搜一搜|search|searchfield|请输入/i);
      searchTarget = initialTargets.editableTarget;
      discoveredSubmitTarget = initialTargets.submitTarget;

      if (!searchTarget && initialEntryTarget) {
        searchFlow = 'navigated_from_entry';
        timingsMs.targetDiscovery = performance.now() - targetDiscoveryStartedAt;
        const navigationStartedAt = performance.now();
        nativeBatchRequests += 1;
        nativeBatchSteps += 2;
        try {
          await runSessionBatchAttempt(
            input,
            record,
            prepareAgentDeviceBatch(
              [
                { kind: 'press', input: { target: initialEntryTarget } },
                { kind: 'wait', input: { wait_type: 'stable', quiet_ms: 500, timeout_ms: 10_000 } },
              ],
              record,
            ),
            20_000,
          );
        } catch (error) {
          return failWorkflowSession(input, record, error, keepSession);
        }

        // Never trust the provider's incremental diff as authorization for the
        // next mutation. A JD page transition has returned contradictory zero
        // diffs in production, so force one fresh tree and issue new refs.
        accessibilitySnapshotRequests += 1;
        navigationSnapshotRequests += 1;
        let searchPageSnapshot: Record<string, unknown>;
        try {
          searchPageSnapshot = await runSessionSnapshotAttempt(
            input,
            record,
            {
              interactiveOnly: discovery.interactiveOnly,
              raw: discovery.raw,
              depth: discovery.depth,
              scope: discovery.scope,
              forceFull: true,
            },
            'AGENT_DEVICE_SNAPSHOT_FAILED',
            45_000,
          );
        } catch (error) {
          return failWorkflowSession(input, record, error, keepSession);
        }
        const searchPageTargets = discoverJdSearchTargets(searchPageSnapshot);
        // Newer JD builds expose TextView/TextField; some versions expose a real
        // SearchField on the dedicated page. The latter is safe only after the
        // forced post-navigation snapshot.
        searchTarget =
          searchPageTargets.editableTarget ??
          searchPageTargets.entryTarget ??
          interactiveRef(searchPageSnapshot, /搜索|搜一搜|search|searchfield|请输入/i);
        discoveredSubmitTarget =
          searchPageTargets.submitTarget ?? interactiveRef(searchPageSnapshot, /^(搜索|搜一搜|search)$/i);
        timingsMs.navigation = performance.now() - navigationStartedAt;
      } else {
        searchFlow = 'direct_editable';
      }
    }
    if (!searchTarget) {
      throw new AssistantPluginError(
        'JD_SEARCH_FIELD_NOT_FOUND',
        'JD opened, but the App adapter could not find a bounded editable search field.',
        {
          retryable: false,
          details: {
            adapter: JD_IOS_APP_ADAPTER.id,
            snapshotPolicy: JD_IOS_APP_ADAPTER.search!.discovery,
            searchFlow,
            sessionRetained: keepSession,
          },
        },
      );
    }

    if (timingsMs.targetDiscovery === 0) {
      timingsMs.targetDiscovery = performance.now() - targetDiscoveryStartedAt;
    }
    interactionStartedAt = performance.now();
    const submitTarget =
      optionalString(input.args.submit_selector) ?? optionalString(input.args.submit_target) ?? discoveredSubmitTarget;
    const waitStep: AgentDeviceBatchStep = resultText
      ? { kind: 'wait', input: { wait_type: 'text', text: resultText, timeout_ms: 15_000 } }
      : resultSelector
        ? { kind: 'wait', input: { wait_type: 'selector', selector: resultSelector, timeout_ms: 15_000 } }
        : { kind: 'wait', input: { wait_type: 'stable', quiet_ms: 500, timeout_ms: 15_000 } };
    const evidenceSteps: AgentDeviceBatchStep[] = exactResultWait
      ? [waitStep]
      : [
          waitStep,
          {
            kind: 'snapshot',
            input: {
              interactive: true,
              depth: snapshotDepth,
              ...(resultScope ? { scope: resultScope } : {}),
            },
          },
        ];
    let fillStep: AgentDeviceBatchStep = {
      kind: 'fill',
      input: { target: searchTarget, text: query, delay_ms: 20 },
    };
    const cachedSearchRef = !optionalString(input.args.search_selector) && /^@e\d+(?:~s\d+)?$/.test(searchTarget);
    if (cachedSearchRef) {
      nativeBatchRequests += 1;
      nativeBatchSteps += 1;
      try {
        await runSessionBatchAttempt(input, record, prepareAgentDeviceBatch([fillStep], record), 20_000);
      } catch (error) {
        if (!isStaleAccessibilityRefError(error)) return failWorkflowSession(input, record, error, keepSession);
        staleRefRecovery = true;
        initialAccessibilitySnapshot = true;
        accessibilitySnapshotRequests += 1;
        let refreshedSnapshot: Record<string, unknown>;
        try {
          const discovery = JD_IOS_APP_ADAPTER.search!.discovery;
          refreshedSnapshot = await runSessionSnapshotAttempt(
            input,
            record,
            {
              interactiveOnly: discovery.interactiveOnly,
              raw: discovery.raw,
              depth: discovery.depth,
              scope: discovery.scope,
            },
            'AGENT_DEVICE_SNAPSHOT_FAILED',
            30_000,
          );
        } catch (snapshotError) {
          return failWorkflowSession(input, record, snapshotError, keepSession);
        }
        const refreshedTargets = discoverJdSearchTargets(refreshedSnapshot);
        const refreshedTarget =
          refreshedTargets.editableTarget ??
          refreshedTargets.entryTarget ??
          interactiveRef(refreshedSnapshot, /搜索|搜一搜|search|searchfield|请输入/i);
        if (!refreshedTarget) {
          return failWorkflowSession(
            input,
            record,
            new AssistantPluginError(
              'JD_SEARCH_FIELD_NOT_FOUND',
              'The cached JD search ref was stale and no replacement search field was found.',
              { retryable: false, details: { providerCode: 'ELEMENT_NOT_FOUND' } },
            ),
            keepSession,
          );
        }
        fillStep = { kind: 'fill', input: { target: refreshedTarget, text: query, delay_ms: 20 } };
        nativeBatchRequests += 1;
        nativeBatchSteps += 1;
        await runSessionBatch(input, record, prepareAgentDeviceBatch([fillStep], record), 20_000);
      }
    }
    const fallbackScope = resultScope ?? resultText ?? resultSelector;
    if (submitTarget) {
      nativeBatchRequests += 1;
      nativeBatchSteps += (cachedSearchRef ? 1 : 2) + evidenceSteps.length;
      const prepared = prepareAgentDeviceBatch(
        [...(cachedSearchRef ? [] : [fillStep]), { kind: 'press', input: { target: submitTarget } }, ...evidenceSteps],
        record,
      );
      if (exactResultWait) {
        try {
          finalSnapshot = await runSessionBatchAttempt(input, record, prepared, 30_000);
        } catch (error) {
          if (!isExactEvidenceWaitMiss(error)) {
            return failWorkflowSession(input, record, error, keepSession);
          }
          exactWaitFallback = true;
          const recovered = await recoverExactWaitEvidence(input, record, fallbackScope, snapshotDepth, keepSession);
          finalSnapshot = recovered.snapshot;
          accessibilityEvidenceTier = recovered.tier;
          accessibilitySnapshotRequests += recovered.snapshotRequests;
        }
      } else {
        finalSnapshot = await runSessionBatch(input, record, prepared, 30_000);
        accessibilitySnapshotRequests += 1;
      }
    } else {
      nativeBatchRequests += cachedSearchRef ? 1 : 2;
      nativeBatchSteps += (cachedSearchRef ? 0 : 1) + evidenceSteps.length;
      // The current batch schema supports only status/dismiss, so Return stays
      // a separate provider command, but only when the negotiated contract
      // explicitly advertises it.
      if (!capabilityProfile(input.repoRoot).keyboard.returnSupported) {
        return failWorkflowSession(
          input,
          record,
          new AssistantPluginError(
            'PLUGIN_ACTION_NOT_SUPPORTED',
            'The detected agent-device contract does not support keyboard Return.',
            { retryable: false, details: { providerCode: 'UNSUPPORTED_OPERATION' } },
          ),
          keepSession,
        );
      }
      if (!cachedSearchRef) await runSessionBatch(input, record, prepareAgentDeviceBatch([fillStep], record), 20_000);
      await runSessionCommand(input, record, ['keyboard', 'return'], 'JD_SEARCH_SUBMIT_FAILED');
      const prepared = prepareAgentDeviceBatch(evidenceSteps, record);
      if (exactResultWait) {
        try {
          finalSnapshot = await runSessionBatchAttempt(input, record, prepared, 30_000);
        } catch (error) {
          if (!isExactEvidenceWaitMiss(error)) {
            return failWorkflowSession(input, record, error, keepSession);
          }
          exactWaitFallback = true;
          const recovered = await recoverExactWaitEvidence(input, record, fallbackScope, snapshotDepth, keepSession);
          finalSnapshot = recovered.snapshot;
          accessibilityEvidenceTier = recovered.tier;
          accessibilitySnapshotRequests += recovered.snapshotRequests;
        }
      } else {
        finalSnapshot = await runSessionBatch(input, record, prepared, 30_000);
        accessibilitySnapshotRequests += 1;
      }
    }
    timingsMs.interactionAndEvidence = performance.now() - interactionStartedAt;
    if (captureScreenshot) {
      const screenshotStartedAt = performance.now();
      screenshot = await executeAction(
        subActionInput(input, 'agent_device_screenshot', {
          interaction_id: interactionId,
          label: 'jd-search-results',
          max_size: 1600,
        }),
      );
      timingsMs.screenshot = performance.now() - screenshotStartedAt;
    }
  } finally {
    if (!keepSession) {
      const closeStartedAt = performance.now();
      await executeAction(subActionInput(input, 'agent_device_close', { interaction_id: interactionId }));
      timingsMs.close = performance.now() - closeStartedAt;
    }
    timingsMs.total = performance.now() - workflowStartedAt;
  }
  return {
    provider: 'agent-device',
    workflow: 'jd_product_search',
    app: JD_BUNDLE_ID,
    device: selected,
    query: '<redacted>',
    runnerReadiness: sessionReused ? 'verified_by_active_session' : 'verified_by_open',
    executionPlan: {
      relaunch: input.args.relaunch === true,
      sessionReused,
      sessionKept: keepSession,
      screenshotCaptured: captureScreenshot,
      deviceInventoryRequests,
      nativeBatchRequests,
      nativeBatchSteps,
      exactResultWait,
      accessibilityEvidenceTier,
      initialAccessibilitySnapshot,
      staleRefRecovery,
      exactWaitFallback,
      accessibilitySnapshotRequests,
      navigationSnapshotRequests,
      searchFlow,
      fullAccessibilitySnapshot: accessibilityEvidenceTier === 'full_snapshot',
      resultScope: resultScope ?? null,
      snapshotDepth: accessibilityEvidenceTier === 'exact_wait' ? null : snapshotDepth,
      timingsMs: Object.fromEntries(
        Object.entries(timingsMs).map(([key, value]) => [key, Math.round(value * 100) / 100]),
      ),
    },
    visibleResultText: boundedVisibleText(finalSnapshot, query),
    result: bounded(redactExactText(finalSnapshot, query)),
    artifactCandidates: screenshot?.artifactCandidates,
    interaction: readAgentDeviceInteraction(input.repoRoot, interactionId),
    safety: {
      allowed: 'product_information_search',
      blocked: ['credentials', 'verification', 'biometrics', 'checkout', 'purchase', 'payment'],
    },
  };
}
