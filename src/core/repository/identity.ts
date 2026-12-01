import { createHash, randomUUID } from 'crypto';
import { basename } from 'path';

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeRemoteUrl(input: string | undefined): string | undefined {
  const raw = input?.trim();
  if (!raw) return undefined;

  const scpLike = /^(?:([^@\s]+)@)?([^:/\s]+):(.+)$/.exec(raw);
  const expanded =
    scpLike && !raw.includes('://') ? `ssh://${scpLike[1] ? `${scpLike[1]}@` : ''}${scpLike[2]}/${scpLike[3]}` : raw;

  try {
    const url = new URL(expanded);
    const host = url.hostname.toLowerCase();
    const port = url.port ? `:${url.port}` : '';
    const path = decodeURIComponent(url.pathname)
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+/, '')
      .toLowerCase();
    if (!host || !path) return undefined;
    return `${host}${port}/${path}`;
  } catch (_error) {
    return raw
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .toLowerCase();
  }
}

export function stableRemoteRepoId(canonicalRemote: string): string {
  return `repo_${digest(`remote\0${canonicalRemote}`).slice(0, 24)}`;
}

/**
 * Stable logical source identity. Unlike repoId, this intentionally ignores the
 * physical Git common directory so independent Mac/WSL/local clones of one
 * canonical network source can be grouped without sharing physical authority.
 */
export function stableRepositorySourceId(canonicalRemote: string | undefined, fallbackRepoId: string): string {
  const normalized = normalizeRemoteUrl(canonicalRemote);
  const portable = normalized && /^[A-Za-z0-9.-]+(?::\d+)?\/.+/.test(normalized) ? normalized : undefined;
  return portable
    ? 'source_' + digest('source\0' + portable).slice(0, 24)
    : 'source_local_' + digest('local-source\0' + fallbackRepoId).slice(0, 24);
}

/** Portable Project identity: stable across ForgeInstance/repository registrations for the same canonical remote. */
export function stablePortableProjectId(canonicalRemote: string): string {
  const normalized = normalizeRemoteUrl(canonicalRemote);
  if (!normalized) throw new Error('PROJECT_REMOTE_IDENTITY_REQUIRED');
  return `project_${digest(`project\0${normalized}`).slice(0, 24)}`;
}

export function portableProjectSourceFingerprint(canonicalRemote: string): string {
  const normalized = normalizeRemoteUrl(canonicalRemote);
  if (!normalized) throw new Error('PROJECT_REMOTE_IDENTITY_REQUIRED');
  return digest(`project-source\0${normalized}`);
}

export function newLocalRepoId(): string {
  return `repo_local_${randomUUID().replace(/-/g, '')}`;
}

export function stableCheckoutId(repoId: string, canonicalRoot: string): string {
  return `checkout_${digest(`${repoId}\0${canonicalRoot}`).slice(0, 24)}`;
}

export function stableWorktreeId(repoId: string, canonicalRoot: string): string {
  return `worktree_${digest(`${repoId}\0${canonicalRoot}`).slice(0, 24)}`;
}

export function parseGitHubRemote(canonicalRemote: string | undefined): { owner: string; repo: string } | undefined {
  if (!canonicalRemote) return undefined;
  const match = /^github\.com\/([^/]+)\/([^/]+)$/i.exec(canonicalRemote);
  if (!match) return undefined;
  return { owner: match[1], repo: match[2] };
}

export function inferDisplayName(root: string, canonicalRemote?: string): string {
  const remoteName = canonicalRemote?.split('/').at(-1)?.trim();
  return remoteName || basename(root) || 'repository';
}
