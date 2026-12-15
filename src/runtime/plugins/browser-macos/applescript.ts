import { AssistantPluginError } from '../errors';
import {
  browserDefinition,
  RECORD_SEPARATOR,
  type MacOsBrowserCreateTabEvidence,
  type MacOsBrowserDefinition,
  type MacOsBrowserMetadata,
  type MacOsBrowserProduct,
  type MacOsBrowserTabInventory,
  type MacOsBrowserTabInventoryEntry,
  type MacOsBrowserTabRef,
} from './types';

export function parseMacOsBrowserCreateTabBrokerResult(result: Record<string, unknown>): MacOsBrowserCreateTabEvidence {
  const structuredRef = result.ref;
  let ref: MacOsBrowserTabRef;
  let refSource: MacOsBrowserCreateTabEvidence['refSource'];
  if (structuredRef !== undefined) {
    if (!structuredRef || typeof structuredRef !== 'object' || Array.isArray(structuredRef)) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned an invalid create-tab ref.',
        { retryable: true },
      );
    }
    const record = structuredRef as Record<string, unknown>;
    if (
      typeof record.windowId !== 'string' ||
      !record.windowId.trim() ||
      typeof record.tabId !== 'string' ||
      !record.tabId.trim()
    ) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned an incomplete create-tab ref.',
        { retryable: true },
      );
    }
    ref = { windowId: record.windowId, tabId: record.tabId };
    refSource = 'structured';
    if (typeof result.value === 'string') {
      const legacyParts = result.value.split(RECORD_SEPARATOR);
      if (legacyParts.length >= 2) {
        const legacyRef = {
          windowId: parseBrowserId(legacyParts[0] ?? '', 'window id'),
          tabId: parseBrowserId(legacyParts[1] ?? '', 'tab id'),
        };
        if (legacyRef.windowId !== ref.windowId || legacyRef.tabId !== ref.tabId) {
          throw new AssistantPluginError(
            'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
            'Stable Forge macOS capability broker returned conflicting structured and legacy create-tab refs.',
            { retryable: true },
          );
        }
      }
    }
  } else {
    if (typeof result.value !== 'string') {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned no create-tab ref.',
        { retryable: true },
      );
    }
    const parts = result.value.split(RECORD_SEPARATOR);
    if (parts.length < 2)
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned incomplete legacy create-tab metadata.',
        { retryable: true },
      );
    ref = { windowId: parseBrowserId(parts[0] ?? '', 'window id'), tabId: parseBrowserId(parts[1] ?? '', 'tab id') };
    refSource = 'legacy_value';
  }

  const navigationValue = result.navigation;
  if (navigationValue === undefined) return { ref, refSource };
  if (!navigationValue || typeof navigationValue !== 'object' || Array.isArray(navigationValue)) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab navigation provenance.',
      { retryable: true },
    );
  }
  const navigation = navigationValue as Record<string, unknown>;
  if (
    navigation.provenanceVersion !== 1 ||
    typeof navigation.requestedUrl !== 'string' ||
    navigation.assignmentAccepted !== true
  ) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned incomplete create-tab navigation provenance.',
      { retryable: true },
    );
  }
  if (navigation.acceptedBy !== undefined && typeof navigation.acceptedBy !== 'string') {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab acceptedBy provenance.',
      { retryable: true },
    );
  }
  if (
    navigation.observedUrlAfterAssignment !== undefined &&
    typeof navigation.observedUrlAfterAssignment !== 'string'
  ) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab observed URL provenance.',
      { retryable: true },
    );
  }
  const acceptedBy = typeof navigation.acceptedBy === 'string' ? navigation.acceptedBy : undefined;
  const observedUrlAfterAssignment =
    typeof navigation.observedUrlAfterAssignment === 'string' ? navigation.observedUrlAfterAssignment : undefined;
  return {
    ref,
    refSource,
    navigation: {
      provenanceVersion: 1,
      requestedUrl: navigation.requestedUrl,
      assignmentAccepted: true,
      ...(acceptedBy ? { acceptedBy } : {}),
      ...(observedUrlAfterAssignment ? { observedUrlAfterAssignment } : {}),
    },
  };
}

export function quotedAppleScript(value: string): string {
  return JSON.stringify(value);
}

export function browserTellScript(browser: MacOsBrowserDefinition, body: string): string {
  return `tell application ${quotedAppleScript(browser.appName)}\n${body}\nend tell`;
}

export function metadataScript(browser: MacOsBrowserDefinition): string {
  return browserTellScript(
    browser,
    `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
set targetWindow to front window
set targetTab to active tab of targetWindow
set windowBounds to bounds of targetWindow
set separator to ASCII character 30
return (frontmost as text) & separator & (URL of targetTab as text) & separator & (title of targetTab as text) & separator & ((item 1 of windowBounds) as text) & separator & ((item 2 of windowBounds) as text) & separator & ((item 3 of windowBounds) as text) & separator & ((item 4 of windowBounds) as text) & separator & ((id of targetWindow) as text) & separator & ((id of targetTab) as text) & separator & "true" & separator & (loading of targetTab as text)
`,
  );
}

export function listTabsScript(browser: MacOsBrowserDefinition): string {
  return `on replaceText(sourceText, needle, replacement)
  set previousDelimiters to AppleScript's text item delimiters
  set AppleScript's text item delimiters to needle
  set sourceItems to every text item of sourceText
  set AppleScript's text item delimiters to replacement
  set resultText to sourceItems as text
  set AppleScript's text item delimiters to previousDelimiters
  return resultText
end replaceText

on cleanField(sourceText, recordSeparator, fieldSeparator)
  set cleaned to my replaceText(sourceText as text, recordSeparator, " ")
  return my replaceText(cleaned, fieldSeparator, " ")
end cleanField

${browserTellScript(
  browser,
  `
set recordSeparator to ASCII character 30
set fieldSeparator to ASCII character 31
set maxTabs to 256
set returnedCount to 0
set truncatedInventory to false
set outputText to "false"
set frontWindowId to ""
if (count of windows) is greater than 0 then set frontWindowId to ((id of front window) as text)
repeat with candidateWindow in windows
  set activeTabId to ""
  try
    set activeTabId to ((id of active tab of candidateWindow) as text)
  end try
  repeat with candidateTab in tabs of candidateWindow
    if returnedCount is greater than or equal to maxTabs then
      set truncatedInventory to true
      exit repeat
    end if
    set candidateWindowId to ((id of candidateWindow) as text)
    set candidateTabId to ((id of candidateTab) as text)
    set candidateFrontmost to (candidateWindowId is frontWindowId)
    set candidateURL to my cleanField((URL of candidateTab as text), recordSeparator, fieldSeparator)
    set candidateTitle to my cleanField((title of candidateTab as text), recordSeparator, fieldSeparator)
    set candidateActive to (candidateTabId is activeTabId)
    set outputText to outputText & recordSeparator & candidateWindowId & fieldSeparator & candidateTabId & fieldSeparator & (candidateActive as text) & fieldSeparator & (candidateFrontmost as text) & fieldSeparator & candidateURL & fieldSeparator & candidateTitle
    set returnedCount to returnedCount + 1
  end repeat
  if truncatedInventory then exit repeat
end repeat
if truncatedInventory then
  set outputText to "true" & text 6 thru -1 of outputText
end if
return outputText
`,
)}
`;
}

export function parseTabInventory(product: MacOsBrowserProduct, raw: string): MacOsBrowserTabInventory {
  const records = raw.split(RECORD_SEPARATOR);
  const marker = (records.shift() ?? '').trim().toLowerCase();
  if (marker !== 'true' && marker !== 'false') {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned an invalid browser tab inventory marker.',
      { retryable: true },
    );
  }
  const tabs: MacOsBrowserTabInventoryEntry[] = [];
  const fieldSeparator = String.fromCharCode(31);
  for (const record of records) {
    if (!record) continue;
    const fields = record.split(fieldSeparator);
    if (fields.length < 5) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned incomplete browser tab inventory metadata.',
        { retryable: true },
      );
    }
    const windowId = (fields[0] ?? '').trim();
    const tabId = (fields[1] ?? '').trim();
    const activeText = (fields[2] ?? '').trim().toLowerCase();
    const hasFrontmostField = fields.length >= 6 && ['true', 'false'].includes((fields[3] ?? '').trim().toLowerCase());
    const frontmostText = hasFrontmostField ? (fields[3] ?? '').trim().toLowerCase() : undefined;
    if (
      !windowId ||
      !tabId ||
      (activeText !== 'true' && activeText !== 'false') ||
      (fields.length >= 6 && !hasFrontmostField)
    ) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned invalid browser tab inventory metadata.',
        { retryable: true },
      );
    }
    tabs.push({
      windowId,
      tabId,
      active: activeText === 'true',
      ...(frontmostText ? { frontmost: frontmostText === 'true' } : {}),
      url: fields[hasFrontmostField ? 4 : 3] ?? '',
      title: fields.slice(hasFrontmostField ? 5 : 4).join(fieldSeparator),
    });
    if (tabs.length > 256) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker exceeded the bounded browser tab inventory size.',
        { retryable: true },
      );
    }
  }
  return { product, tabs, truncated: marker === 'true' };
}

export function targetTabPreamble(ref: MacOsBrowserTabRef): string {
  return `set targetTabId to ${quotedAppleScript(ref.tabId)}
set targetWindowId to ${quotedAppleScript(ref.windowId)}
set targetWindow to missing value
set targetTab to missing value
-- Prefer the saved window before enumerating tabs across every window.
repeat with candidateWindow in windows
  if ((id of candidateWindow) as text) is targetWindowId then
    set targetWindow to candidateWindow
    repeat with candidateTab in tabs of candidateWindow
      if ((id of candidateTab) as text) is targetTabId then
        set targetTab to candidateTab
        exit repeat
      end if
    end repeat
    exit repeat
  end if
end repeat
-- A tab may move between windows without changing its stable ID.
-- Search other windows only when the saved window no longer contains that exact tab.
if targetTab is missing value then
  repeat with candidateWindow in windows
    if targetWindow is missing value or ((id of candidateWindow) as text) is not targetWindowId then
      repeat with candidateTab in tabs of candidateWindow
        if ((id of candidateTab) as text) is targetTabId then
          set targetWindow to candidateWindow
          set targetTab to candidateTab
          exit repeat
        end if
      end repeat
    end if
    if targetTab is not missing value then exit repeat
  end repeat
end if
if targetTab is missing value then error "FORGE_BROWSER_TAB_NOT_FOUND:" & targetTabId`;
}

export function targetMetadataScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
${targetTabPreamble(ref)}
set windowBounds to bounds of targetWindow
set separator to ASCII character 30
set targetIsActive to ((id of active tab of targetWindow) is (id of targetTab))
return (frontmost as text) & separator & (URL of targetTab as text) & separator & "" & separator & ((item 1 of windowBounds) as text) & separator & ((item 2 of windowBounds) as text) & separator & ((item 3 of windowBounds) as text) & separator & ((item 4 of windowBounds) as text) & separator & ((id of targetWindow) as text) & separator & ((id of targetTab) as text) & separator & (targetIsActive as text) & separator & (loading of targetTab as text)
`,
  );
}

export function activateTargetTabScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
${targetTabPreamble(ref)}
-- Activating by position is only safe inside the same enumeration that produced
-- the index. A tab created or closed by the provider between those two steps
-- makes the positional write fail with -1719 ("Can't get item N of every tab"),
-- so each attempt re-reads the tab list, bounds the index and verifies the exact
-- tab became active before it is reported as done.
set targetTabIdText to ((id of targetTab) as text)
set activationConfirmed to false
repeat 3 times
  set targetTabIndex to 0
  set candidateIndex to 0
  repeat with candidateTab in tabs of targetWindow
    set candidateIndex to candidateIndex + 1
    if ((id of candidateTab) as text) is targetTabIdText then set targetTabIndex to candidateIndex
  end repeat
  if targetTabIndex is greater than 0 then
    try
      if targetTabIndex is less than or equal to (count of tabs of targetWindow) then
        set active tab index of targetWindow to targetTabIndex
        if ((id of active tab of targetWindow) as text) is targetTabIdText then set activationConfirmed to true
      end if
    end try
  end if
  if activationConfirmed then exit repeat
  delay 0.05
end repeat
set index of targetWindow to 1
activate
`,
  );
}

export function createOwnedTabScript(browser: MacOsBrowserDefinition, preferredWindowId?: string): string {
  return `on run argv
set targetUrl to item 1 of argv
${browserTellScript(
  browser,
  `
set preferredWindowId to "${preferredWindowId ?? ''}"
set targetWindow to missing value
if preferredWindowId is not "" then
  repeat with candidateWindow in windows
    if ((id of candidateWindow) as text) is preferredWindowId then
      set targetWindow to candidateWindow
      exit repeat
    end if
  end repeat
end if
if preferredWindowId is not "" and targetWindow is missing value then error "FORGE_BROWSER_PREFERRED_WINDOW_MISSING:" & preferredWindowId
if targetWindow is missing value and (count of windows) is greater than 0 then set targetWindow to front window
if targetWindow is missing value then
  set targetWindow to make new window
  set targetTab to active tab of targetWindow
  set URL of targetTab to targetUrl
else
  -- Preserve the selected background window; front-window reassignment here
  -- previously discarded the caller's stable target and opened the wrong tab.
  set originalActiveTabId to ((id of active tab of targetWindow) as text)
  set targetTab to make new tab at end of tabs of targetWindow with properties {URL:targetUrl}
  -- Restore the previously active tab by identity, never by a stale position:
  -- the new tab can shift Chrome's tab order and make a pre-create index invalid.
  repeat 3 times
    if ((id of active tab of targetWindow) as text) is originalActiveTabId then exit repeat
    set restoreIndex to 0
    set candidateIndex to 0
    repeat with candidateTab in tabs of targetWindow
      set candidateIndex to candidateIndex + 1
      if ((id of candidateTab) as text) is originalActiveTabId then set restoreIndex to candidateIndex
    end repeat
    if restoreIndex is 0 then exit repeat
    try
      if restoreIndex is less than or equal to (count of tabs of targetWindow) then set active tab index of targetWindow to restoreIndex
    end try
    if ((id of active tab of targetWindow) as text) is originalActiveTabId then exit repeat
    delay 0.05
  end repeat
end if
set targetTabId to id of targetTab
set separator to ASCII character 30
return ((id of targetWindow) as text) & separator & (targetTabId as text)
`,
)}
end run`;
}

export function closeOwnedTabScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
try
${targetTabPreamble(ref)}
close targetTab
end try
`,
  );
}

export function executeJavaScriptScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return `on run argv
set javascriptSource to item 1 of argv
${browserTellScript(
  browser,
  ref
    ? `
${targetTabPreamble(ref)}
return execute targetTab javascript javascriptSource
`
    : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
return execute active tab of front window javascript javascriptSource
`,
)}
end run`;
}

export function navigateScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return `on run argv
set targetUrl to item 1 of argv
${browserTellScript(
  browser,
  ref
    ? `
${targetTabPreamble(ref)}
set URL of targetTab to targetUrl
return targetUrl
`
    : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
set URL of active tab of front window to targetUrl
return targetUrl
`,
)}
end run`;
}

export function reloadScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    ref
      ? `
${targetTabPreamble(ref)}
reload targetTab
`
      : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
reload active tab of front window
`,
  );
}

export function activateScript(browser: MacOsBrowserDefinition): string {
  return browserTellScript(browser, 'activate');
}

export function parseInteger(value: string, field: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${field} returned by browser scripting.`);
  return parsed;
}

export function parseBrowserId(value: string, field: string): string {
  const parsed = value.trim();
  if (!parsed) throw new Error(`Invalid ${field} returned by browser scripting.`);
  return parsed;
}

export function parseMetadata(product: MacOsBrowserProduct, raw: string): MacOsBrowserMetadata {
  const browser = browserDefinition(product);
  const parts = raw.split(RECORD_SEPARATOR);
  if (parts.length < 7) throw new Error(`Browser scripting returned incomplete metadata for ${browser.appName}.`);
  const left = parseInteger(parts[3] ?? '', 'window left');
  const top = parseInteger(parts[4] ?? '', 'window top');
  const right = parseInteger(parts[5] ?? '', 'window right');
  const bottom = parseInteger(parts[6] ?? '', 'window bottom');
  return {
    product,
    appName: browser.appName,
    bundleId: browser.bundleId,
    frontmost: (parts[0] ?? '').toLowerCase() === 'true',
    url: parts[1] ?? '',
    title: parts[2] ?? '',
    bounds: {
      x: left,
      y: top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    },
    windowId: parts[7] ? parseBrowserId(parts[7], 'window id') : undefined,
    tabId: parts[8] ? parseBrowserId(parts[8], 'tab id') : undefined,
    active: parts[9] ? (parts[9] ?? '').toLowerCase() === 'true' : undefined,
    loading: parts[10] ? (parts[10] ?? '').toLowerCase() === 'true' : undefined,
  };
}
