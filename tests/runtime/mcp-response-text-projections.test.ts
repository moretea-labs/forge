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
});
