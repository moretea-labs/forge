/**
 * Unified Autonomy Core & Anti-Fork / Anti-Coupling Guardrails (ADR 0007).
 * Executed by scripts/check-runtime-architecture.mjs to prevent vertical business
 * coupling, regex-based safety guessing, or split-brain autonomy engines from creeping back.
 */
export function runAutonomyArchitectureGuardrails({ requireMissing, requireText, forbid, sourceFiles, failures }) {
  requireMissing('src/runtime/plugins/ios/agent-device-jd-search.ts');
  forbid(
    'src/runtime/plugins/ios-agent-device.ts',
    /agent_device_jd_search|agent-device-jd-search/,
    'vertical app-specific actions must not be hardcoded in core iOS driver',
  );
  forbid(
    'src/runtime/plugins/ios/agent-device-manifest.ts',
    /agent_device_jd_search/,
    'vertical app-specific actions must not be declared in core iOS manifest',
  );
  forbid(
    'src/runtime/autopilot/capability-guard.ts',
    /READONLY_PLUGIN_ACTION_RE|REMOTE_WRITE_CAPABILITY_ACTION_RE|DESTRUCTIVE_PLUGIN_ACTION_RE/,
    'autopilot capability guard must use explicit manifest risk metadata, not action-name regexes',
  );
  requireText('src/runtime/autopilot/system-prompt.ts', 'resolveEffectiveDelegationEnvelope');
  requireText('src/runtime/autopilot/runner.ts', 'buildAutopilotSystemPrompt');
  forbid(
    'src/runtime/autopilot/runner.ts',
    /Never perform remote-write or destructive actions\. Never push, publish, delete remotes, deploy, release/,
    'AutopilotRunner must not hardcode an implementation-only prompt contradicting DelegationEnvelope',
  );
  requireText('src/runtime/bots/conductor.ts', 'claimConductorUnit');
  requireText('src/runtime/bots/conductor.ts', 'releaseConductorUnit');
  requireText('src/runtime/bots/conductor.ts', 'activeUnitIds');
  requireMissing('apps/desktop-native/Sources/ForgeNative/UI/AgentSessionView.swift');
  requireMissing('apps/desktop-native/Sources/ForgeNative/UI/AgentSessionView+MessageRow.swift');
  forbid(
    'apps/desktop-native/Sources/ForgeNative/UI/BotWorkspaceView.swift',
    /AgentSessionView|clientMode/,
    'BotWorkspaceView must stay a single unified Mission surface without legacy Bot/Agent dual mode',
  );
  forbid(
    'apps/desktop-native/Sources/ForgeNative/DesignSystem/DetaillessNavigationModel.swift',
    /enum\s+ForgeClientMode/,
    'legacy ForgeClientMode dual-mode enum must stay retired',
  );
  for (const path of [...sourceFiles('src/runtime/plugins'), ...sourceFiles('src/runtime/bots')]) {
    if (/(?:jd-search|taobao|pinduoduo|xiaohongshu|tiktok|douyin|weibo|bilibili|wechat-moments|shopify)/i.test(path)) {
      failures.push(
        `${path} violates vertical-domain anti-coupling guardrail: move site/app-specific logic to external MCP servers, Playbooks, Workflow Packages, or Micro-Apps`,
      );
    }
  }
}
