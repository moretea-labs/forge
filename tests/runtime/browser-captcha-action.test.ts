import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCodexExecEnv,
  handleCaptchaAction,
  setCaptchaVisionAnalyzerForTests,
} from '../../src/runtime/plugins/browser-actions/captcha';
import type { BrowserActionContext, PageLike } from '../../src/runtime/plugins/browser-actions/types';
import { normalizeConfig } from '../../src/runtime/plugins/browser-config-policy';

const dirs: string[] = [];

afterEach(() => {
  setCaptchaVisionAnalyzerForTests(undefined);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createContext(
  args: Record<string, unknown>,
  options?: {
    provider?: 'macos-apple-events' | 'playwright';
    viewport?: { width: number; height: number };
  },
) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'forge-captcha-test-'));
  dirs.push(repoRoot);
  const trustedCalls: Array<Record<string, unknown>> = [];
  const viewport = options?.viewport ?? { width: 1470, height: 728 };
  const provider = options?.provider ?? 'macos-apple-events';

  const page: PageLike = {
    goto: async () => undefined,
    title: async () => 'QQ登录',
    url: () => 'https://graph.qq.com/connect/',
    evaluate: async <T>(): Promise<T> => ({ viewportMetricsVersion: 1, viewport }) as T,
    screenshot: async () => Buffer.from('png'),
    click: async () => undefined,
    fill: async () => undefined,
    press: async () => undefined,
    waitForSelector: async () => undefined,
    trustedInput: async (input) => {
      trustedCalls.push(input as unknown as Record<string, unknown>);
    },
  };

  const ctx: BrowserActionContext = {
    input: {
      repoId: 'repo_test',
      pluginId: 'browser',
      requestId: 'req_test',
      origin: 'mcp' as unknown as BrowserActionContext['input']['origin'],
      repoRoot,
      controllerHome: repoRoot,
      actionId: 'solve_captcha',
      args: { session_id: 'browser_test_session', ...args },
      timeoutMs: 30_000,
    },
    current: normalizeConfig({ enabled: true }),
    deps: {
      delay: async () => undefined,
      finalizeInteractiveAction: (async (
        _repoRoot: string,
        _current: unknown,
        _page: PageLike,
        _target: unknown,
        _connection: unknown,
        _actionId: string,
        summary: string,
        extra?: Record<string, unknown>,
      ) => ({ summary, ...(extra ?? {}) })) as BrowserActionContext['deps']['finalizeInteractiveAction'],
      resolveActionTarget: () => ({
        sessionId: 'browser_test_session',
        url: 'https://graph.qq.com/connect/',
        existingSession: {
          sessionId: 'browser_test_session',
          url: 'https://graph.qq.com/connect/',
          title: 'QQ登录',
          updatedAt: '2026-12-16T12:00:00.000Z',
          provider,
        },
      }),
      screenshotFilePath: (root: string, prefix: string, sessionId: string) => join(root, `${prefix}-${sessionId}.png`),
      withPage: (async (
        _actionId: string,
        _repoRoot: string,
        _current: unknown,
        _target: unknown,
        _args: Record<string, unknown>,
        fn: (page: PageLike, diagnostics: never, connection: unknown) => Promise<Record<string, unknown>>,
      ) =>
        await fn(page, {} as never, {
          provider,
          mode: 'attach_preferred',
          profileMode: 'custom',
          profileDir: null,
          effectiveUrl: 'https://graph.qq.com/connect/',
          attempts: [],
        })) as BrowserActionContext['deps']['withPage'],
    } as unknown as BrowserActionContext['deps'],
  };

  return { ctx, trustedCalls };
}

describe('solve_captcha browser action', () => {
  test('returns detected=false without trustedInput when no CAPTCHA is visible', async () => {
    setCaptchaVisionAnalyzerForTests(async () => ({
      detected: false,
      kind: 'none',
      instruction: '',
      clicks: [],
      drag: null,
    }));
    const { ctx, trustedCalls } = createContext({});
    const result = await handleCaptchaAction(ctx);
    expect(result).toMatchObject({
      detected: false,
      kind: 'none',
      executed: false,
      completedActions: [],
    });
    expect(trustedCalls).toHaveLength(0);
  });

  test('executes humanized move + click for image_grid and respects max_clicks', async () => {
    setCaptchaVisionAnalyzerForTests(async () => ({
      detected: true,
      kind: 'image_grid',
      instruction: '请点击所有粉色杯子',
      clicks: [
        { x: 640, y: 420, label: 'tile_1' },
        { x: 760, y: 420, label: 'tile_2' },
        { x: 790, y: 580, label: 'confirm' },
      ],
      drag: null,
    }));
    const { ctx, trustedCalls } = createContext({ max_clicks: 2 });
    const result = await handleCaptchaAction(ctx);
    expect(result).toMatchObject({
      detected: true,
      kind: 'image_grid',
      instruction: '请点击所有粉色杯子',
      executed: true,
      plannedClicks: [
        { x: 640, y: 420, label: 'tile_1' },
        { x: 760, y: 420, label: 'tile_2' },
      ],
      completedActions: [
        { kind: 'click', x: 640, y: 420, label: 'tile_1' },
        { kind: 'click', x: 760, y: 420, label: 'tile_2' },
      ],
    });
    expect(trustedCalls).toEqual([
      { kind: 'move', x: 626, y: 411, steps: 12 },
      { kind: 'click', x: 640, y: 420, button: 'left', clickCount: 1 },
      { kind: 'move', x: 746, y: 411, steps: 12 },
      { kind: 'click', x: 760, y: 420, button: 'left', clickCount: 1 },
    ]);
  });

  test('returns plannedClicks without executing when execute=false', async () => {
    setCaptchaVisionAnalyzerForTests(async () => ({
      detected: true,
      kind: 'checkbox',
      instruction: 'Verify you are human',
      clicks: [{ x: 500, y: 300, label: 'checkbox' }],
      drag: null,
    }));
    const { ctx, trustedCalls } = createContext({ execute: false });
    const result = await handleCaptchaAction(ctx);
    expect(result).toMatchObject({
      detected: true,
      kind: 'checkbox',
      executed: false,
      plannedClicks: [{ x: 500, y: 300, label: 'checkbox' }],
      completedActions: [],
    });
    expect(trustedCalls).toHaveLength(0);
  });

  test('rejects out-of-bounds coordinates before dispatching trustedInput', async () => {
    setCaptchaVisionAnalyzerForTests(async () => ({
      detected: true,
      kind: 'image_grid',
      instruction: 'Click target',
      clicks: [{ x: 1600, y: 300, label: 'oob' }],
      drag: null,
    }));
    const { ctx, trustedCalls } = createContext({});
    await expect(handleCaptchaAction(ctx)).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_CAPTCHA_COORDINATE_INVALID',
    });
    expect(trustedCalls).toHaveLength(0);
  });

  test('buildCodexExecEnv prepends node and Homebrew bin directories to PATH without duplicates', () => {
    const env = buildCodexExecEnv(
      '/opt/homebrew/bin/codex',
      { PATH: '/usr/bin:/bin:/opt/homebrew/bin' },
      '/opt/homebrew/Cellar/node/22.0.0/bin/node',
    );
    expect(env.PATH).toBe(
      `/opt/homebrew/Cellar/node/22.0.0/bin:/opt/homebrew/bin:${join(homedir(), '.local/bin')}:/usr/local/bin:/usr/bin:/bin`,
    );
  });

  test('subtracts native window top chrome offset when screenshot height exceeds CSS viewport', async () => {
    let observedImageViewport: { width: number; height: number } | undefined;
    setCaptchaVisionAnalyzerForTests(async (input) => {
      observedImageViewport = input.viewport;
      return {
        detected: true,
        kind: 'image_grid',
        instruction: '选择一只猫',
        clicks: [
          { x: 735, y: 451, label: 'cat' },
          { x: 870, y: 648, label: 'confirm' },
        ],
        drag: null,
      };
    });

    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-captcha-png-'));
    dirs.push(repoRoot);
    const trustedCalls: Array<Record<string, unknown>> = [];
    let bringToFrontCalls = 0;

    // Minimal valid 24-byte PNG header with 2940x1698 dimensions (1470x849 @ 2x => 121pt top chrome)
    const pngHeader = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(2940, 16);
    pngHeader.writeUInt32BE(1698, 20);

    const screenshotPath = join(repoRoot, 'captcha-browser_test_session.png');
    const page: PageLike & {
      foregroundState: () => Promise<{ frontmost: boolean; active: boolean }>;
      bringToFront: () => Promise<void>;
    } = {
      goto: async () => undefined,
      title: async () => 'QQ登录',
      url: () => 'https://graph.qq.com/connect/',
      evaluate: async <T>(): Promise<T> => ({ viewportMetricsVersion: 1, viewport: { width: 1470, height: 728 } }) as T,
      screenshot: async (opts) => {
        writeFileSync(String(opts.path), pngHeader);
        return pngHeader;
      },
      click: async () => undefined,
      fill: async () => undefined,
      press: async () => undefined,
      waitForSelector: async () => undefined,
      foregroundState: async () => ({ frontmost: false, active: true }),
      bringToFront: async () => {
        bringToFrontCalls += 1;
      },
      trustedInput: async (input) => {
        trustedCalls.push(input as unknown as Record<string, unknown>);
      },
    };

    const ctx: BrowserActionContext = {
      input: {
        repoId: 'repo_test',
        pluginId: 'browser',
        requestId: 'req_png_test',
        origin: 'mcp' as unknown as BrowserActionContext['input']['origin'],
        repoRoot,
        controllerHome: repoRoot,
        actionId: 'solve_captcha',
        args: { session_id: 'browser_test_session' },
        timeoutMs: 30_000,
      },
      current: normalizeConfig({ enabled: true }),
      deps: {
        delay: async () => undefined,
        finalizeInteractiveAction: (async (
          _repoRoot: string,
          _current: unknown,
          _page: PageLike,
          _target: unknown,
          _connection: unknown,
          _actionId: string,
          summary: string,
          extra?: Record<string, unknown>,
        ) => ({ summary, ...(extra ?? {}) })) as BrowserActionContext['deps']['finalizeInteractiveAction'],
        resolveActionTarget: () => ({
          sessionId: 'browser_test_session',
          url: 'https://graph.qq.com/connect/',
          existingSession: {
            sessionId: 'browser_test_session',
            url: 'https://graph.qq.com/connect/',
            title: 'QQ登录',
            updatedAt: '2026-12-16T12:00:00.000Z',
            provider: 'macos-apple-events',
          },
        }),
        screenshotFilePath: () => screenshotPath,
        withPage: (async (
          _actionId: string,
          _repoRoot: string,
          _current: unknown,
          _target: unknown,
          _args: Record<string, unknown>,
          fn: (page: PageLike, diagnostics: never, connection: unknown) => Promise<Record<string, unknown>>,
        ) =>
          await fn(page, {} as never, {
            provider: 'macos-apple-events',
            mode: 'attach_preferred',
            profileMode: 'custom',
            profileDir: null,
            effectiveUrl: 'https://graph.qq.com/connect/',
            attempts: [],
          })) as BrowserActionContext['deps']['withPage'],
      } as unknown as BrowserActionContext['deps'],
    };

    const result = await handleCaptchaAction(ctx);
    expect(observedImageViewport).toEqual({ width: 1470, height: 849 });
    expect(bringToFrontCalls).toBe(1);
    expect(result).toMatchObject({
      topChromeOffset: 121,
      plannedClicks: [
        { x: 735, y: 330, label: 'cat' },
        { x: 870, y: 527, label: 'confirm' },
      ],
    });
    expect(trustedCalls).toEqual([
      { kind: 'move', x: 721, y: 321, steps: 12 },
      { kind: 'click', x: 735, y: 330, button: 'left', clickCount: 1 },
      { kind: 'move', x: 856, y: 518, steps: 12 },
      { kind: 'click', x: 870, y: 527, button: 'left', clickCount: 1 },
    ]);
  });
});
