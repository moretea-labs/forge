import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveComponent, suggestPrivateComponent, type ComponentGapInput } from '../../src/runtime/extensions';

const fixture: ComponentGapInput = {
  messageId: 'message:bot-42',
  blockIndex: 2,
  componentId: 'custom-summary',
  props: { 'customer-private-field': 'private value https://example.com/private' },
  catalogState: 'no-match',
};

const homes: string[] = [];
function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'forge-component-gap-'));
  homes.push(h);
  return h;
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe('private component suggestion', () => {
  test('routes back to the exact origin and never stores or copies payload data', () => {
    const h = home();
    const suggestion = suggestPrivateComponent(fixture, h);
    expect(suggestion).toMatchObject({
      origin: { messageId: 'message:bot-42', blockIndex: 2 },
      componentId: 'custom-summary',
      action: 'prepare-private-component',
      consentRequired: true,
      syntheticPreview: { kind: 'synthetic' },
    });
    expect(JSON.stringify(suggestion)).not.toMatch(/customer-private-field|private value|https:/);
    expect(readdirSync(h)).toEqual([]);
  });

  test('does not prompt again after dismissal or without a definitive catalog miss', () => {
    const h = home();
    for (const patch of [{ dismissed: true }, { catalogState: 'match' }, { catalogState: 'unverified' }] as const) {
      expect(suggestPrivateComponent({ ...fixture, ...patch }, h)).toBeUndefined();
    }
  });

  test('suppresses duplicate suggestions for enabled, disabled, and restart-staged components', () => {
    const h = home();
    for (const [idx, enabled, tier] of [
      [0, true, 'tier1_hot'],
      [1, false, 'tier1_hot'],
      [2, true, 'tier2_restart'],
    ] as const) {
      const componentId = 'custom-' + idx;
      saveComponent(
        {
          schemaVersion: 1,
          kind: 'component',
          id: componentId,
          version: 1,
          enabled,
          tier,
          title: 'Fixture',
          description: '',
          renderer: 'declarative_json',
          triggerHints: [],
          propsSchema: {},
          styleTokens: {},
          template: '{}',
          updatedAt: '2026-12-13T03:00:00Z',
        },
        h,
      );
      expect(suggestPrivateComponent({ ...fixture, componentId }, h)).toBeUndefined();
    }
  });

  test('ignores invalid origins, unsafe component ids, and non-object or empty payload', () => {
    const h = home();
    for (const patch of [
      { messageId: '../foreign' },
      { blockIndex: -1 },
      { componentId: '../foreign' },
      { props: [] },
      { props: {} },
      { props: 'text' },
      { props: new Date() },
    ]) {
      expect(suggestPrivateComponent({ ...fixture, ...patch }, h)).toBeUndefined();
    }
  });

  test('never evaluates payload accessors when preparing a synthetic example', () => {
    const h = home();
    const props = {
      get unsafe() {
        throw new Error('preview must not read the property');
      },
    };
    expect(suggestPrivateComponent({ ...fixture, props }, h)?.syntheticPreview.kind).toBe('synthetic');
  });
});

test('existing catalog read returns an optional metadata-only projection, without changing the full catalog', () => {
  const h = home();
  const componentPreviewRequest = {
    messageId: fixture.messageId,
    blockIndex: fixture.blockIndex,
    componentId: fixture.componentId,
    structuredBlockKind: 'forge-component-object',
    props: { unsafe: 'never echoed' },
  };
  const read = (args: Record<string, unknown>) =>
    JSON.parse((executeControllerExtensionsAction(h, 'catalog', args).content[0] as { text: string }).text);
  const suggested = read({ componentPreviewRequest });
  expect(suggested.componentSuggestion.origin).toEqual({
    messageId: fixture.messageId,
    blockIndex: fixture.blockIndex,
  });
  expect(JSON.stringify(suggested)).not.toContain('never echoed');
  expect(read({ componentPreviewRequest: { ...componentPreviewRequest, structuredBlockKind: 'plaintext' } })).toEqual({
    componentSuggestion: null,
  });
  expect(read({ componentPreviewRequest: { ...componentPreviewRequest, componentId: 'declarative_json' } })).toEqual({
    componentSuggestion: null,
  });
  expect(readdirSync(h)).toEqual([]);
  expect(read({}).components).toEqual([]);
});
