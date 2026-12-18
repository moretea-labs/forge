import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'fs';
import { createHash } from 'crypto';
import { homedir } from 'os';
import { basename, dirname, join, relative } from 'path';
import {
  getRepository,
  selectRepositoryCheckout,
} from '../../repositories/registry';
import { readAgentExecutableReadinessSnapshot } from '../../agents/executable-resolver';
import type { AgentAuthenticationReadiness } from '../../agents/types';
import { ROUTES, allEvents } from '../../shared/hook-route-contract';

export type AgentExtensionScope = 'personal' | 'project';

export interface AgentSkillExtension {
  id: string;
  name: string;
  scope: AgentExtensionScope;
  source: string;
  filePath: string;
  description?: string;
  available: true;
}

export type InstalledPluginExtensionSource =
  | `personal:claude-plugin:${string}`
  | `personal:codex-plugin:${string}`;

export interface AgentCommandExtension {
  id: string;
  name: string;
  scope: AgentExtensionScope;
  source: 'project:.claude/commands' | 'personal:.claude/commands' | InstalledPluginExtensionSource;
  filePath: string;
  description?: string;
  argumentHint?: string;
  available: true;
}

export interface AgentProfileExtension {
  id: string;
  name: string;
  description: string;
  scope: AgentExtensionScope;
  source: 'project:.claude/agents' | 'personal:.claude/agents' | InstalledPluginExtensionSource;
  filePath: string;
  model?: string;
  available: true;
}

export interface AgentProfileConsultationContext {
  id: string;
  name: string;
  description: string;
  scope: AgentExtensionScope;
  source: AgentProfileExtension['source'];
  instructions: string;
  model?: string;
  contentSha256: string;
}

export interface AgentProfileConsultationResult {
  item: AgentProfileConsultationContext | null;
  missing: boolean;
}

export interface InvokedAgentCommandContext {
  id: string;
  name: string;
  scope: AgentExtensionScope;
  source: AgentCommandExtension['source'];
  prompt: string;
  description?: string;
  argumentHint?: string;
  contentSha256: string;
}

export interface InvokedAgentCommandResult {
  item: InvokedAgentCommandContext | null;
  missing: boolean;
}

export interface AgentHookExtension {
  id: string;
  event: string;
  routeId: string;
  matcher?: string;
  scripts: string[];
  presentScriptCount: number;
  configured: boolean;
  source: 'forge_hook_route_registry';
}

export interface SelectedAgentSkillContext {
  id: string;
  name: string;
  scope: AgentExtensionScope;
  source: string;
  instructions: string;
  contentSha256: string;
}

export interface SelectedAgentSkillContextResult {
  items: SelectedAgentSkillContext[];
  missingIds: string[];
}

export interface AgentExecutorExtension {
  id: 'codex' | 'claude';
  name: string;
  source: 'controller_readiness_snapshot';
  found: boolean;
  ready: boolean;
  authenticationReadiness: AgentAuthenticationReadiness;
  version?: string;
  executablePath?: string;
  lastProbeAt?: string;
  errorCode?: string;
}

export interface AgentExtensionInventory {
  schemaVersion: 1;
  repoId: string;
  checkoutId?: string;
  skills: {
    items: AgentSkillExtension[];
    projectCount: number;
    personalCount: number;
    rootsChecked: string[];
  };
  agents: {
    items: AgentExecutorExtension[];
    readyCount: number;
    snapshotUpdatedAt?: string;
    status: 'confirmed' | 'unknown';
  };
  agentProfiles: {
    items: AgentProfileExtension[];
    projectCount: number;
    personalCount: number;
    rootsChecked: string[];
  };
  commands: {
    items: AgentCommandExtension[];
    projectCount: number;
    personalCount: number;
    rootsChecked: string[];
  };
  hooks: {
    items: AgentHookExtension[];
    routeCount: number;
    configuredRouteCount: number;
    eventCount: number;
  };
}

interface SkillRoot {
  root: string;
  scope: AgentExtensionScope;
  source: string;
  directOnly?: boolean;
}

function cleanFrontmatterValue(value: string): string | undefined {
  const normalized = value.trim().replace(/^['"]|['"]$/g, '').trim();
  return normalized || undefined;
}

function skillMetadata(filePath: string): { name?: string; description?: string } {
  try {
    if (statSync(filePath).size > 256 * 1024) return {};
    const source = readFileSync(filePath, 'utf8').slice(0, 32 * 1024);
    const frontmatter = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) return {};
    let name: string | undefined;
    let description: string | undefined;
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const nameMatch = line.match(/^\s*name\s*:\s*(.+?)\s*$/i);
      if (nameMatch && !name) name = cleanFrontmatterValue(nameMatch[1]);
      const descriptionMatch = line.match(/^\s*description\s*:\s*(.+?)\s*$/i);
      if (descriptionMatch && !description) description = cleanFrontmatterValue(descriptionMatch[1]);
    }
    return { name, description };
  } catch {
    return {};
  }
}

function stableSkillId(scope: AgentExtensionScope, identity: string): string {
  return 'skill:' + createHash('sha256').update(scope + '|' + identity).digest('hex').slice(0, 24);
}

function skillContentFingerprint(filePath: string): string | undefined {
  try {
    if (statSync(filePath).size > 256 * 1024) return undefined;
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return undefined;
  }
}

function skillFiles(root: string, directOnly = false): string[] {
  if (!existsSync(root)) return [];
  const direct = join(root, 'SKILL.md');
  const files = existsSync(direct) ? [direct] : [];
  if (directOnly) return files;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const candidate = join(root, entry.name, 'SKILL.md');
      if (existsSync(candidate)) files.push(candidate);
    }
  } catch {
    return files;
  }
  return files;
}

function listChildDirectoryNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => {
        if (entry.isDirectory()) return true;
        if (!entry.isSymbolicLink()) return false;
        try {
          return statSync(join(dir, entry.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

interface InstalledPluginExtensionRoot {
  root: string;
  scope: 'personal';
  source: InstalledPluginExtensionSource;
}

function installedPluginExtensionRoots(
  home: string,
  subdir: 'skills' | 'commands' | 'agents',
): InstalledPluginExtensionRoot[] {
  const roots: InstalledPluginExtensionRoot[] = [];
  const providers: Array<{ base: string; label: 'personal:claude-plugin' | 'personal:codex-plugin' }> = [
    { base: join(home, '.claude', 'plugins', 'cache'), label: 'personal:claude-plugin' },
    { base: join(home, '.codex', 'plugins', 'cache'), label: 'personal:codex-plugin' },
  ];
  for (const provider of providers) {
    if (!existsSync(provider.base)) continue;
    for (const marketplace of listChildDirectoryNames(provider.base)) {
      const marketplaceDir = join(provider.base, marketplace);
      for (const plugin of listChildDirectoryNames(marketplaceDir)) {
        const pluginDir = join(marketplaceDir, plugin);
        const versions = listChildDirectoryNames(pluginDir).sort((a, b) =>
          b.localeCompare(a, undefined, { numeric: true }),
        );
        for (const version of versions) {
          const targetDir = join(pluginDir, version, subdir);
          if (existsSync(targetDir)) {
            roots.push({
              root: targetDir,
              scope: 'personal',
              source: `${provider.label}:${plugin}`,
            });
            break;
          }
        }
      }
    }
  }
  return roots;
}

function installedPluginSkillRoots(home: string): SkillRoot[] {
  return installedPluginExtensionRoots(home, 'skills');
}

export function discoverAgentSkills(input: {
  home?: string;
  repositoryRoot: string;
}): { items: AgentSkillExtension[]; rootsChecked: string[] } {
  const home = input.home ?? homedir();
  const roots: SkillRoot[] = [
    { root: join(input.repositoryRoot, '.agents', 'skills'), scope: 'project', source: 'project:.agents/skills' },
    { root: join(input.repositoryRoot, '.codex', 'skills'), scope: 'project', source: 'project:.codex/skills' },
    { root: join(input.repositoryRoot, '.claude', 'skills'), scope: 'project', source: 'project:.claude/skills' },
    { root: join(input.repositoryRoot, 'skills'), scope: 'project', source: 'project:skills' },
    { root: input.repositoryRoot, scope: 'project', source: 'project:root', directOnly: true },
    { root: join(home, '.codex', 'skills'), scope: 'personal', source: 'personal:codex' },
    { root: join(home, '.claude', 'skills'), scope: 'personal', source: 'personal:claude' },
    { root: join(home, '.agents', 'skills'), scope: 'personal', source: 'personal:agents' },
    ...installedPluginSkillRoots(home),
  ];
  const seen = new Set<string>();
  const items: AgentSkillExtension[] = [];
  for (const root of roots) {
    for (const filePath of skillFiles(root.root, root.directOnly)) {
      let identity = filePath;
      try { identity = realpathSync(filePath); } catch {}
      const pathKey = 'path:' + identity;
      const contentFingerprint = skillContentFingerprint(filePath);
      const contentKey = contentFingerprint ? 'content:' + contentFingerprint : undefined;
      if (seen.has(pathKey) || (contentKey && seen.has(contentKey))) continue;
      seen.add(pathKey);
      if (contentKey) seen.add(contentKey);
      const metadata = skillMetadata(filePath);
      const directoryName = basename(dirname(filePath)) || 'skill';
      items.push({
        id: stableSkillId(root.scope, identity),
        name: metadata.name ?? directoryName,
        scope: root.scope,
        source: root.source,
        filePath,
        ...(metadata.description ? { description: metadata.description } : {}),
        available: true,
      });
      if (items.length >= 128) break;
    }
    if (items.length >= 128) break;
  }
  return { items, rootsChecked: roots.map((entry) => entry.root) };
}

function commandMetadata(filePath: string): {
  description?: string;
  argumentHint?: string;
} {
  try {
    if (statSync(filePath).size > 64 * 1024) return {};
    const source = readFileSync(filePath, 'utf8').slice(0, 32 * 1024);
    const frontmatter = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!frontmatter) return {};
    let description: string | undefined;
    let argumentHint: string | undefined;
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const descriptionMatch = line.match(/^\s*description\s*:\s*(.+?)\s*$/i);
      if (descriptionMatch && !description) description = cleanFrontmatterValue(descriptionMatch[1]);
      const hintMatch = line.match(/^\s*argument-hint\s*:\s*(.+?)\s*$/i);
      if (hintMatch && !argumentHint) argumentHint = cleanFrontmatterValue(hintMatch[1]);
    }
    return { description, argumentHint };
  } catch {
    return {};
  }
}

function commandBody(source: string): string {
  const frontmatter = source.match(/^---\s*\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return (frontmatter ? source.slice(frontmatter[0].length) : source).trim();
}

function agentProfileMetadata(filePath: string): {
  name?: string;
  description?: string;
  model?: string;
} {
  try {
    if (statSync(filePath).size > 64 * 1024) return {};
    const source = readFileSync(filePath, 'utf8').slice(0, 32 * 1024);
    const frontmatter = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!frontmatter) return {};
    let name: string | undefined;
    let description: string | undefined;
    let model: string | undefined;
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const nameMatch = line.match(/^\s*name\s*:\s*(.+?)\s*$/i);
      if (nameMatch && !name) name = cleanFrontmatterValue(nameMatch[1]);
      const descriptionMatch = line.match(/^\s*description\s*:\s*(.+?)\s*$/i);
      if (descriptionMatch && !description) description = cleanFrontmatterValue(descriptionMatch[1]);
      const modelMatch = line.match(/^\s*model\s*:\s*(.+?)\s*$/i);
      if (modelMatch && !model) model = cleanFrontmatterValue(modelMatch[1]);
    }
    return { name, description, model };
  } catch {
    return {};
  }
}

function stableAgentProfileId(scope: AgentExtensionScope, identity: string): string {
  return 'agent-profile:' + createHash('sha256').update(scope + '|' + identity).digest('hex').slice(0, 24);
}

function stableCommandId(scope: AgentExtensionScope, identity: string): string {
  return 'command:' + createHash('sha256').update(scope + '|' + identity).digest('hex').slice(0, 24);
}

function commandFiles(root: string, depth = 0): string[] {
  if (!existsSync(root) || depth > 4) return [];
  const files: string[] = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const candidate = join(root, entry.name);
      if (entry.isDirectory()) {
        files.push(...commandFiles(candidate, depth + 1));
        continue;
      }
      if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith('.md')) {
        files.push(candidate);
      }
      if (files.length >= 128) break;
    }
  } catch {
    return files;
  }
  return files;
}

export function discoverAgentProfiles(input: {
  home?: string;
  repositoryRoot: string;
}): { items: AgentProfileExtension[]; rootsChecked: string[] } {
  const home = input.home ?? homedir();
  const roots: Array<{
    root: string;
    scope: AgentExtensionScope;
    source: AgentProfileExtension['source'];
  }> = [
    {
      root: join(input.repositoryRoot, '.claude', 'agents'),
      scope: 'project',
      source: 'project:.claude/agents',
    },
    {
      root: join(home, '.claude', 'agents'),
      scope: 'personal',
      source: 'personal:.claude/agents',
    },
    ...installedPluginExtensionRoots(home, 'agents'),
  ];
  const seenIdentity = new Set<string>();
  const seenNames = new Set<string>();
  const items: AgentProfileExtension[] = [];
  for (const root of roots) {
    for (const filePath of commandFiles(root.root)) {
      let identity = filePath;
      try { identity = realpathSync(filePath); } catch {}
      if (seenIdentity.has(identity)) continue;
      seenIdentity.add(identity);
      const metadata = agentProfileMetadata(filePath);
      const name = metadata.name?.trim();
      const description = metadata.description?.trim();
      if (!name || !description || name.startsWith('-') || name.length > 120) continue;
      const normalizedName = name.toLowerCase();
      if (seenNames.has(normalizedName)) continue;
      seenNames.add(normalizedName);
      items.push({
        id: stableAgentProfileId(root.scope, identity),
        name,
        description,
        scope: root.scope,
        source: root.source,
        filePath,
        ...(metadata.model ? { model: metadata.model } : {}),
        available: true,
      });
      if (items.length >= 128) break;
    }
    if (items.length >= 128) break;
  }
  return { items, rootsChecked: roots.map((entry) => entry.root) };
}

export function discoverAgentCommands(input: {
  home?: string;
  repositoryRoot: string;
}): { items: AgentCommandExtension[]; rootsChecked: string[] } {
  const home = input.home ?? homedir();
  const roots: Array<{
    root: string;
    scope: AgentExtensionScope;
    source: AgentCommandExtension['source'];
  }> = [
    {
      root: join(input.repositoryRoot, '.claude', 'commands'),
      scope: 'project',
      source: 'project:.claude/commands',
    },
    {
      root: join(home, '.claude', 'commands'),
      scope: 'personal',
      source: 'personal:.claude/commands',
    },
    ...installedPluginExtensionRoots(home, 'commands'),
  ];
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const items: AgentCommandExtension[] = [];
  for (const root of roots) {
    for (const filePath of commandFiles(root.root)) {
      let identity = filePath;
      try { identity = realpathSync(filePath); } catch {}
      if (seen.has(identity)) continue;
      seen.add(identity);
      const relativeName = relative(root.root, filePath).replace(/\\/g, '/').replace(/\.md$/i, '');
      if (!relativeName || relativeName.startsWith('../')) continue;
      const name = '/' + relativeName;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      const metadata = commandMetadata(filePath);
      items.push({
        id: stableCommandId(root.scope, identity),
        name,
        scope: root.scope,
        source: root.source,
        filePath,
        ...(metadata.description ? { description: metadata.description } : {}),
        ...(metadata.argumentHint ? { argumentHint: metadata.argumentHint } : {}),
        available: true,
      });
      if (items.length >= 128) break;
    }
    if (items.length >= 128) break;
  }
  return { items, rootsChecked: roots.map((entry) => entry.root) };
}

export function readAgentProfileConsultationFromInventory(
  profiles: AgentProfileExtension[],
  profileId: string,
): AgentProfileConsultationResult {
  const id = profileId.trim();
  if (!/^agent-profile:[a-f0-9]{24}$/.test(id)) {
    throw new Error('AGENT_PROFILE_ID_INVALID');
  }
  const profile = profiles.find((item) => item.id === id);
  if (!profile) return { item: null, missing: true };
  let size = 0;
  try { size = statSync(profile.filePath).size; } catch {
    return { item: null, missing: true };
  }
  if (size <= 0 || size > 24 * 1024) {
    throw new Error('AGENT_PROFILE_CONTEXT_TOO_LARGE');
  }
  const source = readFileSync(profile.filePath, 'utf8');
  const instructions = commandBody(source);
  if (!instructions) throw new Error('AGENT_PROFILE_INSTRUCTIONS_EMPTY');
  if (Buffer.byteLength(instructions, 'utf8') > 12 * 1024) {
    throw new Error('AGENT_PROFILE_INSTRUCTIONS_TOO_LARGE');
  }
  return {
    item: {
      id: profile.id,
      name: profile.name,
      description: profile.description,
      scope: profile.scope,
      source: profile.source,
      instructions,
      ...(profile.model ? { model: profile.model } : {}),
      contentSha256: createHash('sha256').update(source).digest('hex'),
    },
    missing: false,
  };
}

export function readInvokedAgentCommandFromInventory(
  commands: AgentCommandExtension[],
  commandName: string,
  invocationArguments: string,
): InvokedAgentCommandResult {
  const name = commandName.trim();
  if (name.length < 2 || name.length > 160
      || !/^\/[A-Za-z0-9._/-]+$/.test(name)
      || name.slice(1).split('/').some((segment) => !segment || segment === '..')) {
    throw new Error('AGENT_COMMAND_NAME_INVALID');
  }
  if (invocationArguments.length > 16 * 1024) {
    throw new Error('AGENT_COMMAND_ARGUMENTS_TOO_LARGE');
  }
  const command = commands.find((item) => item.name === name);
  if (!command) return { item: null, missing: true };
  let size = 0;
  try { size = statSync(command.filePath).size; } catch {
    return { item: null, missing: true };
  }
  if (size <= 0 || size > 64 * 1024) {
    throw new Error('AGENT_COMMAND_TEMPLATE_TOO_LARGE');
  }
  const source = readFileSync(command.filePath, 'utf8');
  let prompt = commandBody(source);
  if (!prompt) throw new Error('AGENT_COMMAND_TEMPLATE_EMPTY');
  const args = invocationArguments.trim();
  if (prompt.includes('$ARGUMENTS')) {
    prompt = prompt.replaceAll('$ARGUMENTS', args);
  } else if (args) {
    prompt += '\n\n[Invocation arguments]\n' + args;
  }
  return {
    item: {
      id: command.id,
      name: command.name,
      scope: command.scope,
      source: command.source,
      prompt,
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      contentSha256: createHash('sha256').update(source).digest('hex'),
    },
    missing: false,
  };
}


export function discoverAgentHooks(repositoryRoot: string): {
  items: AgentHookExtension[];
  eventCount: number;
  configuredRouteCount: number;
} {
  const hookRoot = join(repositoryRoot, '.ai', 'hooks');
  const items: AgentHookExtension[] = ROUTES.map((route) => {
    const scripts = [...route.scripts];
    const presentScriptCount = scripts.filter((script) => existsSync(join(hookRoot, script))).length;
    return {
      id: 'hook:' + route.event + ':' + route.routeId,
      event: route.event,
      routeId: route.routeId,
      ...(route.matcher ? { matcher: route.matcher } : {}),
      scripts,
      presentScriptCount,
      configured: scripts.length > 0 && presentScriptCount === scripts.length,
      source: 'forge_hook_route_registry',
    };
  });
  return {
    items,
    eventCount: allEvents().length,
    configuredRouteCount: items.filter((item) => item.configured).length,
  };
}

function executorName(id: 'codex' | 'claude'): string {
  return id === 'codex' ? 'Codex' : 'Claude Code';
}

export function readAgentExtensionInventory(
  controllerHome: string,
  repoId: string,
  checkoutId?: string,
  options: { home?: string } = {},
): AgentExtensionInventory {
  const repository = selectRepositoryCheckout(
    getRepository(repoId, controllerHome),
    checkoutId,
  );
  const skillInventory = discoverAgentSkills({
    home: options.home,
    repositoryRoot: repository.canonicalRoot,
  });
  const commandInventory = discoverAgentCommands({
    home: options.home,
    repositoryRoot: repository.canonicalRoot,
  });
  const agentProfileInventory = discoverAgentProfiles({
    home: options.home,
    repositoryRoot: repository.canonicalRoot,
  });
  const hookInventory = discoverAgentHooks(repository.canonicalRoot);
  const snapshot = readAgentExecutableReadinessSnapshot(controllerHome);
  const agents: AgentExecutorExtension[] = (['codex', 'claude'] as const).map((id) => {
    const readiness = snapshot?.executors[id];
    return {
      id,
      name: executorName(id),
      source: 'controller_readiness_snapshot',
      found: readiness?.found === true,
      ready: readiness?.found === true && readiness.authenticationReadiness === 'ready',
      authenticationReadiness: readiness?.authenticationReadiness ?? 'unknown',
      ...(readiness?.version ? { version: readiness.version } : {}),
      ...(readiness?.executablePath ? { executablePath: readiness.executablePath } : {}),
      ...(readiness?.lastProbeAt ? { lastProbeAt: readiness.lastProbeAt } : {}),
      ...(readiness?.errorCode ? { errorCode: readiness.errorCode } : {}),
    };
  });
  return {
    schemaVersion: 1,
    repoId,
    ...(repository.activeCheckoutId ? { checkoutId: repository.activeCheckoutId } : {}),
    skills: {
      items: skillInventory.items,
      projectCount: skillInventory.items.filter((item) => item.scope === 'project').length,
      personalCount: skillInventory.items.filter((item) => item.scope === 'personal').length,
      rootsChecked: skillInventory.rootsChecked,
    },
    agents: {
      items: agents,
      readyCount: agents.filter((item) => item.ready).length,
      ...(snapshot?.updatedAt ? { snapshotUpdatedAt: snapshot.updatedAt } : {}),
      status: snapshot ? 'confirmed' : 'unknown',
    },
    agentProfiles: {
      items: agentProfileInventory.items,
      projectCount: agentProfileInventory.items.filter((item) => item.scope === 'project').length,
      personalCount: agentProfileInventory.items.filter((item) => item.scope === 'personal').length,
      rootsChecked: agentProfileInventory.rootsChecked,
    },
    commands: {
      items: commandInventory.items,
      projectCount: commandInventory.items.filter((item) => item.scope === 'project').length,
      personalCount: commandInventory.items.filter((item) => item.scope === 'personal').length,
      rootsChecked: commandInventory.rootsChecked,
    },
    hooks: {
      items: hookInventory.items,
      routeCount: hookInventory.items.length,
      configuredRouteCount: hookInventory.configuredRouteCount,
      eventCount: hookInventory.eventCount,
    },
  };
}


export function readSelectedAgentSkillContextsFromInventory(
  skills: AgentSkillExtension[],
  skillIds: string[],
): SelectedAgentSkillContextResult {
  const uniqueIds = [...new Set(skillIds.map((value) => value.trim()).filter(Boolean))];
  if (uniqueIds.length > 4) throw new Error('AGENT_SELECTED_SKILL_LIMIT_EXCEEDED');
  if (uniqueIds.some((value) => !/^skill:[a-f0-9]{24}$/.test(value))) {
    throw new Error('AGENT_SELECTED_SKILL_ID_INVALID');
  }
  const byId = new Map(skills.map((item) => [item.id, item]));
  const items: SelectedAgentSkillContext[] = [];
  const missingIds: string[] = [];
  let totalBytes = 0;
  for (const skillId of uniqueIds) {
    const skill = byId.get(skillId);
    if (!skill) {
      missingIds.push(skillId);
      continue;
    }
    let size = 0;
    try { size = statSync(skill.filePath).size; } catch {
      missingIds.push(skillId);
      continue;
    }
    if (size <= 0 || size > 64 * 1024 || totalBytes + size > 96 * 1024) {
      throw new Error('AGENT_SELECTED_SKILL_CONTEXT_TOO_LARGE');
    }
    const instructions = readFileSync(skill.filePath, 'utf8');
    totalBytes += Buffer.byteLength(instructions);
    items.push({
      id: skill.id,
      name: skill.name,
      scope: skill.scope,
      source: skill.source,
      instructions,
      contentSha256: createHash('sha256').update(instructions).digest('hex'),
    });
  }
  return { items, missingIds };
}

export function readSelectedAgentSkillContexts(
  controllerHome: string,
  repoId: string,
  checkoutId: string | undefined,
  skillIds: string[],
  options: { home?: string } = {},
): SelectedAgentSkillContextResult {
  const inventory = readAgentExtensionInventory(controllerHome, repoId, checkoutId, options);
  return readSelectedAgentSkillContextsFromInventory(inventory.skills.items, skillIds);
}


export function readInvokedAgentCommand(
  controllerHome: string,
  repoId: string,
  checkoutId: string | undefined,
  commandName: string,
  invocationArguments: string,
  options: { home?: string } = {},
): InvokedAgentCommandResult {
  const inventory = readAgentExtensionInventory(controllerHome, repoId, checkoutId, options);
  return readInvokedAgentCommandFromInventory(
    inventory.commands.items,
    commandName,
    invocationArguments,
  );
}


export function readAgentProfileConsultation(
  controllerHome: string,
  repoId: string,
  checkoutId: string | undefined,
  profileId: string,
  options: { home?: string } = {},
): AgentProfileConsultationResult {
  const inventory = readAgentExtensionInventory(controllerHome, repoId, checkoutId, options);
  return readAgentProfileConsultationFromInventory(inventory.agentProfiles.items, profileId);
}
