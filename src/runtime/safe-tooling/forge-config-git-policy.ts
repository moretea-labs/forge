import { existsSync, lstatSync } from 'fs';
import { join } from 'path';

export interface ForgeConfigGitPolicyRule {
  path: string;
  category:
    | 'declarative_config'
    | 'validation_gate'
    | 'mobile_contract'
    | 'local_grant'
    | 'runtime_cache'
    | 'review_artifact'
    | 'controller_symlink'
    | 'local_credentials';
  reason: string;
}

export interface ForgeConfigGitPolicy {
  schemaVersion: 1;
  trackInGit: readonly ForgeConfigGitPolicyRule[];
  keepIgnored: readonly ForgeConfigGitPolicyRule[];
}

export interface ForgeConfigGitPolicyEntryStatus extends ForgeConfigGitPolicyRule {
  exists: boolean;
  isSymlink: boolean;
}

export interface RepositoryForgeConfigGitPolicyReport {
  repoRoot: string;
  trackedRecommended: ForgeConfigGitPolicyEntryStatus[];
  ignoredRecommended: ForgeConfigGitPolicyEntryStatus[];
  gitCommitReminder: string[];
}

export const FORGE_CONFIG_GIT_POLICY: ForgeConfigGitPolicy = {
  schemaVersion: 1,
  trackInGit: [
    {
      path: '.forge/ios-workflow.json',
      category: 'declarative_config',
      reason: 'Shared declarative iOS project, preview, test, signing, and scheduling configuration.',
    },
    {
      path: '.forge/checks.json',
      category: 'validation_gate',
      reason: 'Repository-specific validation gate commands and check contracts.',
    },
    {
      path: '.forge/mobile-intents.json',
      category: 'mobile_contract',
      reason: 'Repository-shared mobile UI intent contracts when present.',
    },
  ],
  keepIgnored: [
    {
      path: '.forge/external-filesystem-grants.json',
      category: 'local_grant',
      reason: 'Host-specific external filesystem authorization grants.',
    },
    {
      path: '.forge/ios/',
      category: 'runtime_cache',
      reason: 'Local Xcode DerivedData, build reports, xcresult bundles, screenshots, and simulator logs.',
    },
    {
      path: '.forge/review-artifacts/',
      category: 'review_artifact',
      reason: 'Local review screenshots, traces, and ephemeral verification artifacts.',
    },
    {
      path: '.forge/browser',
      category: 'controller_symlink',
      reason: 'Symlink to controller-managed browser runtime state.',
    },
    {
      path: '.forge/interactions',
      category: 'controller_symlink',
      reason: 'Symlink to controller-managed device/browser interaction state.',
    },
    {
      path: '.forge/plugins',
      category: 'controller_symlink',
      reason: 'Symlink or local state for controller-managed plugin runtime.',
    },
    {
      path: '.forge/*.local.json',
      category: 'local_credentials',
      reason: 'Machine-local overrides and non-shared runtime settings.',
    },
    {
      path: '.forge/*.tokens.json',
      category: 'local_credentials',
      reason: 'Machine-local OAuth/session tokens and credentials.',
    },
    {
      path: '.forge/worktrees/',
      category: 'runtime_cache',
      reason: 'Local worktree metadata and runtime scratch directories.',
    },
    {
      path: '.forge/artifacts/',
      category: 'review_artifact',
      reason: 'Local ephemeral runtime artifacts.',
    },
  ],
};

function inspectRulePath(repoRoot: string, rule: ForgeConfigGitPolicyRule): ForgeConfigGitPolicyEntryStatus {
  const cleanRel = rule.path.replace(/\/+$/, '');
  if (cleanRel.includes('*')) {
    return {
      ...rule,
      exists: false,
      isSymlink: false,
    };
  }
  const fullPath = join(repoRoot, cleanRel);
  try {
    const stat = lstatSync(fullPath);
    return {
      ...rule,
      exists: true,
      isSymlink: stat.isSymbolicLink(),
    };
  } catch {
    return {
      ...rule,
      exists: existsSync(fullPath),
      isSymlink: false,
    };
  }
}

export function inspectRepositoryForgeConfigGitPolicy(repoRoot: string): RepositoryForgeConfigGitPolicyReport {
  const trackedRecommended = FORGE_CONFIG_GIT_POLICY.trackInGit.map((rule) => inspectRulePath(repoRoot, rule));
  const ignoredRecommended = FORGE_CONFIG_GIT_POLICY.keepIgnored.map((rule) => inspectRulePath(repoRoot, rule));
  const gitCommitReminder = trackedRecommended.map((entry) =>
    entry.exists
      ? `${entry.path} (present — commit to Git to share across hosts and prevent loss)`
      : `${entry.path} (recommended shared config — commit to Git when created)`,
  );
  return {
    repoRoot,
    trackedRecommended,
    ignoredRecommended,
    gitCommitReminder,
  };
}
