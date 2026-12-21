#!/usr/bin/env node
/**
 * Open-source generalizability & anti-hardcoding gate for tracked files.
 *
 * Unlike `check-platform-support.mjs` (which excludes `apps/` and `scripts/`),
 * this checker scans `src/`, `apps/`, `scripts/`, `packages/`, and `adapters/`
 * using a shrink-only baseline ratchet so legacy findings are tracked without
 * breaking existing CI while ANY new personal/vendor/CJK hardcoding fails fast.
 *
 * Optional maintainer-local denylist:
 *   Set FORGE_OSS_PERSONAL_DENYLIST=/path/to/denylist.txt (or place a file at
 *   ~/.forge/controller/oss-personal-denylist.txt) with one case-insensitive
 *   literal string per line (# comments allowed). Matched tokens are never
 *   printed — only rule id, path, line number, and count.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = resolve(root, 'scripts/oss-generalizability-baseline.json');
const args = new Set(process.argv.slice(2));
const writeBaseline = args.has('--write-baseline');
const runSelfTest = args.has('--self-test');

const SCAN_ROOT_PREFIXES = ['src/', 'apps/', 'scripts/', 'packages/', 'adapters/'];
const SKIP_EXTENSIONS = /\.(png|svg|jpg|jpeg|gif|webp|ico|pdf|lock|strings|xcassets|woff2?|ttf|dylib|a|so)$/i;
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|(?:^|[._-])(?:test|tests|spec)\.(?:[cm]?[jt]sx?|swift|rs|py|sh)$|_tests?\.rs$|(?:^|\/)tests\.rs$/i;

const SYNTHETIC_PATH_ALLOWLIST = new Set(['apps/desktop-native/Tests/ForgeNativeTests/NativeWorkspaceTests.swift']);

const STRUCTURAL_RULES = [
  {
    id: 'rust-hardcoded-cjk',
    appliesTo: (p) => /^apps\/desktop-native\/bridge\/src\/.*\.rs$/.test(p) && !TEST_FILE_PATTERN.test(p),
    pattern: /"[^"\n]*[\u4e00-\u9fff][^"\n]*"/g,
    hint: 'Return a stable ASCII error/finding code from Rust and localize it in Localizable.strings.',
  },
  {
    id: 'personal-macos-path',
    appliesTo: (p) => !TEST_FILE_PATTERN.test(p) && p !== 'scripts/check-oss-generalizability.mjs',
    pattern: /\/Users\/(?!example\/|test\/|your-user\/|username\/)[A-Za-z0-9._-]+\//g,
    hint: 'Replace hardcoded /Users/<name>/ paths with os.homedir() / config discovery.',
  },
  {
    id: 'personal-linux-path',
    appliesTo: (p) => !TEST_FILE_PATTERN.test(p) && p !== 'scripts/check-oss-generalizability.mjs',
    pattern: /\/home\/(?!example\/|user\/|runner\/|username\/)[A-Za-z0-9._-]+\//g,
    hint: 'Replace hardcoded /home/<name>/ paths with os.homedir() / config discovery.',
  },
  {
    id: 'hardcoded-signing-identity',
    appliesTo: (p) => !TEST_FILE_PATTERN.test(p) && p !== 'scripts/check-oss-generalizability.mjs',
    pattern: /Developer ID Application:\s*[A-Za-z][^\n"']*\([A-Z0-9]{10}\)/g,
    hint: 'Read code-signing identity and Team ID from env vars (e.g. CODESIGN_IDENTITY / APPLE_TEAM_ID).',
  },
  {
    id: 'codex-chatgpt-default-fallback',
    appliesTo: (p) => !TEST_FILE_PATTERN.test(p) && p !== 'scripts/check-oss-generalizability.mjs',
    pattern: /(?:\?\?|unwrap_or(?:_else)?\([^)]*)\s*"codex_chatgpt"/g,
    hint: 'Keep codex_chatgpt as an optional adapter; default to a provider-neutral state or user selection.',
  },
];

function loadLocalDenylist() {
  const configured = process.env.FORGE_OSS_PERSONAL_DENYLIST?.trim();
  const defaultPath = resolve(os.homedir(), '.forge', 'controller', 'oss-personal-denylist.txt');
  const candidate = configured || (existsSync(defaultPath) ? defaultPath : '');
  if (!candidate || !existsSync(candidate)) return [];
  return readFileSync(candidate, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => line.length >= 3)
    .map((literal) => literal.toLowerCase());
}

function scanTextForRules(relPath, content, denylist) {
  const counts = {};
  const lines = [];
  for (const rule of STRUCTURAL_RULES) {
    if (!rule.appliesTo(relPath)) continue;
    rule.pattern.lastIndex = 0;
    const matches = content.match(rule.pattern);
    if (matches && matches.length > 0) {
      counts[rule.id] = matches.length;
    }
  }
  if (denylist.length > 0 && !TEST_FILE_PATTERN.test(relPath) && relPath !== 'scripts/check-oss-generalizability.mjs') {
    const fileLines = content.split(/\r?\n/);
    let hits = 0;
    for (let i = 0; i < fileLines.length; i += 1) {
      const lower = fileLines[i].toLowerCase();
      for (const token of denylist) {
        if (lower.includes(token)) {
          hits += 1;
          lines.push({ rule: 'local-denylist', path: relPath, line: i + 1 });
          break;
        }
      }
    }
    if (hits > 0) counts['local-denylist'] = hits;
  }
  return { counts, lines };
}

function selfTest() {
  const badSamples = [
    { path: 'apps/desktop-native/bridge/src/sample.rs', text: 'let msg = "硬编码中文";', expect: 'rust-hardcoded-cjk' },
    { path: 'src/runtime/sample.ts', text: 'const p = "/Users/alice/dev/app";', expect: 'personal-macos-path' },
    {
      path: 'scripts/sample.sh',
      text: 'SIGN="Developer ID Application: Alice Example (ABCDE12345)"',
      expect: 'hardcoded-signing-identity',
    },
    {
      path: 'apps/desktop-native/Sources/ForgeNative/Sample.swift',
      text: 'let p = x ?? "codex_chatgpt"',
      expect: 'codex-chatgpt-default-fallback',
    },
  ];
  for (const s of badSamples) {
    const { counts } = scanTextForRules(s.path, s.text, []);
    if (!counts[s.expect]) {
      console.error(`[oss-generalizability] self-test FAIL: missed ${s.expect} in ${s.path}`);
      process.exit(1);
    }
  }
  const safe = scanTextForRules('src/runtime/sample.ts', 'const p = "/Users/example/dev";', []);
  if (Object.keys(safe.counts).length > 0) {
    console.error('[oss-generalizability] self-test FAIL: false positive on synthetic /Users/example/');
    process.exit(1);
  }
  const deny = scanTextForRules('scripts/sample.ts', 'const repo = "SecretPortfolioApp";', ['secretportfolioapp']);
  if (!deny.counts['local-denylist']) {
    console.error('[oss-generalizability] self-test FAIL: missed local-denylist token');
    process.exit(1);
  }
  console.log('[oss-generalizability] self-test OK');
}

if (runSelfTest) {
  selfTest();
  process.exit(0);
}

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean)
  .filter((p) => SCAN_ROOT_PREFIXES.some((prefix) => p.startsWith(prefix)))
  .filter((p) => !SKIP_EXTENSIONS.test(p))
  .filter((p) => !SYNTHETIC_PATH_ALLOWLIST.has(p));

const denylist = loadLocalDenylist();
const current = {};
const denylistHits = [];

for (const relPath of tracked) {
  const abs = resolve(root, relPath);
  if (!existsSync(abs)) continue;
  let content;
  try {
    content = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  if (content.includes('\0')) continue;
  const { counts, lines } = scanTextForRules(relPath, content, denylist);
  for (const [ruleId, count] of Object.entries(counts)) {
    current[ruleId] ??= {};
    current[ruleId][relPath] = count;
  }
  denylistHits.push(...lines);
}

if (writeBaseline) {
  const sorted = {};
  for (const ruleId of Object.keys(current).sort()) {
    if (ruleId === 'local-denylist') continue; // never persist private local denylist entries
    sorted[ruleId] = {};
    for (const filePath of Object.keys(current[ruleId]).sort()) {
      sorted[ruleId][filePath] = current[ruleId][filePath];
    }
  }
  const payload = {
    schemaVersion: 1,
    description:
      'Shrink-only baseline for open-source generalizability checks. Do NOT add new files or raise counts; lower or remove entries as legacy hardcoding is cleaned up.',
    rules: sorted,
  };
  writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[oss-generalizability] wrote baseline: ${baselinePath}`);
  process.exit(0);
}

const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, 'utf8')).rules ?? {}) : {};

const failures = [];
const improvements = [];

for (const ruleId of Object.keys(current).sort()) {
  if (ruleId === 'local-denylist') continue;
  const ruleDef = STRUCTURAL_RULES.find((r) => r.id === ruleId);
  const baseFiles = baseline[ruleId] ?? {};
  for (const [filePath, count] of Object.entries(current[ruleId])) {
    const allowed = Number(baseFiles[filePath] ?? 0);
    if (count > allowed) {
      failures.push(`[${ruleId}] ${filePath}: count=${count} > baseline=${allowed}. ${ruleDef?.hint ?? ''}`.trim());
    } else if (count < allowed) {
      improvements.push(`[${ruleId}] ${filePath}: ${allowed} -> ${count}`);
    }
  }
}

for (const hit of denylistHits) {
  failures.push(`[local-denylist] ${hit.path}:${hit.line} matched a local maintainer denylist token (redacted).`);
}

if (improvements.length > 0) {
  console.log(
    `[oss-generalizability] ${improvements.length} legacy finding(s) reduced — consider running --write-baseline to tighten the ratchet.`,
  );
}

if (failures.length > 0) {
  console.error('[oss-generalizability] FAIL: new personal/vendor/CJK hardcoding detected (see AGENTS.md):');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

const totalBaselineFiles = Object.values(baseline).reduce((sum, map) => sum + Object.keys(map).length, 0);
console.log(
  `[oss-generalizability] OK (scanned=${tracked.length}, baselineEntries=${totalBaselineFiles}, localDenylist=${denylist.length > 0 ? 'enabled' : 'none'})`,
);
