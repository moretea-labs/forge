import {
  COMPUTER_CAPTURE_CAPABILITY,
  COMPUTER_INPUT_CAPABILITY,
  COMPUTER_OBSERVE_CAPABILITY,
} from '../../../../packages/protocols/computer/index';
import type { CapabilityDescriptor } from './types';

const PRIMARY_DESKTOP_COMPUTER_ACTIONS = new Set([
  'plugin.computer.desktop_target_open',
  'plugin.computer.desktop_target_list',
  'plugin.computer.desktop_target_close',
  'plugin.computer.desktop_element_observe',
  'plugin.computer.desktop_element_action',
  'plugin.computer.desktop_screenshot',
  'plugin.computer.desktop_open_url',
]);

const LEGACY_V1_DESKTOP_COMPUTER_ACTIONS = new Set([
  'plugin.computer.desktop_observe',
  'plugin.computer.desktop_press',
  'plugin.computer.desktop_type_text',
  'plugin.computer.desktop_select_rows',
]);

const COMPUTER_IOS_PREFIXES = [
  'plugin.computer.physical_device_',
  'plugin.computer.iphone_',
  'plugin.computer.ios_device_',
];

function isComputerIosAction(id: string): boolean {
  return COMPUTER_IOS_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function isComputerNonBrowserAction(id: string): boolean {
  return (
    id.startsWith('plugin.computer.desktop_') ||
    id.startsWith('plugin.computer.console_unlock') ||
    isComputerIosAction(id)
  );
}

export function intentBoosts(
  query: string,
  normalized: string,
  descriptor: CapabilityDescriptor,
): Array<{ label: string; score: number }> {
  const capabilityId = descriptor.capabilityId;
  const semanticCapabilities = new Set(descriptor.semanticCapabilities ?? []);
  const boosts: Array<{ label: string; score: number }> = [];
  // Strong execution/continuation intent routes to existing core owners, not
  // unrelated plugins that merely contain generic words such as "agent".
  const executionIntent =
    /\b(execution lifecycle|durable jobs?|process status|job status|task status|task tracking|execution recovery|agent delegation|execution state|resume task|continuation)\b/.test(
      normalized,
    ) || /执行状态|任务状态|任务进度|执行恢复|任务续接|继续任务|持久化任务/.test(query);
  if (executionIntent) {
    if (capabilityId === 'controller.status') boosts.push({ label: 'execution-status', score: 105 });
    if (capabilityId === 'controller.self_healing') boosts.push({ label: 'execution-recovery', score: 90 });
    if (capabilityId === 'controller.project_semantics') boosts.push({ label: 'continuation-context', score: 80 });
  }
  const projectResolutionIntent =
    /\b(project resolv(e|er|ing)|project resolution|repository resolution|resolve project|identify project|project alias|repository tags?)\b/.test(
      normalized,
    ) || /项目识别|项目解析|识别项目|仓库识别|仓库标签|项目别名/.test(query);
  if (projectResolutionIntent && capabilityId === 'controller.project_semantics') {
    boosts.push({ label: 'project-resolution', score: executionIntent ? 10 : 130 });
  }
  const appleDevelopmentIntent = /\b(xcode|provision|provisioning|signing|developer account|apple developer)\b/.test(
    normalized,
  );
  if (appleDevelopmentIntent) {
    if (capabilityId === 'platform.ios') boosts.push({ label: 'apple-development', score: 90 });
    if (capabilityId.startsWith('plugin.ios.')) boosts.push({ label: 'apple-development', score: 72 });
    if (capabilityId === 'plugin.app_store_connect.auth_status') boosts.push({ label: 'apple-development', score: 88 });
    else if (capabilityId === 'plugin.app_store_connect.configure')
      boosts.push({ label: 'apple-development', score: 82 });
    else if (capabilityId.startsWith('plugin.app_store_connect.'))
      boosts.push({ label: 'apple-development', score: 28 });
    if (semanticCapabilities.has(COMPUTER_OBSERVE_CAPABILITY))
      boosts.push({ label: 'xcode-computer-observe', score: 78 });
    if (semanticCapabilities.has(COMPUTER_INPUT_CAPABILITY)) boosts.push({ label: 'xcode-computer-input', score: 74 });
    if (semanticCapabilities.has(COMPUTER_CAPTURE_CAPABILITY))
      boosts.push({ label: 'xcode-computer-capture', score: 44 });
  }

  const browserLoginIntent =
    normalized.includes('browser') && /\b(login|log in|signin|sign in|auth|authentication|session)\b/.test(normalized);
  if (browserLoginIntent) {
    if (semanticCapabilities.has(COMPUTER_OBSERVE_CAPABILITY))
      boosts.push({ label: 'browser-computer-observe', score: 90 });
    if (semanticCapabilities.has(COMPUTER_INPUT_CAPABILITY))
      boosts.push({ label: 'browser-computer-input', score: 82 });
  }

  // Bilingual domain aliases for Chinese/English capability discovery.
  if (/邮件|发信|收件|草稿|邮箱|\b(email|mail|inbox|smtp|imap)\b/.test(query.toLowerCase())) {
    if (
      capabilityId.startsWith('plugin.gmail.') ||
      capabilityId.startsWith('plugin.resend.') ||
      capabilityId.startsWith('plugin.agentmail.')
    ) {
      boosts.push({ label: 'email-domain', score: 56 });
    }
  }
  if (/日历|日程|会议|预约|\b(calendar|schedule|meeting)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.google_calendar.')) {
      boosts.push({ label: 'calendar-domain', score: 60 });
    }
  }
  if (/待办|任务清单|\b(todo|checklist|google tasks)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.google_tasks.')) {
      boosts.push({ label: 'tasks-domain', score: 60 });
    }
  }
  if (
    /桌面|截图|截屏|屏幕|点击|鼠标|键盘|窗口|电脑|操作电脑|控制电脑|\b(desktop|computer|gui|screenshot|screen|click|mouse|keyboard)\b/.test(
      query.toLowerCase(),
    )
  ) {
    if (PRIMARY_DESKTOP_COMPUTER_ACTIONS.has(capabilityId)) {
      boosts.push({ label: 'desktop-domain', score: 66 });
    } else if (LEGACY_V1_DESKTOP_COMPUTER_ACTIONS.has(capabilityId)) {
      boosts.push({ label: 'desktop-domain-legacy', score: 42 });
    } else if (capabilityId.startsWith('plugin.computer.desktop_')) {
      boosts.push({ label: 'desktop-domain', score: 54 });
    }
  }
  if (/浏览器|网页|标签页|chrome|vivaldi|\b(browser|webpage|tab|playwright)\b/.test(query.toLowerCase())) {
    if (
      (capabilityId.startsWith('plugin.computer.') && !isComputerNonBrowserAction(capabilityId)) ||
      capabilityId.startsWith('plugin.browser.')
    ) {
      boosts.push({ label: 'browser-domain', score: 48 });
    }
  }
  if (/模拟器|真机|打包|编译|\b(simulator|iphone|ios)\b/.test(query.toLowerCase())) {
    if (
      capabilityId === 'platform.ios' ||
      capabilityId.startsWith('plugin.ios.') ||
      isComputerIosAction(capabilityId)
    ) {
      boosts.push({ label: 'ios-domain', score: 56 });
    }
  }
  if (/审核|上架|app store|testflight|\basc\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.app_store_connect.')) {
      boosts.push({ label: 'asc-domain', score: 56 });
    }
  }
  if (/插件|能力|诊断插件|\b(plugin|plugins)\b/.test(query.toLowerCase())) {
    if (capabilityId === 'controller.plugins' || capabilityId.startsWith('plugin.plugin_management.')) {
      boosts.push({ label: 'plugin-management-domain', score: 56 });
    }
  }
  if (/本地文件|目录|文件夹|finder|\b(local file|finder)\b/.test(query.toLowerCase())) {
    if (capabilityId.startsWith('plugin.local_system.')) {
      boosts.push({ label: 'local-system-domain', score: 56 });
    }
  }
  if (/\bmcp\b|external mcp|外部工具|外部\s*mcp/i.test(query)) {
    if (capabilityId.startsWith('mcp.')) {
      boosts.push({ label: 'external-mcp-domain', score: 70 });
    }
  }
  if (/\b(connector|webhook)\b|连接器|声明式/i.test(query)) {
    if (capabilityId.startsWith('connector.')) {
      boosts.push({ label: 'declarative-connector-domain', score: 70 });
    }
  }
  return boosts;
}
