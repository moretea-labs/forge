import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { AssistantPluginError } from '../errors';
import { browserExplicitPostActionWaitMs } from '../browser-runtime';
import { VIEWPORT_METRICS_SCRIPT } from '../browser-dom-scripts';
import { positiveNumber, stringValue } from '../browser-config-policy';
import type { BrowserActionContext, PageLike } from './types';

function execFileAsync(
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    child.stdin?.end();
  });
}

export type CaptchaKind = 'image_grid' | 'text_click' | 'slider' | 'checkbox' | 'unknown' | 'none';

export interface CaptchaClickTarget {
  x: number;
  y: number;
  label?: string;
}

export interface CaptchaDragTarget {
  from_x: number;
  from_y: number;
  to_x: number;
  to_y: number;
}

export interface CaptchaVisionAnalysis {
  detected: boolean;
  kind: CaptchaKind;
  instruction: string;
  clicks: CaptchaClickTarget[];
  drag: CaptchaDragTarget | null;
}

export type CaptchaVisionAnalyzer = (input: {
  screenshotPath: string;
  viewport: { width: number; height: number };
  url: string;
  hint?: string;
  timeoutMs: number;
}) => Promise<CaptchaVisionAnalysis>;

let testCaptchaVisionAnalyzer: CaptchaVisionAnalyzer | undefined;

export function setCaptchaVisionAnalyzerForTests(analyzer: CaptchaVisionAnalyzer | undefined): void {
  testCaptchaVisionAnalyzer = analyzer;
}

const CAPTCHA_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['detected', 'kind', 'instruction', 'clicks', 'drag'],
  properties: {
    detected: { type: 'boolean' },
    kind: {
      type: 'string',
      enum: ['image_grid', 'text_click', 'slider', 'checkbox', 'unknown', 'none'],
    },
    instruction: { type: 'string' },
    clicks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['x', 'y', 'label'],
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          label: { type: 'string' },
        },
      },
    },
    drag: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['from_x', 'from_y', 'to_x', 'to_y'],
          properties: {
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
          },
        },
      ],
    },
  },
} as const;

function resolveCodexBinary(): string {
  const configured = process.env.FORGE_CAPTCHA_CODEX_BIN?.trim();
  if (configured) return configured;
  if (existsSync('/opt/homebrew/bin/codex')) return '/opt/homebrew/bin/codex';
  return 'codex';
}

function resolveClaudeBinary(): string {
  const configured = process.env.FORGE_CAPTCHA_CLAUDE_BIN?.trim();
  if (configured) return configured;
  const localClaude = join(homedir(), '.local/bin/claude');
  if (existsSync(localClaude)) return localClaude;
  if (existsSync('/opt/homebrew/bin/claude')) return '/opt/homebrew/bin/claude';
  return 'claude';
}

export function buildCodexExecEnv(
  codexBin: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): NodeJS.ProcessEnv {
  const extraDirs = [
    dirname(execPath),
    dirname(codexBin),
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter((dir) => Boolean(dir) && dir !== '.');
  const existingParts = (baseEnv.PATH ?? '').split(':').filter(Boolean);
  const mergedPath = [...new Set([...extraDirs, ...existingParts])].join(':');
  return {
    ...baseEnv,
    PATH: mergedPath,
  };
}

function buildCaptchaVisionPrompt(input: {
  screenshotPath: string;
  viewport: { width: number; height: number };
  url: string;
  hint?: string;
  useReadTool?: boolean;
}): string {
  return [
    input.useReadTool
      ? `First call the Read tool on ${input.screenshotPath} to inspect the browser viewport screenshot (CSS viewport size: ${input.viewport.width}x${input.viewport.height}, origin (0,0) at top-left).`
      : `Inspect the attached browser viewport screenshot (CSS viewport size: ${input.viewport.width}x${input.viewport.height}, origin (0,0) at top-left).`,
    `Current URL: ${input.url}`,
    input.hint ? `Additional hint: ${input.hint}` : '',
    'Determine whether a CAPTCHA or human verification challenge (image-grid selection, text-click, slider puzzle, or verification checkbox) is currently visible.',
    'If NO challenge is visible, set detected=false, kind="none", instruction="", clicks=[], drag=null.',
    'If an image_grid, text_click, or checkbox challenge is visible:',
    '- Set detected=true, the matching kind, and verbatim instruction text.',
    '- Return clicks[] with exact CSS viewport pixel centers (0 <= x < viewportWidth, 0 <= y < viewportHeight) for each matching tile/character in order, followed by the confirm/submit button (e.g. 确认/确定/验证) if one is visible.',
    'If a slider puzzle is visible, set drag={from_x, from_y, to_x, to_y} in CSS viewport pixels.',
    'Return ONLY valid JSON matching the schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

async function analyzeCaptchaWithClaude(input: {
  screenshotPath: string;
  viewport: { width: number; height: number };
  url: string;
  hint?: string;
  timeoutMs: number;
}): Promise<CaptchaVisionAnalysis> {
  const workDir = mkdtempSync(join(tmpdir(), 'forge-captcha-claude-'));
  const claudeBin = resolveClaudeBinary();
  const prompt = buildCaptchaVisionPrompt({ ...input, useReadTool: true });
  try {
    let stdout = '';
    try {
      const res = await execFileAsync(
        claudeBin,
        [
          '-p',
          '--output-format',
          'json',
          '--tools',
          'Read',
          '--allowedTools',
          'Read',
          '--permission-mode',
          'bypassPermissions',
          '--json-schema',
          JSON.stringify(CAPTCHA_OUTPUT_SCHEMA),
          prompt,
        ],
        {
          cwd: workDir,
          env: buildCodexExecEnv(claudeBin),
          timeout: Math.min(Math.max(input.timeoutMs, 10_000), 50_000),
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      stdout = res.stdout;
    } catch (err) {
      const errStdout =
        err && typeof err === 'object' && 'stdout' in err ? String((err as { stdout?: unknown }).stdout ?? '') : '';
      const jsonLine = errStdout
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.startsWith('{') && line.endsWith('}'));
      if (jsonLine) {
        const parsedErr = JSON.parse(jsonLine) as { result?: string; is_error?: boolean };
        if (parsedErr.result) {
          throw new Error(parsedErr.result);
        }
      }
      throw err;
    }
    const parsed = JSON.parse(stdout) as {
      structured_output?: CaptchaVisionAnalysis;
      result?: string;
      is_error?: boolean;
    };
    if (parsed.is_error) {
      throw new Error(parsed.result || 'Claude CLI returned is_error=true');
    }
    if (parsed.structured_output) {
      return parsed.structured_output;
    }
    if (typeof parsed.result === 'string' && parsed.result.trim()) {
      return JSON.parse(parsed.result) as CaptchaVisionAnalysis;
    }
    throw new Error('Claude CLI output missing structured_output');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function analyzeCaptchaWithCodex(input: {
  screenshotPath: string;
  viewport: { width: number; height: number };
  url: string;
  hint?: string;
  timeoutMs: number;
}): Promise<CaptchaVisionAnalysis> {
  const workDir = mkdtempSync(join(tmpdir(), 'forge-captcha-'));
  const schemaPath = join(workDir, 'schema.json');
  const outputPath = join(workDir, 'result.json');
  writeFileSync(schemaPath, JSON.stringify(CAPTCHA_OUTPUT_SCHEMA), 'utf8');

  const prompt = buildCaptchaVisionPrompt(input);

  const runCodex = async (modelOverride?: string): Promise<CaptchaVisionAnalysis> => {
    const codexBin = resolveCodexBinary();
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never'];
    if (modelOverride) {
      args.push('-m', modelOverride);
    }
    args.push('--output-schema', schemaPath, '-o', outputPath, '-i', input.screenshotPath, '--', prompt);
    const { stdout, stderr } = await execFileAsync(codexBin, args, {
      cwd: workDir,
      env: buildCodexExecEnv(codexBin),
      timeout: Math.min(Math.max(input.timeoutMs, 15_000), 45_000),
      maxBuffer: 1024 * 1024,
    });
    if (!existsSync(outputPath)) {
      const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
      throw new Error(
        combined ? `Codex did not produce result.json: ${combined.slice(-400)}` : 'Codex did not produce result.json',
      );
    }
    const raw = readFileSync(outputPath, 'utf8');
    return JSON.parse(raw) as CaptchaVisionAnalysis;
  };

  try {
    const configuredModel = process.env.FORGE_CAPTCHA_CODEX_MODEL?.trim() || undefined;
    try {
      return await runCodex(configuredModel);
    } catch (firstError) {
      const msg = firstError instanceof Error ? firstError.message : String(firstError);
      const fallbackModel = process.env.FORGE_CAPTCHA_CODEX_FALLBACK_MODEL?.trim() || 'gpt-6-astra';
      if (!configuredModel && /model.*not supported/i.test(msg)) {
        return await runCodex(fallbackModel);
      }
      throw firstError;
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function analyzeCaptchaWithVision(input: {
  screenshotPath: string;
  viewport: { width: number; height: number };
  url: string;
  hint?: string;
  timeoutMs: number;
}): Promise<CaptchaVisionAnalysis> {
  const preferredProvider = process.env.FORGE_CAPTCHA_PROVIDER?.trim().toLowerCase();
  const claudeBin = resolveClaudeBinary();
  const tryClaudeFirst = preferredProvider !== 'codex' && (preferredProvider === 'claude' || existsSync(claudeBin));

  if (tryClaudeFirst) {
    try {
      return await analyzeCaptchaWithClaude(input);
    } catch (claudeError) {
      try {
        return await analyzeCaptchaWithCodex(input);
      } catch (codexError) {
        const claudeMsg = claudeError instanceof Error ? claudeError.message : String(claudeError);
        const codexMsg = codexError instanceof Error ? codexError.message : String(codexError);
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_CAPTCHA_VISION_FAILED',
          `CAPTCHA vision inspection failed (claude: ${claudeMsg}; codex: ${codexMsg})`,
          { retryable: true },
        );
      }
    }
  }

  try {
    return await analyzeCaptchaWithCodex(input);
  } catch (codexError) {
    try {
      return await analyzeCaptchaWithClaude(input);
    } catch (claudeError) {
      const codexMsg = codexError instanceof Error ? codexError.message : String(codexError);
      const claudeMsg = claudeError instanceof Error ? claudeError.message : String(claudeError);
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_CAPTCHA_VISION_FAILED',
        `CAPTCHA vision inspection failed (codex: ${codexMsg}; claude: ${claudeMsg})`,
        { retryable: true },
      );
    }
  }
}

function clampCoord(value: number, maxExclusive: number): number {
  const max = Math.max(1, maxExclusive - 1);
  return Math.min(Math.max(Math.round(value * 10) / 10, 0), max);
}

function assertPointInViewport(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  label: string,
): void {
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x >= viewport.width ||
    point.y >= viewport.height
  ) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_CAPTCHA_COORDINATE_INVALID',
      `CAPTCHA vision returned out-of-bounds coordinate for ${label}.`,
      { retryable: true, details: { point, viewport } },
    );
  }
}

function readPngDimensions(filePath: string): { width: number; height: number } | null {
  try {
    if (!existsSync(filePath)) return null;
    const header = readFileSync(filePath);
    if (header.length < 24) return null;
    if (
      header[0] !== 0x89 ||
      header[1] !== 0x50 ||
      header[2] !== 0x4e ||
      header[3] !== 0x47 ||
      header[4] !== 0x0d ||
      header[5] !== 0x0a ||
      header[6] !== 0x1a ||
      header[7] !== 0x0a
    ) {
      return null;
    }
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

export function resolveScreenshotCoordinateSpace(
  screenshotPath: string,
  viewport: { width: number; height: number },
): { imageViewport: { width: number; height: number }; topChromeOffset: number } {
  const dims = readPngDimensions(screenshotPath);
  if (!dims || viewport.width <= 0 || viewport.height <= 0) {
    return { imageViewport: viewport, topChromeOffset: 0 };
  }
  const scale = dims.width / viewport.width;
  if (!Number.isFinite(scale) || scale <= 0) {
    return { imageViewport: viewport, topChromeOffset: 0 };
  }
  const logicalHeight = Math.round((dims.height / scale) * 10) / 10;
  const topChromeOffset = Math.max(0, Math.round((logicalHeight - viewport.height) * 10) / 10);
  return {
    imageViewport: {
      width: viewport.width,
      height: Math.max(viewport.height, logicalHeight),
    },
    topChromeOffset,
  };
}

export async function handleCaptchaAction(ctx: BrowserActionContext): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  if (input.actionId !== 'solve_captcha') return undefined;

  const { delay, finalizeInteractiveAction, resolveActionTarget, screenshotFilePath, withPage } = ctx.deps;

  const target = resolveActionTarget(input.repoRoot, input.args);
  if (!stringValue(input.args.session_id) || !target.existingSession) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'solve_captcha requires an existing session_id.', {
      retryable: false,
    });
  }

  const execute = input.args.execute !== false;
  const hint = stringValue(input.args.hint);
  const maxClicks = Math.min(Math.max(positiveNumber(input.args.max_clicks, 6), 1), 9);

  return await withPage(
    input.actionId,
    input.repoRoot,
    current,
    target,
    input.args,
    async (page, _diagnostics, connection) => {
      const nativeTrustedInput = connection.provider === 'macos-apple-events';
      if (nativeTrustedInput && !page.trustedInput) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
          'Native browser provider does not expose the stable macOS trusted-input broker.',
          { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
        );
      }
      if (!nativeTrustedInput && !page.mouse) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
          'Trusted browser input requires Playwright mouse primitives or the macOS trusted-input broker.',
          { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
        );
      }

      const metrics = await page.evaluate<{
        viewportMetricsVersion?: unknown;
        viewport?: { width?: unknown; height?: unknown };
      }>(VIEWPORT_METRICS_SCRIPT);
      const viewportWidth =
        metrics?.viewportMetricsVersion === 1 &&
        typeof metrics.viewport?.width === 'number' &&
        Number.isFinite(metrics.viewport.width) &&
        metrics.viewport.width > 0
          ? metrics.viewport.width
          : 1470;
      const viewportHeight =
        metrics?.viewportMetricsVersion === 1 &&
        typeof metrics.viewport?.height === 'number' &&
        Number.isFinite(metrics.viewport.height) &&
        metrics.viewport.height > 0
          ? metrics.viewport.height
          : 728;
      const viewport = { width: viewportWidth, height: viewportHeight };

      const screenshotPath = screenshotFilePath(input.repoRoot, 'captcha', target.sessionId, target.url);
      await page.screenshot({ path: screenshotPath, fullPage: false });

      const { imageViewport, topChromeOffset } = resolveScreenshotCoordinateSpace(screenshotPath, viewport);

      const analyzer = testCaptchaVisionAnalyzer ?? analyzeCaptchaWithVision;
      const analysis = await analyzer({
        screenshotPath,
        viewport: imageViewport,
        url: page.url(),
        ...(hint ? { hint } : {}),
        timeoutMs: input.timeoutMs ?? 60_000,
      });

      const plannedClicks = (Array.isArray(analysis.clicks) ? analysis.clicks.slice(0, maxClicks) : []).map(
        (click) => ({
          ...click,
          y: Math.round((click.y - topChromeOffset) * 10) / 10,
        }),
      );
      for (const [index, click] of plannedClicks.entries()) {
        assertPointInViewport(click, viewport, `click[${index}]`);
      }
      const plannedDrag = analysis.drag
        ? {
            ...analysis.drag,
            from_y: Math.round((analysis.drag.from_y - topChromeOffset) * 10) / 10,
            to_y: Math.round((analysis.drag.to_y - topChromeOffset) * 10) / 10,
          }
        : null;
      if (plannedDrag) {
        assertPointInViewport({ x: plannedDrag.from_x, y: plannedDrag.from_y }, viewport, 'drag.from');
        assertPointInViewport({ x: plannedDrag.to_x, y: plannedDrag.to_y }, viewport, 'drag.to');
      }

      const completedActions: Array<Record<string, unknown>> = [];
      if (execute && analysis.detected) {
        if (nativeTrustedInput) {
          const nativePage = page as PageLike & {
            foregroundState?: () => Promise<{ frontmost: boolean; active: boolean }>;
            bringToFront?: () => Promise<unknown>;
          };
          if (typeof nativePage.foregroundState === 'function' && typeof nativePage.bringToFront === 'function') {
            const fg = await nativePage.foregroundState();
            if (!fg.frontmost || !fg.active) {
              await nativePage.bringToFront();
            }
          }
        }
        for (const click of plannedClicks) {
          const preX = clampCoord(click.x - 14, viewport.width);
          const preY = clampCoord(click.y - 9, viewport.height);
          if (nativeTrustedInput) {
            await page.trustedInput!({ kind: 'move', x: preX, y: preY, steps: 12 });
            await delay(110);
            await page.trustedInput!({ kind: 'click', x: click.x, y: click.y, button: 'left', clickCount: 1 });
          } else {
            await page.mouse!.move(preX, preY, { steps: 12 });
            await delay(110);
            await page.mouse!.click(click.x, click.y, { button: 'left', clickCount: 1 });
          }
          completedActions.push({
            kind: 'click',
            x: click.x,
            y: click.y,
            ...(click.label ? { label: click.label } : {}),
          });
          await delay(220);
        }

        if (analysis.kind === 'slider' && plannedDrag) {
          const { from_x, from_y, to_x, to_y } = plannedDrag;
          if (nativeTrustedInput) {
            await page.trustedInput!({
              kind: 'drag',
              fromX: from_x,
              fromY: from_y,
              toX: to_x,
              toY: to_y,
              button: 'left',
              steps: 24,
            });
          } else {
            await page.mouse!.move(from_x, from_y, { steps: 8 });
            await page.mouse!.down({ button: 'left' });
            try {
              await page.mouse!.move(to_x, to_y, { steps: 24 });
            } finally {
              await page.mouse!.up({ button: 'left' });
            }
          }
          completedActions.push({ kind: 'drag', from_x, from_y, to_x, to_y });
        }

        await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
      }

      return finalizeInteractiveAction(
        input.repoRoot,
        current,
        page,
        target,
        connection,
        'solve_captcha',
        analysis.detected
          ? execute
            ? `Analyzed CAPTCHA (${analysis.kind}) and executed ${completedActions.length} trusted input action(s).`
            : `Analyzed CAPTCHA (${analysis.kind}) without executing clicks.`
          : 'No CAPTCHA challenge detected in the current viewport.',
        {
          detected: Boolean(analysis.detected),
          kind: analysis.kind,
          instruction: analysis.instruction ?? '',
          executed: execute && Boolean(analysis.detected),
          plannedClicks,
          plannedDrag,
          completedActions,
          screenshotRelativePath: relative(input.repoRoot, screenshotPath),
          viewport,
          topChromeOffset,
        },
      );
    },
    { requireExistingResource: true },
  );
}
