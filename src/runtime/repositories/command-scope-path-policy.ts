import { isAbsolute, relative } from 'path';
import type { ExternalFilesystemGrant } from '../safe-tooling/external-filesystem';
import { externalFilesystemGrantExpired } from '../safe-tooling/external-filesystem';

export type RepositoryCommandExternalPathOperation =
  | 'external_read'
  | 'external_copy_into_workspace'
  | 'controller_local_effect';

export function sensitivePathDenied(canonicalPath: string): boolean {
  const lower = canonicalPath.toLowerCase();
  return [
    '/.ssh',
    '/.gnupg',
    '/library/keychains',
    '/library/application support/google/chrome/default/cookies',
    '/library/application support/google/chrome/default/network/cookies',
    '/library/application support/firefox/profiles',
    '/library/application support/1password',
    '/library/group containers/2bua8c4s2c.com.1password',
    '/.aws',
    '/.config/gcloud',
    '/.kube',
    '/id_rsa',
    '/id_dsa',
    '/id_ecdsa',
    '/id_ed25519',
  ].some((fragment) => lower.includes(fragment));
}

export function readOnlyProgram(program: string | undefined): boolean {
  return Boolean(
    program &&
      [
        'pwd',
        'ls',
        'rg',
        'grep',
        'egrep',
        'fgrep',
        'cat',
        'head',
        'tail',
        'wc',
        'sort',
        'uniq',
        'cut',
        'tr',
        'stat',
        'file',
        'basename',
        'dirname',
        'printf',
        'echo',
        'du',
        'df',
        'realpath',
        'readlink',
        'jq',
        'shasum',
        'sha256sum',
        'find',
      ].includes(program.toLowerCase()),
  );
}

export function grantCoversPath(
  grant: ExternalFilesystemGrant,
  canonicalPath: string,
  operation: RepositoryCommandExternalPathOperation,
): boolean {
  if (operation === 'controller_local_effect') return false;
  if (externalFilesystemGrantExpired(grant)) return false;
  if (operation === 'external_read' && grant.mode !== 'read') return false;
  if (operation === 'external_copy_into_workspace' && grant.mode !== 'copy_into_repo') return false;
  const rel = relative(grant.canonicalRoot, canonicalPath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel))
  );
}
