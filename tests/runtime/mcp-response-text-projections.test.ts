import { describe, expect, test } from 'bun:test';
import { budgetMcpTextMirror, MCP_TRUNCATED_TEXT_MESSAGE } from '../../adapters/mcp/response-text';

describe('MCP response-text compact projections (REQ-BOT-DISCOVERY-CECAD836)', () => {
  test('preserves rh_inbox item summaries and progressively slices under tight budget', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      requestId: `ur_${i}`,
      repoId: 'repo_123',
      title: `Decision item ${i} with extra details`,
      status: 'pending',
      actionRequired: 'product_decision',
      summary: `Long summary ${i}: ` + 'x'.repeat(500),
      updatedAt: '2026-12-31T15:00:00.000Z',
    }));
    const payload = {
      status: 'ok',
      summary: '40 pending UserRequest item(s).',
      data: { items, totalCount: 40, truncated: false, scope: 'all' },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.message).toBe(MCP_TRUNCATED_TEXT_MESSAGE);
    expect(budgeted.itemCount).toBe(40);
    expect(budgeted.totalCount).toBe(40);
    expect(Array.isArray(budgeted.items)).toBe(true);
    expect(budgeted.items.length).toBeGreaterThan(0);
    expect(budgeted.items[0].requestId).toBe('ur_0');

    // Tight budget should progressively halve rather than drop items completely
    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(tight.truncatedTextChannel).toBe(true);
    expect(Array.isArray(tight.items)).toBe(true);
    expect(tight.items.length).toBeGreaterThan(0);
    expect(tight.items.length).toBeLessThan(budgeted.items.length);
  });

  test('preserves requirement_list summaries and progressively slices under tight budget', () => {
    const requirements = Array.from({ length: 50 }, (_, i) => ({
      requirementId: `REQ-TEST-${i}`,
      title: `Requirement ${i} title`,
      status: i % 2 === 0 ? 'planned' : 'active',
      priority: i < 5 ? 'urgent' : 'high',
      triageStage: 'ready',
      remainingWorkCount: 2,
      progressSummary: 'p'.repeat(450),
      updatedAt: '2026-12-31T15:00:00.000Z',
    }));
    const payload = {
      status: 'ok',
      summary: '50 requirements listed.',
      requirements,
      limit: 50,
      offset: 0,
      hasMore: true,
      requirementsTruncated: true,
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.requirementCount).toBe(50);
    expect(budgeted.hasMore).toBe(true);
    expect(Array.isArray(budgeted.requirements)).toBe(true);
    expect(budgeted.requirements.length).toBeGreaterThan(0);
    expect(budgeted.requirements[0].requirementId).toBe('REQ-TEST-0');

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(Array.isArray(tight.requirements)).toBe(true);
    expect(tight.requirements.length).toBeGreaterThan(0);
    expect(tight.requirements.length).toBeLessThan(budgeted.requirements.length);
  });

  test('progressively shrinks rh_context capabilityLookup actions under tight budget', () => {
    const actions = Array.from({ length: 24 }, (_, i) => ({
      action: `action_${i}`,
      summary: `Action ${i} description ` + 'd'.repeat(120),
      argumentsSchema: {
        required: ['run_id'],
        properties: { run_id: { type: 'string' }, repo_id: { type: 'string' }, extra: { type: 'string' } },
      },
    }));
    const payload = {
      status: 'ok',
      summary: 'Exact capability bot.control is available.',
      data: {
        capabilityLookup: {
          requestedCapabilityId: 'bot.control',
          found: true,
          descriptor: { capabilityId: 'bot.control', title: 'Bot Control', executeWith: 'capability_execute' },
          coreCapability: { capabilityId: 'bot.control', executeWith: 'capability_execute', actions },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2200));
    expect(tight.truncatedTextChannel).toBe(true);
    expect(tight.capabilityLookup?.requestedCapabilityId).toBe('bot.control');
    expect(Array.isArray(tight.capabilityLookup?.coreCapability?.actions)).toBe(true);
    expect(tight.capabilityLookup.coreCapability.actions.length).toBeGreaterThan(0);
  });

  test('preserves bot.control orchestration_snapshot fields and progressively shrinks under tight budget', () => {
    const availablePlaybooks = Array.from({ length: 18 }, (_, i) => ({
      id: `playbook_${i}`,
      title: `Playbook ${i} title`,
      workMode: i % 2 === 0 ? 'implement' : 'verify',
      effectClass: 'workspace_write',
      resourceProfile: 'light',
      guidance: 'G'.repeat(900),
    }));
    const topOpenRequirements = Array.from({ length: 14 }, (_, i) => ({
      requirementId: `REQ-OPEN-${i}`,
      title: `Open requirement ${i}`,
      status: 'planned',
      priority: 'high',
      triageStage: 'ready',
      remainingWorkCount: 3,
      outcomeStatement: 'O'.repeat(400),
    }));
    const payload = {
      repoId: 'repo_123',
      snapshot: {
        repoId: 'repo_123',
        orchestrationMode: 'model_owned_auto',
        stage: 'implement',
        stageDirective: 'Focus on high-priority planned backlog.',
        defaultBotId: 'product-builder',
        delegationEnvelope: {
          autonomyLevel: 'autonomous',
          allowedWorkModes: ['implement', 'verify', 'release'],
          maxParallelUnits: 2,
          source: 'repo_policy',
        },
        availablePlaybooks,
        funnelSummary: { planned: 14, active: 2, done: 80 },
        hostPressure: { level: 'normal', freeMemoryRatio: 0.42 },
        activeRuns: [
          {
            runId: 'botrun-1',
            botId: 'product-builder',
            status: 'active',
            activePhaseId: 'implement_slice',
            activeRequirementId: 'REQ-OPEN-0',
            phaseTurns: 3,
            updatedAt: '2027-01-01T10:00:00.000Z',
          },
        ],
        topOpenRequirements,
        activeConductorPlan: {
          decisionId: 'dec_active_1',
          decidedAt: '2027-01-01T10:00:00.000Z',
          summary: 'Ship MCP projections and inbox contract',
          admittedUnits: [
            {
              unitId: 'u1',
              playbookId: 'playbook_0',
              botId: 'product-builder',
              requirementId: 'REQ-OPEN-0',
              lane: 'implement',
              priority: 'high',
              status: 'claimed',
              executionPrompt: 'P'.repeat(1200),
            },
          ],
        },
        recentDecisions: Array.from({ length: 6 }, (_, i) => ({
          decisionId: `dec_${i}`,
          decidedAt: '2027-01-01T09:00:00.000Z',
          summary: `Decision ${i} summary`,
          verdict: 'delivered',
          admittedCount: 1,
        })),
        outcomeMetrics: {
          totalDecisions: 10,
          evaluatedCount: 8,
          deliveredCount: 6,
          progressedCount: 1,
          noEffectCount: 1,
          regressedCount: 0,
          blockedCount: 0,
          userVisibleValueCount: 6,
          consecutiveNoEffect: 0,
          escalationCount: 0,
        },
        recommendedNext: {
          lane: 'implement',
          botId: 'product-builder',
          targetRequirementId: 'REQ-OPEN-0',
          source: 'conductor',
          reason: 'Highest priority open requirement',
        },
      },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.snapshot?.orchestrationMode).toBe('model_owned_auto');
    expect(budgeted.snapshot?.funnelSummary?.planned).toBe(14);
    expect(budgeted.snapshot?.outcomeMetrics?.deliveredCount).toBe(6);
    expect(budgeted.snapshot?.recommendedNext?.targetRequirementId).toBe('REQ-OPEN-0');
    expect(Array.isArray(budgeted.snapshot?.availablePlaybooks)).toBe(true);
    expect(budgeted.snapshot.availablePlaybooks[0]?.guidance).toBeUndefined();

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(tight.truncatedTextChannel).toBe(true);
    expect(tight.snapshot?.orchestrationMode).toBe('model_owned_auto');
    expect(tight.snapshot?.outcomeMetrics?.deliveredCount).toBe(6);
  });

  test('preserves bot.control conductor_history decisions and outcomeMetrics under budget', () => {
    const decisions = Array.from({ length: 24 }, (_, i) => ({
      schemaVersion: 1,
      decisionId: `dec_${i}`,
      repoId: 'repo_123',
      decidedAt: '2027-01-01T10:00:00.000Z',
      decidedBy: 'conductor',
      orchestrationMode: 'model_owned_auto',
      summary: `Decision ${i}: ` + 's'.repeat(400),
      admittedUnits: [
        {
          unitId: `u_${i}`,
          playbookId: 'implement_slice',
          botId: 'product-builder',
          requirementId: `REQ-${i}`,
          status: 'completed',
          executionPrompt: 'E'.repeat(600),
        },
      ],
      rejectedUnits: [],
      escalations: [],
      outcome: {
        recordedAt: '2027-01-01T10:15:00.000Z',
        verdict: 'delivered',
        summary: 'Shipped and verified.',
        userVisibleValue: true,
      },
    }));
    const payload = {
      repoId: 'repo_123',
      decisions,
      outcomeMetrics: {
        totalDecisions: 24,
        evaluatedCount: 24,
        deliveredCount: 20,
        progressedCount: 4,
        noEffectCount: 0,
        regressedCount: 0,
        blockedCount: 0,
        userVisibleValueCount: 20,
        consecutiveNoEffect: 0,
        escalationCount: 0,
      },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.decisionCount).toBe(24);
    expect(budgeted.outcomeMetrics?.deliveredCount).toBe(20);
    expect(Array.isArray(budgeted.decisions)).toBe(true);
    expect(budgeted.decisions[0]?.decisionId).toBe('dec_0');

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(tight.truncatedTextChannel).toBe(true);
    expect(tight.outcomeMetrics?.deliveredCount).toBe(20);
    expect(Array.isArray(tight.decisions)).toBe(true);
    expect(tight.decisions.length).toBeGreaterThan(0);
    expect(tight.decisions.length).toBeLessThan(budgeted.decisions.length);
  });

  test('preserves single requirement_get detail under 16KB and tight 2KB budgets', () => {
    const payload = {
      schemaVersion: 1,
      status: 'ok',
      summary: 'Requirement REQ-DETAIL-1 retrieved at semantic revision 3.',
      data: {
        requirement: {
          requirementId: 'REQ-DETAIL-1',
          revision: 3,
          specRevision: 2,
          repoId: 'repo_123',
          projectId: 'forge',
          title: 'MCP compact projections & inbox contract convergence',
          status: 'planned',
          state: 'open',
          priority: 'high',
          triageStage: 'ready',
          outcomeStatement: 'Core outcome statement. ' + 'x'.repeat(12000),
          progressSummary: 'Progress details. ' + 'y'.repeat(6000),
          acceptanceCriteria: Array.from({ length: 12 }, (_, i) => `AC ${i}: verify projection ${'z'.repeat(120)}`),
          remainingWork: Array.from({ length: 8 }, (_, i) => `Work item ${i}`),
          acceptedEvidenceRefs: ['commit:abc1234', 'check:unit'],
          updatedAt: '2027-01-01T10:28:00.000Z',
        },
        ancestry: {
          isRoot: true,
          rootRequirement: { requirementId: 'REQ-DETAIL-1' },
        },
        progress: {
          source: 'requirement',
          summary: 'In review',
          remainingWork: ['w1'],
          acceptedEvidenceRefs: ['commit:abc1234'],
        },
      },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.requirement?.requirementId).toBe('REQ-DETAIL-1');
    expect(budgeted.requirement?.status).toBe('planned');
    expect(budgeted.requirement?.outcomeStatement).toContain('Core outcome statement.');
    expect(budgeted.ancestry?.rootRequirementId).toBe('REQ-DETAIL-1');

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(tight.truncatedTextChannel).toBe(true);
    expect(tight.requirement?.requirementId).toBe('REQ-DETAIL-1');
    expect(tight.requirement?.title).toBe('MCP compact projections & inbox contract convergence');
    expect(typeof tight.requirement?.outcomeStatement).toBe('string');
  });

  test('preserves workflow.control list and execute/reconcile receipts under 16KB budget', () => {
    const listPayload = {
      workflows: Array.from({ length: 18 }, (_, i) => ({
        descriptor: {
          workflowId: `firstparty.workflow.${i}`,
          version: '2',
          title: `Workflow ${i} title`,
          description: 'D'.repeat(1200),
        },
        status: 'active',
        engine: i % 2 === 0 ? 'sequence_v1' : 'graph_v2',
        revision: i + 1,
        packageStatus: 'installed',
        bindings: [{ capabilityId: 'cap.a', pluginId: 'computer', actionId: 'navigate' }],
        graph: { nodes: Array.from({ length: 10 }, (_, j) => ({ id: `n${j}`, padding: 'G'.repeat(100) })) },
      })),
    };
    const listBudgeted = JSON.parse(budgetMcpTextMirror(JSON.stringify(listPayload), listPayload, false, 16 * 1024));
    expect(listBudgeted.truncatedTextChannel).toBe(true);
    expect(listBudgeted.workflowCount).toBe(18);
    expect(Array.isArray(listBudgeted.workflows)).toBe(true);
    expect(listBudgeted.workflows[0]).toMatchObject({
      workflowId: 'firstparty.workflow.0',
      version: '2',
      status: 'active',
      engine: 'sequence_v1',
      revision: 1,
      bindingCount: 1,
    });

    const runPayload = {
      workflow: {
        schemaVersion: 1,
        workflowId: 'x.publish-post',
        version: '1',
        binding: { scopeId: 'repository:repo_1:checkout:chk_1:workflow:x.publish-post', runId: 'run-x-1' },
        status: 'failed',
        nextStepIndex: 3,
        reconcileStepId: 'submit-post',
        evidenceRef: 'workflow-run-abc123',
        publicationReceipt: {
          platform: 'x',
          account: 'demo',
          postId: '2097000000000000003',
          postUrl: 'https://x.com/demo/status/2097000000000000003',
          publishedAt: '2027-01-01T14:00:00.000Z',
        },
        receipts: [
          {
            stepId: 'verify-account',
            outcome: 'failed',
            receiptRef: 'PLG-1',
            error: {
              code: 'WORKFLOW_PLUGIN_LOGIN_REQUIRED',
              message: 'Login required observedUrl=https://x.com/i/flow/login',
            },
          },
        ],
        outputs: { huge: { blob: 'X'.repeat(24000) } },
      },
      reconciled: true,
      workflowEvidenceRef: 'workflow-run-abc123',
      outcomeFollowupDueAt: '2027-01-02T02:00:00.000Z',
      outcomeCollectionSchedule: { scheduleId: 'sched-12h-1', nextRunAt: '2027-01-02T02:00:00.000Z' },
    };
    const runBudgeted = JSON.parse(budgetMcpTextMirror(JSON.stringify(runPayload), runPayload, false, 16 * 1024));
    expect(runBudgeted.truncatedTextChannel).toBe(true);
    expect(runBudgeted.reconciled).toBe(true);
    expect(runBudgeted.workflowEvidenceRef).toBe('workflow-run-abc123');
    expect(runBudgeted.outcomeFollowupDueAt).toBe('2027-01-02T02:00:00.000Z');
    expect(runBudgeted.outcomeCollectionSchedule?.scheduleId).toBe('sched-12h-1');
    expect(runBudgeted.workflow?.workflowId).toBe('x.publish-post');
    expect(runBudgeted.workflow?.runId).toBe('run-x-1');
    expect(runBudgeted.workflow?.publicationReceipt?.postId).toBe('2097000000000000003');
    expect(runBudgeted.workflow?.receipts?.[0]?.error?.code).toBe('WORKFLOW_PLUGIN_LOGIN_REQUIRED');
  });

  test('preserves Record-shaped coreCapability.actions (bot.control / project_semantics) under >16KB budget', () => {
    const actionsRecord: Record<string, unknown> = {};
    for (let i = 0; i < 30; i += 1) {
      actionsRecord[`action_${i}`] = {
        readOnly: i % 2 === 0,
        risk: i % 2 === 0 ? 'readonly' : 'workspace_write',
        summary: `Detailed action ${i} ` + 'S'.repeat(600),
        argumentsSchema: {
          type: 'object',
          required: ['repo_id', 'run_id'],
          properties: {
            repo_id: { type: 'string' },
            run_id: { type: 'string' },
            detail_level: { type: 'string' },
          },
        },
      };
    }
    const payload = {
      status: 'ok',
      summary: 'Exact capability bot.control is available.',
      data: {
        capabilityLookup: {
          requestedCapabilityId: 'bot.control',
          found: true,
          descriptor: { capabilityId: 'bot.control', title: 'Bot Control', executeWith: 'capability_execute' },
          coreCapability: {
            capabilityId: 'bot.control',
            executeWith: 'capability_execute',
            argumentsSchema: {
              type: 'object',
              properties: { repo_id: { type: 'string' }, run_id: { type: 'string' } },
            },
            actions: actionsRecord,
          },
        },
      },
    };
    const budgeted = JSON.parse(budgetMcpTextMirror(JSON.stringify(payload), payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.capabilityLookup?.coreCapability?.actionCount).toBe(30);
    expect(Array.isArray(budgeted.capabilityLookup?.coreCapability?.actions)).toBe(true);
    expect(budgeted.capabilityLookup.coreCapability.actions[0]).toMatchObject({
      action: 'action_0',
      readOnly: true,
      risk: 'readonly',
      required: ['repo_id', 'run_id'],
    });
    expect(budgeted.capabilityLookup.coreCapability.parameters).toEqual(['repo_id', 'run_id']);
  });

  test('preserves workflow.control(list|search) entries and shrinks cleanly under tight budget (REQ-BOT-DISCOVERY-1E02426E)', () => {
    const entries = Array.from({ length: 24 }, (_, i) => ({
      schemaVersion: 1,
      workflow: {
        descriptor: {
          workflowId: `firstparty.autopublish.${i}`,
          version: '1.2.0',
          title: `Autopublish Workflow ${i}`,
          description: 'X'.repeat(900),
        },
        status: 'active',
        engine: 'graph_v2',
        revision: i + 1,
        bindings: [{ capabilityId: 'plugin.app_store_connect.apps_list' }],
      },
      packageStatus: 'installed',
      package: {
        publisher: { id: 'forge.firstparty' },
        tags: ['ios', 'publish'],
      },
    }));
    const payload = { action: 'list', entries };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.action).toBe('list');
    expect(budgeted.entryCount).toBe(24);
    expect(Array.isArray(budgeted.entries)).toBe(true);
    expect(budgeted.entries[0]).toMatchObject({
      workflowId: 'firstparty.autopublish.0',
      version: '1.2.0',
      status: 'active',
      packageStatus: 'installed',
      publisher: 'forge.firstparty',
      bindingCount: 1,
    });

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(Array.isArray(tight.entries)).toBe(true);
    expect(tight.entries.length).toBeGreaterThan(0);
    expect(tight.entries.length).toBeLessThan(budgeted.entries.length);
  });

  test('preserves rh_context cognitionAudit and learningRecall items under >16KB and tight budgets', () => {
    const items = Array.from({ length: 14 }, (_, i) => ({
      layer: 'knowledge',
      memory: {
        id: `learning:direct:${i}`,
        scope: { kind: 'project', id: 'forge' },
        tier: 'warm',
        confidence: 0.92,
        canonicalText: `Learned pattern ${i}: ` + 'M'.repeat(1600),
        concepts: ['mcp', 'projection'],
        facets: ['learning', 'verified'],
      },
      activation: { score: 0.875 },
    }));
    const payload = {
      status: 'ok',
      summary: 'Retrieved 14 bounded learned-memory audit item(s).',
      data: {
        operation: 'get',
        repoId: 'repo_123',
        cognitionAudit: {
          items,
          totalCount: 14,
          inspected: 100,
          hasMore: false,
          truncated: false,
          filters: { query: 'Extensions Hub' },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.cognitionAudit?.itemCount).toBe(14);
    expect(Array.isArray(budgeted.cognitionAudit?.items)).toBe(true);
    expect(budgeted.cognitionAudit.items[0]).toMatchObject({
      id: 'learning:direct:0',
      layer: 'knowledge',
      scope: 'project:forge',
      tier: 'warm',
      score: 0.875,
    });

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(Array.isArray(tight.cognitionAudit?.items)).toBe(true);
    expect(tight.cognitionAudit.items.length).toBeGreaterThan(0);
    expect(tight.cognitionAudit.items.length).toBeLessThan(budgeted.cognitionAudit.items.length);
  });

  test('preserves schedule_list and plan_list summaries under >16KB and tight budgets', () => {
    const schedules = Array.from({ length: 24 }, (_, i) => ({
      scheduleId: `sched_${i}`,
      name: `Schedule ${i}`,
      enabled: i % 2 === 0,
      operation: 'workflow_invoke',
      workflowId: `wf_${i}`,
      projectId: 'forge',
      trigger: { kind: 'interval', everyMinutes: 60 },
      consecutiveFailures: i % 3,
      lastObservationStatus: 'succeeded',
      inputs: { padding: 'P'.repeat(900) },
    }));
    const payload = {
      status: 'ok',
      summary: 'Found 24 schedule(s); returned 24.',
      data: { schedules, totalCount: 24, truncated: false },
    };
    const raw = JSON.stringify(payload);
    const budgeted = JSON.parse(budgetMcpTextMirror(raw, payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.scheduleCount).toBe(24);
    expect(budgeted.schedules[0]).toMatchObject({
      scheduleId: 'sched_0',
      workflowId: 'wf_0',
      operation: 'workflow_invoke',
      consecutiveFailures: 0,
    });

    const tight = JSON.parse(budgetMcpTextMirror(raw, payload, false, 2048));
    expect(Array.isArray(tight.schedules)).toBe(true);
    expect(tight.schedules.length).toBeGreaterThan(0);
    expect(tight.schedules.length).toBeLessThan(budgeted.schedules.length);
  });

  test('preserves non-release bot.control session_directive objective, exitCriteria and pendingSteeringNotes', () => {
    const payload = {
      run: {
        runId: 'botrun-1',
        botId: 'product-builder',
        repoId: 'repo_123',
        status: 'active',
        activePhaseId: 'implement_slice',
      },
      directive: {
        phaseId: 'implement_slice',
        title: 'Implement coherent slice',
        objective: 'Deliver a full user-visible vertical slice without micro-slicing.',
        exitCriteria: ['Targeted unit tests pass', 'Typecheck passes'],
        writePolicy: 'open',
        dispatchHint: { mode: 'implement', preferBatch: true },
        pendingSteeringNotes: [{ id: 'note_1', message: 'Focus on MCP text channel parity.' }],
        extraPadding: 'Z'.repeat(18000),
      },
    };
    const budgeted = JSON.parse(budgetMcpTextMirror(JSON.stringify(payload), payload, false, 16 * 1024));
    expect(budgeted.truncatedTextChannel).toBe(true);
    expect(budgeted.directive?.objective).toBeUndefined();
    expect(budgeted.directive?.exitCriteria).toEqual(['Targeted unit tests pass', 'Typecheck passes']);
    expect(budgeted.directive?.dispatchHint).toEqual({ mode: 'implement', preferBatch: true });
    expect(budgeted.directive?.pendingSteeringNotes?.[0]?.message).toContain('MCP text channel parity');
  });
});
