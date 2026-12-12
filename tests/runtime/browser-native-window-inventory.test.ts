import { describe, expect, test } from 'bun:test';
import {
  collectNativeBrowserWindowInventory,
  groupNativeBrowserTabsByWindow,
  matchNativeBrowserTabAcrossWindows,
} from '../../src/runtime/plugins/browser-native-window-inventory';
import { browserActions, browserCapabilities } from '../../src/runtime/plugins/browser-manifest-surface';
import type { MacOsBrowserTabInventory } from '../../src/runtime/plugins/browser-macos-bridge';

const SAMPLE_MULTI_WINDOW_CHROME: MacOsBrowserTabInventory = {
  product: 'chrome',
  truncated: false,
  tabs: [
    {
      windowId: 'win-bg-asc',
      tabId: 'tab-asc-iap',
      url: 'https://appstoreconnect.apple.com/apps/6831932674/distribution/iaps/6831933705',
      title: 'Leafspan Pro - App Store Connect',
      active: true,
      frontmost: false,
    },
    {
      windowId: 'win-bg-asc',
      tabId: 'tab-github',
      url: 'https://github.com/moretea-labs/forge/issues/288',
      title: 'Forge Issue #288',
      active: false,
      frontmost: false,
    },
    {
      windowId: 'win-front',
      tabId: 'tab-docs',
      url: 'https://developer.apple.com/documentation/swiftui',
      title: 'SwiftUI Documentation',
      active: true,
      frontmost: true,
    },
    {
      windowId: 'win-front',
      tabId: 'tab-gmail',
      url: 'https://mail.google.com/mail/u/0/#inbox',
      title: 'Inbox - Gmail',
      active: false,
      frontmost: false,
    },
  ],
};

describe('browser-native-window-inventory', () => {
  test('groups multi-window Chrome tabs with frontmost window first and supports filtering', () => {
    const grouped = groupNativeBrowserTabsByWindow([SAMPLE_MULTI_WINDOW_CHROME]);
    expect(grouped.totalWindowCount).toBe(2);
    expect(grouped.totalTabCount).toBe(4);
    expect(grouped.matchedWindowCount).toBe(2);
    expect(grouped.matchedTabCount).toBe(4);
    expect(grouped.windows[0]?.windowId).toBe('win-front');
    expect(grouped.windows[0]?.frontmost).toBe(true);
    expect(grouped.windows[0]?.activeTabId).toBe('tab-docs');
    expect(grouped.windows[1]?.windowId).toBe('win-bg-asc');
    expect(grouped.windows[1]?.frontmost).toBe(false);
    expect(grouped.windows[1]?.activeTabId).toBe('tab-asc-iap');

    const filteredByHost = groupNativeBrowserTabsByWindow([SAMPLE_MULTI_WINDOW_CHROME], {
      host: 'appstoreconnect.apple.com',
    });
    expect(filteredByHost.totalWindowCount).toBe(2);
    expect(filteredByHost.matchedWindowCount).toBe(1);
    expect(filteredByHost.matchedTabCount).toBe(1);
    expect(filteredByHost.windows[0]?.windowId).toBe('win-bg-asc');
    expect(filteredByHost.windows[0]?.tabs[0]?.tabId).toBe('tab-asc-iap');

    const activeOnly = groupNativeBrowserTabsByWindow([SAMPLE_MULTI_WINDOW_CHROME], { activeOnly: true });
    expect(activeOnly.matchedWindowCount).toBe(2);
    expect(activeOnly.matchedTabCount).toBe(2);
  });

  test('matches a tab in a non-frontmost Chrome window by origin prefix or exact URL', () => {
    const byOrigin = matchNativeBrowserTabAcrossWindows([SAMPLE_MULTI_WINDOW_CHROME], {
      url: 'https://appstoreconnect.apple.com',
    });
    expect(byOrigin.status).toBe('matched');
    if (byOrigin.status !== 'matched') throw new Error('expected matched');
    expect(byOrigin.matchReason).toBe('origin_path_prefix');
    expect(byOrigin.match.windowId).toBe('win-bg-asc');
    expect(byOrigin.match.tabId).toBe('tab-asc-iap');
    expect(byOrigin.scannedWindowCount).toBe(2);
    expect(byOrigin.scannedTabCount).toBe(4);

    const byExact = matchNativeBrowserTabAcrossWindows([SAMPLE_MULTI_WINDOW_CHROME], {
      url: 'https://appstoreconnect.apple.com/apps/6831932674/distribution/iaps/6831933705/',
    });
    expect(byExact.status).toBe('matched');
    if (byExact.status !== 'matched') throw new Error('expected matched');
    expect(byExact.matchReason).toBe('exact_url');
    expect(byExact.match.tabId).toBe('tab-asc-iap');
  });

  test('returns ambiguous candidates when multiple background windows tie on the same host', () => {
    const duplicateHost: MacOsBrowserTabInventory = {
      product: 'chrome',
      truncated: false,
      tabs: [
        {
          windowId: 'win-1',
          tabId: 'tab-1',
          url: 'https://appstoreconnect.apple.com/apps/111',
          title: 'App 1',
          active: false,
          frontmost: false,
        },
        {
          windowId: 'win-2',
          tabId: 'tab-2',
          url: 'https://appstoreconnect.apple.com/apps/222',
          title: 'App 2',
          active: false,
          frontmost: false,
        },
      ],
    };

    const result = matchNativeBrowserTabAcrossWindows([duplicateHost], {
      url: 'https://appstoreconnect.apple.com',
    });
    expect(result.status).toBe('ambiguous');
    if (result.status !== 'ambiguous') throw new Error('expected ambiguous');
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates.map((c) => c.windowId)).toEqual(['win-1', 'win-2']);
  });

  test('returns not_found when no tab matches across any window', () => {
    const result = matchNativeBrowserTabAcrossWindows([SAMPLE_MULTI_WINDOW_CHROME], {
      url: 'https://vercel.com/dashboard',
    });
    expect(result.status).toBe('not_found');
    expect(result.scannedWindowCount).toBe(2);
    expect(result.scannedTabCount).toBe(4);
  });

  test('collectNativeBrowserWindowInventory tolerates a non-running secondary browser', async () => {
    const { summary } = await collectNativeBrowserWindowInventory(['chrome', 'vivaldi'], 5_000, {
      listTabs: async (product) => {
        if (product === 'vivaldi') {
          const err = new Error('Vivaldi is not running') as Error & { code?: string };
          err.code = 'PLUGIN_BROWSER_NOT_RUNNING';
          throw err;
        }
        return SAMPLE_MULTI_WINDOW_CHROME;
      },
    });
    expect(summary.productsQueried).toEqual(['chrome', 'vivaldi']);
    expect(summary.totalWindowCount).toBe(2);
    expect(summary.totalTabCount).toBe(4);
    expect(summary.errors).toEqual([
      {
        product: 'vivaldi',
        errorCode: 'PLUGIN_BROWSER_NOT_RUNNING',
        message: 'Vivaldi is not running',
      },
    ]);
  });

  test('exposes list_native_tabs and multi-window create_session fields on manifest surface', () => {
    const actions = browserActions();
    const listNativeTabs = actions.find((a) => a.actionId === 'list_native_tabs');
    expect(listNativeTabs).toBeDefined();
    expect(listNativeTabs?.readOnly).toBe(true);
    expect(listNativeTabs?.foregroundEffect).toBe('none');

    const createSession = actions.find((a) => a.actionId === 'create_session');
    const createProps = (createSession?.argumentsSchema as { properties?: Record<string, unknown> })?.properties;
    expect(createProps?.native_match_all_windows).toBeDefined();
    expect(createProps?.activate).toBeDefined();

    const sessionCap = browserCapabilities().find((c) => c.capabilityId === 'browser-session');
    expect(sessionCap?.actions).toContain('list_native_tabs');
  });
});
