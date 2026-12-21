import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONSOLE_I18N_MESSAGES,
  localizeConsolePayload,
  resolveConsoleLocale,
  resolveConsoleLocaleFromRequest,
  tConsole,
} from '../../src/cli/local-bridge/console-i18n';
import { mapHandoffCard, mapPluginCard, summarizeChangedFiles } from '../../src/cli/local-bridge/facade-api';

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
}

describe('console i18n catalog', () => {
  test('en and zh-Hans catalogs have full key parity, non-empty strings, and matching placeholders', () => {
    const enKeys = Object.keys(CONSOLE_I18N_MESSAGES.en).sort();
    const zhKeys = Object.keys(CONSOLE_I18N_MESSAGES['zh-Hans']).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of enKeys) {
      const enVal = CONSOLE_I18N_MESSAGES.en[key];
      const zhVal = CONSOLE_I18N_MESSAGES['zh-Hans'][key];
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(placeholders(zhVal)).toEqual(placeholders(enVal));
    }
  });

  test('every non-prefix static console/readiness key in src/cli/local-bridge exists in catalog', () => {
    const dir = join(import.meta.dir, '../../src/cli/local-bridge');
    const missing: string[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts') || file === 'console-i18n.ts') continue;
      const text = readFileSync(join(dir, file), 'utf8');
      for (const match of text.matchAll(/['"]((?:console|readiness)\.[a-zA-Z0-9_.-]+)['"]/g)) {
        const key = match[1];
        if (key.startsWith('console.handoff.decision.') && key.split('.').length === 4) continue;
        if (!(key in CONSOLE_I18N_MESSAGES.en)) missing.push(`${file}:${key}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test('tConsole resolves locales, interpolates params, and falls back to English/fallback safely', () => {
    expect(resolveConsoleLocale('zh-CN')).toBe('zh-Hans');
    expect(resolveConsoleLocale('en-US')).toBe('en');
    expect(resolveConsoleLocale(undefined)).toBe('en');

    const diff = summarizeChangedFiles(['A src/a.ts', 'M src/b.ts', 'D src/c.ts'])!;
    expect(tConsole(diff.summaryLabelKey!, diff.summaryLabelParams, 'en')).toBe('3 files (M 1 · A 1 · D 1)');
    expect(tConsole(diff.summaryLabelKey!, diff.summaryLabelParams, 'zh-Hans')).toBe(
      '共 3 个文件（修改 1 · 新增 1 · 删除 1）',
    );

    const card = mapHandoffCard({
      id: 'h1',
      title: 'Approve',
      reason: 'policy',
      summary: 'Run',
      blockingDecision: 'Approve?',
      recommendedDecision: 'Review',
      recommendedContinuationPrompt: 'Continue',
      recommendedPrompt: 'Continue',
      severity: 'blocked',
      status: 'pending',
      creationReason: 'destructive_action_requires_confirmation',
      currentState: { statusSummary: 'Blocked' },
      evidenceRefs: [],
      suggestedNextActions: [],
    } as never);
    expect(tConsole(card.decision.typeLabelKey!, undefined, 'en')).toBe('High-risk approval');
    expect(tConsole(card.decision.typeLabelKey!, undefined, 'zh-Hans')).toBe('高风险操作审批');

    const plugin = mapPluginCard({
      pluginId: 'github',
      displayName: 'GitHub',
      provider: 'github',
      enabled: true,
      health: { ready: true, state: 'ok', errors: [], warnings: [] },
      lifecycle: { state: 'active' },
      capabilities: [],
      actions: [{ actionId: 'list', title: 'List', risk: 'readonly', confirmation: 'none', readOnly: true }],
    } as never);
    expect(tConsole(plugin.descriptionKey!, plugin.descriptionParams, 'en')).toBe('1 actions · github');
    expect(tConsole('console.unknown.missing', undefined, 'zh-Hans', 'Fallback')).toBe('Fallback');
  });

  test('resolveConsoleLocaleFromRequest prioritizes query lang over Accept-Language', () => {
    expect(resolveConsoleLocaleFromRequest({ queryLang: 'zh-Hans', acceptLanguage: 'en-US,en;q=0.9' })).toBe('zh-Hans');
    expect(resolveConsoleLocaleFromRequest({ queryLang: 'en', acceptLanguage: 'zh-CN,zh;q=0.9' })).toBe('en');
    expect(resolveConsoleLocaleFromRequest({ acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' })).toBe('zh-Hans');
    expect(resolveConsoleLocaleFromRequest({ acceptLanguage: 'fr-FR,fr;q=0.9' })).toBe('en');
    expect(resolveConsoleLocaleFromRequest({})).toBe('en');
  });

  test('localizeConsolePayload renders *Key/*Params and nextActionKeys without mutating raw keys', () => {
    const plugin = mapPluginCard({
      pluginId: 'github',
      displayName: 'GitHub',
      provider: 'github',
      enabled: true,
      health: { ready: true, state: 'ok', errors: [], warnings: [] },
      lifecycle: { state: 'active' },
      capabilities: [],
      actions: [{ actionId: 'list', title: 'List', risk: 'readonly', confirmation: 'none', readOnly: true }],
    } as never);
    const original = {
      plugin,
      nextActionKeys: ['console.handoff.decision.approval_destructive.typeLabel'],
      nextActions: ['Original fallback'],
    };

    const zh = localizeConsolePayload(original, 'zh-Hans');
    expect(zh.plugin.description).toBe('1 个可用动作 · github');
    expect(zh.plugin.descriptionKey).toBe(plugin.descriptionKey);
    expect(zh.plugin.descriptionParams).toEqual(plugin.descriptionParams);
    expect(zh.nextActions).toEqual(['高风险操作审批']);
    expect(original.nextActions).toEqual(['Original fallback']);

    const en = localizeConsolePayload(original, 'en');
    expect(en.plugin.description).toBe('1 actions · github');
    expect(en.nextActions).toEqual(['High-risk approval']);
  });

  test('localizeConsolePayload maps statusKey to statusLabel and covers repository ready status', () => {
    const repoCard = { status: 'ready', statusLabel: '就绪', statusKey: 'console.repository.status.ready' };
    expect(localizeConsolePayload(repoCard, 'en').statusLabel).toBe('Ready');
    expect(localizeConsolePayload(repoCard, 'zh-Hans').statusLabel).toBe('就绪');

    const pluginCard = {
      status: 'authorization_required',
      statusLabel: '待授权',
      statusKey: 'console.plugin.status.authorization_required',
      description: '3 个可用动作',
      descriptionKey: 'console.plugin.actionCount',
      descriptionParams: { count: 3, provider: 'github' },
    };
    const enPlugin = localizeConsolePayload(pluginCard, 'en');
    expect(enPlugin.statusLabel).toBe('Auth required');
    expect(enPlugin.description).toBe('3 actions · github');
    const zhPlugin = localizeConsolePayload(pluginCard, 'zh-Hans');
    expect(zhPlugin.statusLabel).toBe('待授权');
    expect(zhPlugin.description).toBe('3 个可用动作 · github');
  });
});
