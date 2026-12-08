import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertCommandPathOperandsStayInRepository,
  assertRepositoryCommandBoundedSourceSearch,
  assertRepositoryCommandInputAllowed,
  assertRepositoryCommandNoPluginExecutionBypass,
  assertRepositoryCommandStableHostIdentity,
} from '../../src/runtime/repositories/command-scope';

describe('repository command stable macOS host identity', () => {
  test('rejects direct and shell-wrapped TCC-sensitive tools', () => {
    const denied: Array<string | string[]> = [
      ['/usr/bin/osascript', '-e', 'tell application "Google Chrome" to get URL of active tab of front window'],
      ['/usr/sbin/screencapture', '-x', 'capture.png'],
      `osascript <<'APPLESCRIPT'\ntell application "Google Chrome" to get URL of active tab of front window\nAPPLESCRIPT`,
      [
        'bash',
        '-lc',
        `osascript <<'APPLESCRIPT'\ntell application "Google Chrome" to get URL of active tab of front window\nAPPLESCRIPT`,
      ],
      ['zsh', '-c', '/usr/sbin/screencapture -x capture.png'],
    ];

    for (const command of denied) {
      expect(() => assertRepositoryCommandStableHostIdentity(command)).toThrow(
        /COMMAND_POLICY_DENIED: .*macOS TCC-sensitive.*stable Forge Desktop Operator\/browser capability/,
      );
    }
  });

  test('rejects inline eval that bypasses typed Forge plugin execution while preserving ordinary eval', () => {
    const browserSource = `import { executeBrowserPluginAction } from './src/runtime/plugins/browser-adapter'; await executeBrowserPluginAction({});`;
    const storeSource = `import { submitAssistantPluginAction } from './src/runtime/plugins/store'; await submitAssistantPluginAction({});`;
    const genericSource = `import { executeAssistantPluginAction } from './src/runtime/plugins/first-party-registry'; await executeAssistantPluginAction({});`;
    const denied: Array<string | string[]> = [
      ['bun', '-e', browserSource],
      ['node', '--eval', storeSource],
      ['zsh', '-c', `bun -e ${JSON.stringify(genericSource)}`],
      `node --eval ${JSON.stringify(browserSource)}`,
    ];
    for (const command of denied) {
      expect(() => assertRepositoryCommandNoPluginExecutionBypass(command)).toThrow(
        'PLUGIN_ACTION_EXECUTION_REQUIRES_TYPED_PLUGIN_TOOL',
      );
    }

    expect(() =>
      assertRepositoryCommandNoPluginExecutionBypass(['node', '-e', 'process.stdout.write("ok")']),
    ).not.toThrow();
    expect(() =>
      assertRepositoryCommandNoPluginExecutionBypass([
        'bun',
        '-e',
        `import './src/runtime/plugins/browser-adapter'; console.log('manifest only')`,
      ]),
    ).not.toThrow();
    expect(() =>
      assertRepositoryCommandNoPluginExecutionBypass([
        'bun',
        '-e',
        `const executeBrowserPluginAction = 'documentation string'; console.log(executeBrowserPluginAction)`,
      ]),
    ).not.toThrow();
  });

  test('rejects unbounded recursive grep that can scan Xcode DerivedData/CompilationCache (#731)', () => {
    const denied: Array<string | string[]> = [
      ['grep', '-rn', 'struct MedicationWithInventory', 'ios/'],
      ['/usr/bin/grep', '-R', 'needle', '.'],
      ['egrep', '--recursive', 'pattern', 'src/'],
      'grep -rn -C 5 brandSelection.search.field ios/',
      ['zsh', '-c', 'grep -rn foo docs/ scripts/ .forge/'],
      'grep -rn --exclude-dir=DerivedData foo ios/',
    ];
    for (const command of denied) {
      expect(() => assertRepositoryCommandBoundedSourceSearch(command)).toThrow('COMMAND_UNBOUNDED_RECURSIVE_GREP');
    }

    const allowed: Array<string | string[]> = [
      ['rg', '-n', 'struct MedicationWithInventory', 'ios/'],
      ['git', 'grep', 'struct MedicationWithInventory', 'ios/'],
      ['grep', '-n', 'needle', 'src/index.ts'],
      'cat README.md | grep forge',
      'echo "grep -rn foo ios/"',
      'grep -rn --exclude-dir=DerivedData --exclude-dir=CompilationCache.noindex --exclude-dir=build foo ios/',
      [
        'grep',
        '-rn',
        '--exclude-dir',
        'DerivedData',
        '--exclude-dir',
        'CompilationCache.noindex',
        '--exclude-dir',
        'build',
        'foo',
        'ios/',
      ],
    ];
    for (const command of allowed) {
      expect(() => assertRepositoryCommandBoundedSourceSearch(command)).not.toThrow();
    }
  });

  test('does not reject ordinary repository text searches that mention TCC tools', () => {
    expect(assertRepositoryCommandStableHostIdentity(['rg', '-n', 'osascript|screencapture', 'src']).kind).toBe('argv');
    expect(assertRepositoryCommandStableHostIdentity('rg -n "osascript|screencapture" src').kind).toBe('shell');
  });

  test('allows Git index-only removal of a repository symlink without weakening filesystem symlink fences', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-command-scope-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'forge-command-scope-outside-'));
    try {
      writeFileSync(join(outside, 'value.txt'), 'outside\n');
      symlinkSync(outside, join(root, 'runtime-link'), 'dir');
      const canonicalRoot = realpathSync(root);
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(['git', 'update-index', '--force-remove', '--', 'runtime-link']),
          canonicalRoot,
          canonicalRoot,
        ),
      ).not.toThrow();
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(['git', 'rm', '--cached', '--', 'runtime-link']),
          canonicalRoot,
          canonicalRoot,
        ),
      ).not.toThrow();
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(['cat', 'runtime-link/value.txt']),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/COMMAND_SCOPE_DENIED: command operand escapes repository root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('allows only exact null-device output redirection without weakening external path fences', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-command-null-device-'));
    try {
      const canonicalRoot = realpathSync(root);
      symlinkSync('/dev/null', join(root, 'null-link'));

      for (const command of [
        'ls -d .codegraph .agent 2>/dev/null',
        'ls -d .codegraph .agent 2> /dev/null',
        'pwd && git status --short && ls -d .codegraph .agent 2>/dev/null; cat AGENTS.md',
      ]) {
        expect(() =>
          assertCommandPathOperandsStayInRepository(
            assertRepositoryCommandInputAllowed(command),
            canonicalRoot,
            canonicalRoot,
          ),
        ).not.toThrow();
      }

      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed('cat /dev/null'),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/EXTERNAL_FILESYSTEM_GRANT_REQUIRED/);
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed('ls -d .codegraph 2>/dev/null-shadow'),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/COMMAND_SCOPE_DENIED: external writes are not allowed/);
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed('cat null-link'),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/COMMAND_SCOPE_DENIED: command operand escapes repository root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('does not classify regex source data as an external path and still denies real external paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-command-regex-source-'));
    try {
      const canonicalRoot = realpathSync(root);
      const inline = assertRepositoryCommandInputAllowed(['node', '-e', '/^(?:无法加载此.../']);
      expect(() => assertCommandPathOperandsStayInRepository(inline, canonicalRoot, canonicalRoot)).not.toThrow();

      const heredoc = ["node - <<'JS'", '/^(?:无法加载此.../', 'JS'].join('\n');
      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(heredoc),
          canonicalRoot,
          canonicalRoot,
        ),
      ).not.toThrow();

      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed("printf '%s' '/tmp/forge-command-scope-string-data'"),
          canonicalRoot,
          canonicalRoot,
        ),
      ).not.toThrow();

      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed('printf value > /tmp/forge-command-scope-external-write'),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/COMMAND_SCOPE_DENIED: external writes are not allowed/);

      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(['cat', '/tmp/forge-command-scope-external-read']),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/EXTERNAL_FILESYSTEM_GRANT_REQUIRED/);

      expect(() =>
        assertCommandPathOperandsStayInRepository(
          assertRepositoryCommandInputAllowed(['cat', '/tmp/forge+external-directory/']),
          canonicalRoot,
          canonicalRoot,
        ),
      ).toThrow(/EXTERNAL_FILESYSTEM_GRANT_REQUIRED/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('treats nested shells and inline interpreters as ordinary repository command shapes', () => {
    const shell = ['bash', '-lc', 'printf local > marker.txt'];
    const inline = ['bun', '-e', 'console.log("ok")'];
    expect(assertRepositoryCommandInputAllowed(shell).kind).toBe('argv');
    expect(assertRepositoryCommandInputAllowed(inline).kind).toBe('argv');
    expect(assertRepositoryCommandInputAllowed(shell, { allowOpaqueLocalScript: true }).kind).toBe('argv');
    expect(assertRepositoryCommandStableHostIdentity(inline).kind).toBe('argv');
  });
});
