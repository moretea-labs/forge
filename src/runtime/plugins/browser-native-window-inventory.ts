import {
  listMacOsBrowserTabs,
  type MacOsBrowserProduct,
  type MacOsBrowserTabInventory,
  type MacOsBrowserTabInventoryEntry,
} from './browser-macos-bridge';

export interface NativeBrowserWindowTab {
  product: MacOsBrowserProduct;
  windowId: string;
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  frontmost: boolean;
}

export interface NativeBrowserWindowSummary {
  product: MacOsBrowserProduct;
  windowId: string;
  frontmost: boolean;
  activeTabId?: string;
  tabCount: number;
  tabs: NativeBrowserWindowTab[];
}

export interface NativeBrowserWindowInventoryFilter {
  urlContains?: string;
  titleContains?: string;
  host?: string;
  activeOnly?: boolean;
}

export interface NativeBrowserWindowInventoryError {
  product: MacOsBrowserProduct;
  errorCode?: string;
  message: string;
}

export interface NativeBrowserWindowInventoryResult {
  productsQueried: MacOsBrowserProduct[];
  totalWindowCount: number;
  totalTabCount: number;
  matchedWindowCount: number;
  matchedTabCount: number;
  truncatedProducts: MacOsBrowserProduct[];
  windows: NativeBrowserWindowSummary[];
  errors?: NativeBrowserWindowInventoryError[];
}

export type NativeBrowserTabMatchReason =
  | 'exact_url'
  | 'origin_path_prefix'
  | 'same_host'
  | 'url_substring'
  | 'title_substring';

export interface NativeBrowserTabMatchCriteria {
  url?: string;
  host?: string;
  urlContains?: string;
  titleContains?: string;
  activeOnly?: boolean;
  preferActive?: boolean;
}

export type NativeBrowserTabMatchResult =
  | {
      status: 'matched';
      match: NativeBrowserWindowTab;
      matchReason: NativeBrowserTabMatchReason;
      scannedWindowCount: number;
      scannedTabCount: number;
    }
  | {
      status: 'ambiguous';
      candidates: NativeBrowserWindowTab[];
      matchReason: NativeBrowserTabMatchReason;
      scannedWindowCount: number;
      scannedTabCount: number;
    }
  | {
      status: 'not_found';
      scannedWindowCount: number;
      scannedTabCount: number;
    };

function parseHttpLikeUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed);
  } catch {
    return undefined;
  }
}

function normalizeUrlForExactComparison(raw: string): string {
  const parsed = parseHttpLikeUrl(raw);
  if (!parsed) return raw.trim().toLowerCase();
  const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
  return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
}

function hostnameMatches(candidateHost: string, requestedHost: string): boolean {
  const actual = candidateHost.trim().toLowerCase();
  const expected = requestedHost.trim().toLowerCase().replace(/^\.+/, '');
  if (!actual || !expected) return false;
  return actual === expected || actual.endsWith(`.${expected}`);
}

function toWindowTab(product: MacOsBrowserProduct, tab: MacOsBrowserTabInventoryEntry): NativeBrowserWindowTab {
  return {
    product,
    windowId: tab.windowId,
    tabId: tab.tabId,
    url: tab.url,
    title: tab.title,
    active: tab.active === true,
    frontmost: tab.frontmost === true,
  };
}

function tabMatchesFilter(tab: NativeBrowserWindowTab, filter?: NativeBrowserWindowInventoryFilter): boolean {
  if (!filter) return true;
  if (filter.activeOnly === true && !tab.active) return false;
  if (filter.host) {
    const parsed = parseHttpLikeUrl(tab.url);
    if (!parsed || !hostnameMatches(parsed.hostname, filter.host)) return false;
  }
  if (filter.urlContains) {
    if (!tab.url.toLowerCase().includes(filter.urlContains.trim().toLowerCase())) return false;
  }
  if (filter.titleContains) {
    if (!tab.title.toLowerCase().includes(filter.titleContains.trim().toLowerCase())) return false;
  }
  return true;
}

export function groupNativeBrowserTabsByWindow(
  inventories: MacOsBrowserTabInventory[],
  filter?: NativeBrowserWindowInventoryFilter,
): NativeBrowserWindowInventoryResult {
  const productsQueried = inventories.map((entry) => entry.product);
  const truncatedProducts = inventories.filter((entry) => entry.truncated).map((entry) => entry.product);
  const allWindowsMap = new Map<string, { summary: NativeBrowserWindowSummary; order: number }>();
  let order = 0;
  let totalTabCount = 0;

  for (const inventory of inventories) {
    for (const rawTab of inventory.tabs) {
      totalTabCount += 1;
      const tab = toWindowTab(inventory.product, rawTab);
      const key = `${inventory.product}:${tab.windowId}`;
      let bucket = allWindowsMap.get(key);
      if (!bucket) {
        bucket = {
          order: order++,
          summary: {
            product: inventory.product,
            windowId: tab.windowId,
            frontmost: false,
            tabCount: 0,
            tabs: [],
          },
        };
        allWindowsMap.set(key, bucket);
      }
      if (tab.frontmost) bucket.summary.frontmost = true;
      if (tab.active && !bucket.summary.activeTabId) bucket.summary.activeTabId = tab.tabId;
      bucket.summary.tabs.push(tab);
      bucket.summary.tabCount = bucket.summary.tabs.length;
    }
  }

  const totalWindowCount = allWindowsMap.size;
  const filteredWindows: Array<{ summary: NativeBrowserWindowSummary; order: number }> = [];
  let matchedTabCount = 0;

  for (const bucket of allWindowsMap.values()) {
    const matchedTabs = bucket.summary.tabs.filter((tab) => tabMatchesFilter(tab, filter));
    if (matchedTabs.length === 0) continue;
    matchedTabCount += matchedTabs.length;
    filteredWindows.push({
      order: bucket.order,
      summary: {
        ...bucket.summary,
        tabCount: matchedTabs.length,
        tabs: matchedTabs,
      },
    });
  }

  filteredWindows.sort((a, b) => {
    if (a.summary.frontmost !== b.summary.frontmost) return a.summary.frontmost ? -1 : 1;
    return a.order - b.order;
  });

  return {
    productsQueried,
    totalWindowCount,
    totalTabCount,
    matchedWindowCount: filteredWindows.length,
    matchedTabCount,
    truncatedProducts,
    windows: filteredWindows.map((entry) => entry.summary),
  };
}

function stripTrailingSlashes(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function scoreUrlAgainstCriteria(
  candidateUrl: string,
  requestedUrl: string,
): { score: number; reason: NativeBrowserTabMatchReason } | undefined {
  if (normalizeUrlForExactComparison(candidateUrl) === normalizeUrlForExactComparison(requestedUrl)) {
    return { score: 100, reason: 'exact_url' };
  }
  const requestedParsed = parseHttpLikeUrl(requestedUrl);
  const candidateParsed = parseHttpLikeUrl(candidateUrl);
  if (!requestedParsed || !candidateParsed) return undefined;

  const sameOrigin = requestedParsed.origin.toLowerCase() === candidateParsed.origin.toLowerCase();
  const reqPath = stripTrailingSlashes(requestedParsed.pathname);
  const candPath = stripTrailingSlashes(candidateParsed.pathname);
  if (sameOrigin && (reqPath === '/' || candPath === reqPath || candPath.startsWith(`${reqPath}/`))) {
    return { score: 80, reason: 'origin_path_prefix' };
  }
  if (hostnameMatches(candidateParsed.hostname, requestedParsed.hostname)) {
    return { score: 60, reason: 'same_host' };
  }
  return undefined;
}

function scoreTabAgainstCriteria(
  tab: NativeBrowserWindowTab,
  criteria: NativeBrowserTabMatchCriteria,
): { score: number; reason: NativeBrowserTabMatchReason } | undefined {
  if (criteria.activeOnly === true && !tab.active) return undefined;

  let best: { score: number; reason: NativeBrowserTabMatchReason } | undefined;

  if (criteria.url) {
    best = scoreUrlAgainstCriteria(tab.url, criteria.url);
    if (!best) return undefined;
  }
  if (criteria.host) {
    const candidateParsed = parseHttpLikeUrl(tab.url);
    if (!candidateParsed || !hostnameMatches(candidateParsed.hostname, criteria.host)) return undefined;
    if (!best || best.score < 60) best = { score: 60, reason: 'same_host' };
  }
  if (criteria.urlContains) {
    if (!tab.url.toLowerCase().includes(criteria.urlContains.trim().toLowerCase())) return undefined;
    if (!best || best.score < 40) best = { score: 40, reason: 'url_substring' };
  }
  if (criteria.titleContains) {
    if (!tab.title.toLowerCase().includes(criteria.titleContains.trim().toLowerCase())) return undefined;
    if (!best || best.score < 30) best = { score: 30, reason: 'title_substring' };
  }
  return best;
}

export function matchNativeBrowserTabAcrossWindows(
  inventories: MacOsBrowserTabInventory[],
  criteria: NativeBrowserTabMatchCriteria,
): NativeBrowserTabMatchResult {
  const grouped = groupNativeBrowserTabsByWindow(inventories);
  const scored: Array<{ tab: NativeBrowserWindowTab; score: number; reason: NativeBrowserTabMatchReason }> = [];

  for (const window of grouped.windows) {
    for (const tab of window.tabs) {
      const result = scoreTabAgainstCriteria(tab, criteria);
      if (result) {
        scored.push({ tab, score: result.score, reason: result.reason });
      }
    }
  }

  if (scored.length === 0) {
    return {
      status: 'not_found',
      scannedWindowCount: grouped.totalWindowCount,
      scannedTabCount: grouped.totalTabCount,
    };
  }

  const maxScore = Math.max(...scored.map((entry) => entry.score));
  const topCandidates = scored.filter((entry) => entry.score === maxScore);
  const matchReason = topCandidates[0]!.reason;

  if (topCandidates.length === 1) {
    return {
      status: 'matched',
      match: topCandidates[0]!.tab,
      matchReason,
      scannedWindowCount: grouped.totalWindowCount,
      scannedTabCount: grouped.totalTabCount,
    };
  }

  if (criteria.preferActive !== false) {
    const frontmostCandidates = topCandidates.filter((entry) => entry.tab.frontmost);
    if (frontmostCandidates.length === 1) {
      return {
        status: 'matched',
        match: frontmostCandidates[0]!.tab,
        matchReason,
        scannedWindowCount: grouped.totalWindowCount,
        scannedTabCount: grouped.totalTabCount,
      };
    }
    const activeCandidates = topCandidates.filter((entry) => entry.tab.active);
    if (activeCandidates.length === 1) {
      return {
        status: 'matched',
        match: activeCandidates[0]!.tab,
        matchReason,
        scannedWindowCount: grouped.totalWindowCount,
        scannedTabCount: grouped.totalTabCount,
      };
    }
  }

  const orderedCandidates = [...topCandidates]
    .sort((a, b) => {
      if (a.tab.frontmost !== b.tab.frontmost) return a.tab.frontmost ? -1 : 1;
      if (a.tab.active !== b.tab.active) return a.tab.active ? -1 : 1;
      return 0;
    })
    .map((entry) => entry.tab);

  return {
    status: 'ambiguous',
    candidates: orderedCandidates,
    matchReason,
    scannedWindowCount: grouped.totalWindowCount,
    scannedTabCount: grouped.totalTabCount,
  };
}

export async function collectNativeBrowserWindowInventory(
  products: MacOsBrowserProduct[],
  timeoutMs: number,
  options: {
    filter?: NativeBrowserWindowInventoryFilter;
    correctFrontmost?: boolean;
    listTabs?: typeof listMacOsBrowserTabs;
  } = {},
): Promise<{
  inventories: MacOsBrowserTabInventory[];
  summary: NativeBrowserWindowInventoryResult;
}> {
  const uniqueProducts = [...new Set(products)];
  const listTabs = options.listTabs ?? listMacOsBrowserTabs;
  const inventories: MacOsBrowserTabInventory[] = [];
  const errors: NativeBrowserWindowInventoryError[] = [];

  for (const product of uniqueProducts) {
    try {
      const inventory = await listTabs(product, timeoutMs, {
        correctFrontmost: options.correctFrontmost ?? true,
      });
      inventories.push(inventory);
    } catch (error) {
      const err = error as { code?: unknown; message?: unknown };
      errors.push({
        product,
        ...(typeof err?.code === 'string' ? { errorCode: err.code } : {}),
        message: error instanceof Error ? error.message : String(error ?? 'Failed to list native browser tabs.'),
      });
    }
  }

  const grouped = groupNativeBrowserTabsByWindow(inventories, options.filter);
  return {
    inventories,
    summary: {
      ...grouped,
      productsQueried: uniqueProducts,
      ...(errors.length > 0 ? { errors } : {}),
    },
  };
}
