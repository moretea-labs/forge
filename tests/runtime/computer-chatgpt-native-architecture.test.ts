import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');

test('Mac ChatGPT exact-target path stays native while Linux selects its existing extension owner', () => {
  const registration = read('src/runtime/plugins/computer-registration.ts');
  const runtime = read('src/runtime/root/runtime.ts');
  const target = read('src/runtime/root/computer-chatgpt-target.ts');

  expect(registration).toContain("from '../root/computer-chatgpt-target'");
  expect(registration).not.toContain("from '../root/computer-chatgpt-extension'");
  expect(runtime).toContain("from './computer-chatgpt-target'");
  expect(runtime).not.toContain("from './computer-chatgpt-extension'");
  expect(target).toContain('MacOsChatgptConversationTargetPort');
  expect(target).toContain('../plugins/browser-chatgpt-target');
  expect(target).not.toContain('ChromeExtensionChatgptConversationTargetPort');
  expect(target).not.toContain('projectComputerChatgptExtension');
  expect(target).toContain("process.platform === 'linux'");
  expect(target).toContain('linuxExtension.runtimeComputerChatgptInventory');
  expect(target).toContain('linuxExtension.runtimeComputerChatgptAction');
  expect(target).toContain("action.kind === 'promote'");
  expect(registration).toContain('chatgpt_target_promote');
  expect(registration).toContain("{ kind: 'promote', targetId: bootstrap.targetId, identity }");
  expect(target).toContain('linuxExtension.closeRuntimeComputerChatgptExtension');
});

test('Supervisor model-lock sidecar can preserve an explicitly staged source extension without changing Runtime defaults', () => {
  const extension = read('src/runtime/root/computer-chatgpt-extension.ts');
  expect(extension).toContain("process.env.FORGE_CHATGPT_EXTENSION_EXTERNAL_PROJECTION === '1'");
  expect(extension).toContain('!externallyManagedProjection && existingProjection.state');
  expect(extension).toContain('projectComputerChatgptExtension(controllerHome)');
});

test('Mac ChatGPT generation detection ignores generic media or voice stop controls', () => {
  const target = read('src/runtime/plugins/browser-chatgpt-target.ts');
  expect(target).toContain('CHATGPT_GENERATION_CONTROL_SELECTOR');
  expect(target).toContain('button[aria-label=\"Stop generating\"]');
  expect(target).toContain('button[aria-label=\"停止生成\"]');
  expect(target).toContain('[data-is-streaming=\"true\"]');
  expect(target).not.toContain('button[aria-label=\"Stop\"]');
  expect(target).not.toContain('button[aria-label=\"停止\"]');
});

test('Mac ChatGPT dispatch confirms only the exact submitted user turn after Send', () => {
  const target = read('src/runtime/plugins/browser-chatgpt-target.ts');
  expect(target).toContain('const supervisorMarker = supervisor');
  expect(target).toContain('confirmAttempt <= 6');
  expect(target).toContain('return marker ? observed.includes(marker) : observed === exact(expected);');
  expect(target).toContain("return { mutation: 'attempted', confirmed: true };");
  expect(target).toContain("return { mutation: 'attempted', confirmed: false };");
});

test('optional native browser absence does not poison exact-target inventory completeness', () => {
  const target = read('src/runtime/plugins/browser-chatgpt-target.ts');
  expect(target).toContain("error.code === 'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING'");
  expect(target).toContain("error.code === 'PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED'");
});

test('fresh root bootstrap isolates only inherited foreign Supervisor drafts', () => {
  const target = read('src/runtime/plugins/browser-chatgpt-target.ts');
  expect(target).toContain('FRESH_ROOT_INHERITED_DRAFT_WINDOW_MS = 180_000');
  expect(target).toContain('SUPERVISOR_BOOTSTRAP_KEY');
  expect(target).toContain("status: 'unrecognized_draft'");
  expect(target).toContain("'same_lane_supervisor_draft_cleared'");
  expect(target).toContain('freshAttempt < 2');
  expect(target).toContain('COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE');
  expect(target).toContain("status: 'has_transcript'");
  expect(target).toContain("status: 'generating'");
  expect(target).toContain("'foreign_supervisor_draft_cleared'");
  expect(target).toContain("expectedUrl.pathname === '/' || expectedUrl.pathname === ''");
});

test('Mac fresh ChatGPT bootstrap enforces and proves GPT-5.6 Sol High without the extension sidecar', () => {
  const target = read('src/runtime/plugins/browser-chatgpt-target.ts');
  expect(target).toContain("const CHATGPT_MODEL_LOCK_CAPABILITY = 'gpt-5.6-sol-high-v1'");
  expect(target).toContain("const CHATGPT_MODEL_LOCK_NAME = 'GPT-5.6 Sol'");
  expect(target).toContain('export async function ensureMacOsChatgptModelLock');
  expect(target).toContain('provider_model_lock_picker_ambiguous');
  expect(target).toContain('provider_model_lock_reasoning_invalid');
  expect(target).toContain('modelLockCapability:');
  expect(target).toContain('const modelLock = await ensureMacOsChatgptModelLock');
  expect(target).toContain('s.sliderMax !== 2');
  expect(target).toContain('Extra\\\\s+High');
});
