import { describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  probeClientBrowserHost,
  readClientBrowserPreference,
  readClientBrowserHostManifest,
} from '../../src/runtime/plugins/browser-client-webview-client';
import {
  executeClientWebViewAction,
  setClientWebViewControlState,
  supportsClientWebViewAction,
} from '../../src/runtime/plugins/browser-client-webview-provider';

describe('browser-client-webview runtime bridge', () => {
  it('routes WebKit-safe actions to client-webview and keeps Playwright-only actions excluded', () => {
    expect(supportsClientWebViewAction('open_page')).toBe(true);
    expect(supportsClientWebViewAction('snapshot_interactive')).toBe(true);
    expect(supportsClientWebViewAction('request_human_handoff')).toBe(true);
    expect(supportsClientWebViewAction('wait_for_selector')).toBe(true);
    expect(supportsClientWebViewAction('query_selector')).toBe(true);
    expect(supportsClientWebViewAction('click_text')).toBe(true);
    expect(supportsClientWebViewAction('press')).toBe(true);
    expect(supportsClientWebViewAction('activate_page')).toBe(true);
    expect(supportsClientWebViewAction('clear_session')).toBe(true);
    expect(supportsClientWebViewAction('list_frames')).toBe(true);
    expect(supportsClientWebViewAction('dispatch_event')).toBe(true);
    expect(supportsClientWebViewAction('keyboard_shortcut')).toBe(true);
    expect(supportsClientWebViewAction('await_file_transfer')).toBe(true);
    expect(supportsClientWebViewAction('get_dialogs')).toBe(true);
    expect(supportsClientWebViewAction('set_dialog_handler')).toBe(true);
    expect(supportsClientWebViewAction('find_in_page')).toBe(true);
    expect(supportsClientWebViewAction('set_viewport')).toBe(true);
    expect(supportsClientWebViewAction('export_pdf')).toBe(true);
    expect(supportsClientWebViewAction('scroll')).toBe(true);
    expect(supportsClientWebViewAction('wait_for_url')).toBe(true);
    expect(supportsClientWebViewAction('wait_for_function')).toBe(true);
    expect(supportsClientWebViewAction('extract_article')).toBe(true);
    expect(supportsClientWebViewAction('set_control_state')).toBe(true);

    // Must remain on Playwright fallback:
    expect(supportsClientWebViewAction('attach_local_file')).toBe(false);
    expect(supportsClientWebViewAction('trusted_input')).toBe(false);
    expect(supportsClientWebViewAction('autofill_forge_vault_password')).toBe(false);
    expect(supportsClientWebViewAction('install_unpacked_extension')).toBe(false);
  });

  it('discovers 0600 manifest, verifies bearer auth, and executes RPC actions', async () => {
    const token = 'test-token-abcdef123456';
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.headers.get('authorization') !== `Bearer ${token}`) {
          return Response.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === '/health') {
          return Response.json({ ok: true, protocolVersion: 1, pid: process.pid, tabCount: 1 });
        }
        if (url.pathname === '/rpc') {
          const body = (await req.json()) as { id: string; method: string; params: Record<string, unknown> };
          calls.push({ method: body.method, params: body.params });
          if (body.method === 'tab.open') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { id: 'tab_001', url: body.params.url } });
          }
          if (body.method === 'tab.list') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: [{ id: 'tab_001', url: 'https://github.com/login', controlState: 'agent_running' }],
            });
          }
          if (body.method === 'page.eval') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { value: 'Hello Forge Browser' } });
          }
          if (body.method === 'handoff.request') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { id: body.params.tabId, controlState: 'awaiting_handoff' },
            });
          }
          if (body.method === 'page.dialogs') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: [{ id: 'dlg_1', kind: 'prompt', message: 'Enter code', accepted: true, responseText: '42' }],
            });
          }
          if (body.method === 'page.set_dialog_handler') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { ok: true, accept: body.params.accept, promptText: body.params.promptText },
            });
          }
          if (body.method === 'page.find') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { found: true, query: body.params.query } });
          }
          if (body.method === 'page.set_viewport') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { preset: body.params.preset, zoom: 1 } });
          }
          if (body.method === 'page.pdf') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { localPath: '/tmp/page.pdf', bytes: 2048 } });
          }
          if (body.method === 'page.scroll') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { scrolled: true, scrollY: 800 } });
          }
          if (body.method === 'page.wait_for_url') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { matched: true, url: 'https://example.com/done' },
            });
          }
          if (body.method === 'page.wait_for_function') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { satisfied: true, value: true } });
          }
          if (body.method === 'page.reader_extract') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { title: 'Doc', text: 'Clean body', wordCount: 2 },
            });
          }
          if (body.method === 'tab.set_control_state') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { id: body.params.tabId, controlState: body.params.state },
            });
          }
          if (body.method === 'page.navigate') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: { id: body.params.tabId, url: body.params.url },
            });
          }
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { ok: true } });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), 'forge-client-browser-'));
    const manifestPath = join(dir, 'client-browser-host.json');
    try {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          protocolVersion: 1,
          pid: process.pid,
          endpoint: `http://127.0.0.1:${server.port}/rpc`,
          healthEndpoint: `http://127.0.0.1:${server.port}/health`,
          token,
          startedAt: new Date().toISOString(),
          capabilities: ['dom.read', 'dom.interact', 'browser.screenshot'],
        }),
      );
      chmodSync(manifestPath, 0o600);

      const manifest = readClientBrowserHostManifest(manifestPath);
      expect(manifest?.pid).toBe(process.pid);

      const probed = await probeClientBrowserHost({ manifestPath });
      expect(probed?.health.ok).toBe(true);

      const opened = await executeClientWebViewAction({
        actionId: 'open_page',
        args: { url: 'https://example.com' },
        manifestPath,
      });
      expect(opened.provider).toBe('forge-client-webview');
      expect((opened.tab as { id: string }).id).toBe('tab_001');

      const textRes = await executeClientWebViewAction({
        actionId: 'get_text',
        args: { tab_id: 'tab_001' },
        manifestPath,
      });
      expect(textRes.text).toBe('Hello Forge Browser');

      const handoffRes = await executeClientWebViewAction({
        actionId: 'request_human_handoff',
        args: { tab_id: 'tab_001', reason: '请完成 2FA 登录' },
        manifestPath,
      });
      expect((handoffRes.tab as { controlState: string }).controlState).toBe('awaiting_handoff');
      const handlerRes = await executeClientWebViewAction({
        actionId: 'set_dialog_handler',
        args: { tab_id: 'tab_001', accept: true, prompt_text: '42' },
        manifestPath,
      });
      expect(handlerRes.promptText).toBe('42');

      const dialogsRes = await executeClientWebViewAction({
        actionId: 'get_dialogs',
        args: { tab_id: 'tab_001' },
        manifestPath,
      });
      expect((dialogsRes.dialogs as Array<{ responseText: string }>)[0]?.responseText).toBe('42');

      const findRes = await executeClientWebViewAction({
        actionId: 'find_in_page',
        args: { tab_id: 'tab_001', query: 'Forge' },
        manifestPath,
      });
      expect(findRes.found).toBe(true);

      const vpRes = await executeClientWebViewAction({
        actionId: 'set_viewport',
        args: { tab_id: 'tab_001', preset: 'mobile' },
        manifestPath,
      });
      expect(vpRes.preset).toBe('mobile');

      const pdfRes = await executeClientWebViewAction({
        actionId: 'export_pdf',
        args: { tab_id: 'tab_001', filename: 'page.pdf' },
        manifestPath,
      });
      expect(pdfRes.localPath).toBe('/tmp/page.pdf');

      const scrollRes = await executeClientWebViewAction({
        actionId: 'scroll',
        args: { tab_id: 'tab_001', position: 'bottom' },
        manifestPath,
      });
      expect(scrollRes.scrolled).toBe(true);

      const urlRes = await executeClientWebViewAction({
        actionId: 'wait_for_url',
        args: { tab_id: 'tab_001', contains: '/done' },
        manifestPath,
      });
      expect(urlRes.matched).toBe(true);

      const fnRes = await executeClientWebViewAction({
        actionId: 'wait_for_function',
        args: { tab_id: 'tab_001', script: 'window.__ready === true' },
        manifestPath,
      });
      expect(fnRes.satisfied).toBe(true);

      const artRes = await executeClientWebViewAction({
        actionId: 'extract_article',
        args: { tab_id: 'tab_001', max_chars: 4000 },
        manifestPath,
      });
      expect(artRes.text).toBe('Clean body');

      const stateRes = await executeClientWebViewAction({
        actionId: 'set_control_state',
        args: { tab_id: 'tab_001', state: 'idle' },
        manifestPath,
      });
      expect((stateRes.tab as { controlState: string }).controlState).toBe('idle');

      const helperRes = await setClientWebViewControlState({
        tabId: 'tab_001',
        state: 'agent_running',
        manifestPath,
      });
      expect((helperRes.tab as { controlState: string }).controlState).toBe('agent_running');

      await expect(
        executeClientWebViewAction({
          actionId: 'set_control_state',
          args: { tab_id: 'tab_001', state: 'bogus_state' },
          manifestPath,
        }),
      ).rejects.toThrow('CLIENT_WEBVIEW_INVALID_CONTROL_STATE:bogus_state');

      const nonAuthNav = await executeClientWebViewAction({
        actionId: 'navigate',
        args: { tab_id: 'tab_001', url: 'https://example.com/docs' },
        controllerHome: dir,
        manifestPath,
      });
      expect(nonAuthNav.authHints).toBeUndefined();

      const authNav = await executeClientWebViewAction({
        actionId: 'navigate',
        args: { tab_id: 'tab_001', url: 'https://idmsa.apple.com/IDMSWebAuth/signin.html' },
        controllerHome: dir,
        manifestPath,
      });
      const hints = authNav.authHints as {
        detectedAuthPage: boolean;
        browserProvider: string;
        origin: string;
        credentialMaterialReturned: boolean;
      };
      expect(hints?.detectedAuthPage).toBe(true);
      expect(hints?.browserProvider).toBe('forge-client-webview');
      expect(hints?.origin).toBe('https://idmsa.apple.com');
      expect(hints?.credentialMaterialReturned).toBe(false);
      expect((hints as { recommendedAction?: string })?.recommendedAction).toBe('request_human_handoff');
      expect((hints as { handoffRecommended?: boolean })?.handoffRecommended).toBe(true);
      expect((hints as { requiresHumanSubmitConfirmation?: boolean })?.requiresHumanSubmitConfirmation).toBe(true);

      const autoHandoffNav = await executeClientWebViewAction({
        actionId: 'navigate',
        args: {
          tab_id: 'tab_001',
          url: 'https://idmsa.apple.com/IDMSWebAuth/signin.html',
          auto_handoff_on_auth: true,
          resume_action: 'publish_growth_post',
        },
        controllerHome: dir,
        manifestPath,
      });
      const receipt = autoHandoffNav.handoffReceipt as {
        tabId: string;
        origin: string;
        controlState: string;
        requiresHumanSubmitConfirmation: boolean;
        resumeAfterHandoff: boolean;
        resumeAction: string;
      };
      expect(receipt?.tabId).toBe('tab_001');
      expect(receipt?.origin).toBe('https://idmsa.apple.com');
      expect(receipt?.controlState).toBe('awaiting_handoff');
      expect(receipt?.requiresHumanSubmitConfirmation).toBe(true);
      expect(receipt?.resumeAfterHandoff).toBe(true);
      expect(receipt?.resumeAction).toBe('publish_growth_post');

      const manualHandoffWithHints = await executeClientWebViewAction({
        actionId: 'request_human_handoff',
        args: { tab_id: 'tab_001', reason: '请手动登录 GitHub' },
        controllerHome: dir,
        manifestPath,
      });
      expect((manualHandoffWithHints.tab as { controlState: string }).controlState).toBe('awaiting_handoff');
      const lastHandoffCall = calls.at(-1);
      expect(lastHandoffCall?.method).toBe('handoff.request');
      expect((lastHandoffCall?.params.authHints as { origin?: string; detectedAuthPage?: boolean })?.origin).toBe(
        'https://github.com',
      );
      expect(
        (lastHandoffCall?.params.authHints as { origin?: string; detectedAuthPage?: boolean })?.detectedAuthPage,
      ).toBe(true);

      expect(calls.map((c) => c.method)).toEqual([
        'tab.open',
        'page.eval',
        'handoff.request',
        'page.set_dialog_handler',
        'page.dialogs',
        'page.find',
        'page.set_viewport',
        'page.pdf',
        'page.scroll',
        'page.wait_for_url',
        'page.wait_for_function',
        'page.reader_extract',
        'tab.set_control_state',
        'tab.set_control_state',
        'page.navigate',
        'page.navigate',
        'tab.set_auth_hints',
        'page.navigate',
        'handoff.request',
        'tab.list',
        'handoff.request',
      ]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads user preference file for default client_webview routing safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-browser-pref-'));
    try {
      const prefPath = join(dir, 'client-browser-preference.json');
      expect(readClientBrowserPreference(prefPath).preferClientWebView).toBe(false);
      writeFileSync(prefPath, JSON.stringify({ preferClientWebView: true }), 'utf8');
      expect(readClientBrowserPreference(prefPath).preferClientWebView).toBe(true);
      writeFileSync(prefPath, '{invalid-json', 'utf8');
      expect(readClientBrowserPreference(prefPath).preferClientWebView).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
