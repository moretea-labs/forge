import { AssistantPluginError } from '../errors';
import { assertCredentialUseAuthorized } from '../../safe-tooling/managed-credential-authorization';
import {
  assertForgeLocalVaultUnlocked,
  fillForgeVaultPasswordInComputer,
  ForgeLocalVaultBridgeError,
} from '../../safe-tooling/forge-local-vault-computer';
import { inspectSavedPasswordTarget } from '../browser-password-target-policy';
import { requiredString, stringValue } from '../browser-config-policy';
import type { BrowserActionContext } from './types';

export async function handlePasswordAutofillAction(
  ctx: BrowserActionContext,
): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    browserResultProvider,
    resolveActionTarget,
    resolveBrowserEvaluationScope,
    resolveFrameViewportOffset,
    withPage,
  } = ctx.deps;
  switch (input.actionId) {
    case 'autofill_forge_vault_password': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      if (!stringValue(input.args.session_id) || !target.existingSession) {
        throw new AssistantPluginError(
          'FORGE_VAULT_BROWSER_SESSION_REQUIRED',
          'Forge vault fill requires an exact existing browser session.',
          { retryable: false },
        );
      }
      const expectedOrigin = requiredString(input.args.expected_origin, 'expected_origin');
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(expectedOrigin);
      } catch {
        throw new AssistantPluginError(
          'FORGE_VAULT_BROWSER_ORIGIN_INVALID',
          'Forge vault fill requires an exact HTTPS origin.',
          { retryable: false },
        );
      }
      if (
        parsedOrigin.protocol !== 'https:' ||
        parsedOrigin.origin !== expectedOrigin ||
        parsedOrigin.username ||
        parsedOrigin.password
      ) {
        throw new AssistantPluginError(
          'FORGE_VAULT_BROWSER_ORIGIN_INVALID',
          'Forge vault fill requires an exact HTTPS origin without URL path.',
          { retryable: false },
        );
      }
      const hasFrameScope = Boolean(stringValue(input.args.frame_url) || stringValue(input.args.frame_name));
      if (!hasFrameScope && new URL(target.url).origin !== expectedOrigin) {
        throw new AssistantPluginError(
          'FORGE_VAULT_BROWSER_ORIGIN_MISMATCH',
          'The existing browser tab differs from the credential site.',
          { retryable: false },
        );
      }
      const selector = requiredString(input.args.selector, 'selector');
      const usernameSelector = stringValue(input.args.username_selector);
      const credentialRef = requiredString(input.args.credential_ref, 'credential_ref');
      // Canonical credential grants are never cloned into external plugins.
      // Validate before reattaching the browser or reading Keychain.
      let account: string;
      try {
        const grant = assertCredentialUseAuthorized({
          controllerHome: input.controllerHome,
          credentialRef,
          endpoint: expectedOrigin,
          provider: 'forge_local_vault',
        });
        account = typeof grant.constraints?.account === 'string' ? grant.constraints.account : '';
        if (!account) throw new Error('VAULT_ACCOUNT_REQUIRED');
      } catch {
        throw new AssistantPluginError(
          'FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED',
          'No exact active canonical account grant exists for Forge vault fill.',
          { retryable: false },
        );
      }
      try {
        assertForgeLocalVaultUnlocked(input.controllerHome);
      } catch (error) {
        throw new AssistantPluginError(
          error instanceof ForgeLocalVaultBridgeError ? error.code : 'FORGE_VAULT_LOCAL_UNLOCK_REQUIRED',
          'A release-owned local vault service must already be unlocked on this Mac. A website grant cannot unlock it.',
          { retryable: false },
        );
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          if (connection.provider === 'macos-apple-events') {
            throw new AssistantPluginError(
              'FORGE_VAULT_NATIVE_BROWSER_UNSAFE',
              'Local Forge vault passwords cannot traverse the macOS Apple Events JavaScript adapter.',
              { retryable: false },
            );
          }
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const effectiveUrl = selection.frame?.url ?? page.url();
          if (new URL(effectiveUrl).origin !== expectedOrigin) {
            throw new AssistantPluginError(
              'FORGE_VAULT_BROWSER_ORIGIN_MISMATCH',
              'Browser origin changed before the trusted vault fill.',
              { retryable: false },
            );
          }
          if (selection.frameHandle && typeof selection.frameHandle.fill !== 'function') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
              'The selected Playwright frame does not support direct trusted vault fill.',
              { retryable: false, details: selection.frame },
            );
          }
          const vaultPage = selection.frameHandle
            ? {
                url: () => selection.frameHandle!.url(),
                evaluate: <T>(fn: (...args: unknown[]) => unknown, arg: unknown) =>
                  selection.frameHandle!.evaluate<T>(fn, arg),
                fill: (fieldSelector: string, value: string) => selection.frameHandle!.fill!(fieldSelector, value),
              }
            : page;
          try {
            const filled = await fillForgeVaultPasswordInComputer({
              controllerHome: input.controllerHome,
              credentialRef,
              origin: expectedOrigin,
              account,
              selector,
              ...(usernameSelector ? { usernameSelector } : {}),
              ...(selection.frame ? { allowExplicitFrame: true } : {}),
              page: vaultPage,
              browserProvider: 'playwright',
            });
            return {
              ...filled,
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              origin: expectedOrigin,
              ...(selection.frame ? { frame: selection.frame } : {}),
              accountMatched: Boolean(usernameSelector),
              loginVerified: false,
              credentialMaterialReturned: false,
            };
          } catch {
            throw new AssistantPluginError(
              'FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN',
              'Forge vault fill refused or could have changed the selected field; do not blindly replay.',
              { retryable: false, effectOutcome: 'outcome_unknown' },
            );
          }
        },
        { requireExistingResource: true },
      );
    }
    case 'autofill_saved_password': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      if (!stringValue(input.args.session_id) || !target.existingSession) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PASSWORD_SESSION_REQUIRED',
          'Saved-password autofill requires an existing exact Browser session.',
          { retryable: false },
        );
      }
      const expectedOrigin = requiredString(input.args.expected_origin, 'expected_origin');
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(expectedOrigin);
      } catch {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PASSWORD_ORIGIN_INVALID',
          'Saved-password autofill requires an exact HTTPS origin.',
          { retryable: false },
        );
      }
      if (
        parsedOrigin.protocol !== 'https:' ||
        parsedOrigin.origin !== expectedOrigin ||
        parsedOrigin.username ||
        parsedOrigin.password
      ) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PASSWORD_ORIGIN_INVALID',
          'Saved-password autofill requires an exact HTTPS origin without credentials or path.',
          { retryable: false },
        );
      }
      // Fail before opening, reattaching or activating any browser tab.
      // The live page origin is checked again inside withPage below.
      if (new URL(target.url).origin !== expectedOrigin) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PASSWORD_ORIGIN_MISMATCH',
          'The saved browser session does not match the authorized password-form origin.',
          { retryable: false },
        );
      }
      const selector = requiredString(input.args.selector, 'selector');
      const usernameSelector = stringValue(input.args.username_selector);
      const credentialRef = stringValue(input.args.credential_ref);
      if ((usernameSelector && !credentialRef) || (!usernameSelector && credentialRef)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PASSWORD_ACCOUNT_BINDING_INVALID',
          'username_selector and credential_ref must be provided together.',
          { retryable: false },
        );
      }
      let expectedUsername: string | undefined;
      if (usernameSelector && credentialRef) {
        let grant;
        try {
          grant = assertCredentialUseAuthorized({
            controllerHome: input.controllerHome,
            credentialRef,
            endpoint: expectedOrigin,
            provider: 'browser_password_manager',
          });
        } catch {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_NOT_AUTHORIZED',
            'Saved-password autofill requires an active exact website credential authorization.',
            { retryable: false },
          );
        }
        expectedUsername = typeof grant.constraints?.account === 'string' ? grant.constraints.account.trim() : '';
        if (!expectedUsername) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_BINDING_INVALID',
            'The active website credential authorization has no exact account binding.',
            { retryable: false },
          );
        }
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, _diagnostics, connection) => {
          const selection = resolveBrowserEvaluationScope(page, input.args, connection);
          const allowExplicitFrame = Boolean(selection.frame);
          const effectiveOriginUrl = selection.frame?.url ?? page.url();
          if (new URL(effectiveOriginUrl).origin !== expectedOrigin) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_ORIGIN_MISMATCH',
              'The exact browser tab or selected frame is not at the authorized password-form origin.',
              { retryable: false },
            );
          }
          const frameOffset = allowExplicitFrame ? await resolveFrameViewportOffset(page, selection) : undefined;
          if (usernameSelector && expectedUsername) {
            const account = await selection.scope.evaluate<{ count: number; matches: boolean }>(
              (binding) => {
                const accountBinding = binding as { selector: string; expected: string };
                const elements = Array.from(document.querySelectorAll(accountBinding.selector));
                const field = elements[0];
                const actual =
                  field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value.trim() : '';
                return {
                  count: elements.length,
                  matches: elements.length === 1 && actual === accountBinding.expected,
                };
              },
              { selector: usernameSelector, expected: expectedUsername.trim() },
            );
            if (account.count !== 1) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_ACCOUNT_FIELD_INVALID',
                'username_selector must identify exactly one account field in the target document.',
                { retryable: false },
              );
            }
            if (!account.matches) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_ACCOUNT_MISMATCH',
                'The visible account does not match the authorized account for saved-password autofill.',
                { retryable: false },
              );
            }
          }
          if (usernameSelector && expectedUsername) {
            const accountSafety = await selection.scope.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
              inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
              {
                selector: usernameSelector,
                kind: 'account',
                expectedAccount: expectedUsername.trim(),
                ...(allowExplicitFrame ? { allowExplicitFrame: true } : {}),
              },
            );
            if (
              accountSafety.count !== 1 ||
              !accountSafety.kindValid ||
              !accountSafety.actionable ||
              !accountSafety.matches
            ) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_ACCOUNT_FIELD_NOT_ACTIONABLE',
                'The exact authorized account input must be visible and enabled in the target document.',
                { retryable: false },
              );
            }
          }
          // Never read a password value into the model, Runtime, provider receipt or logs.
          // The page may return only the presence of a nonempty password field.
          const checkField = async () =>
            await selection.scope.evaluate<{
              count: number;
              password: boolean;
              filled: boolean;
              bounds?: { x: number; y: number; visible: boolean };
            }>((candidate) => {
              const elements = Array.from(document.querySelectorAll(candidate as string));
              const field = elements[0];
              return {
                count: elements.length,
                password: field instanceof HTMLInputElement && field.type === 'password',
                filled: field instanceof HTMLInputElement && field.type === 'password' && field.value.length > 0,
                bounds:
                  field instanceof HTMLInputElement
                    ? (() => {
                        const rect = field.getBoundingClientRect();
                        const style = getComputedStyle(field);
                        const x = rect.left + rect.width / 2;
                        const y = rect.top + rect.height / 2;
                        const front = document.elementFromPoint(x, y);
                        return {
                          x,
                          y,
                          visible:
                            rect.width > 0 &&
                            rect.height > 0 &&
                            x >= 0 &&
                            y >= 0 &&
                            x < window.innerWidth &&
                            y < window.innerHeight &&
                            style.visibility !== 'hidden' &&
                            style.display !== 'none' &&
                            Number(style.opacity) !== 0 &&
                            (front === field || field.contains(front)),
                        };
                      })()
                    : undefined,
              };
            }, selector);
          const before = await checkField();
          const beforeSafety = await selection.scope.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
            inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
            {
              selector,
              kind: 'password',
              ...(allowExplicitFrame ? { allowExplicitFrame: true } : {}),
            },
          );
          if (before.count !== 1 || !before.password) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_FIELD_INVALID',
              'Selector must identify exactly one password input in the target document.',
              { retryable: false },
            );
          }
          if (
            beforeSafety.count !== 1 ||
            !beforeSafety.kindValid ||
            !beforeSafety.actionable ||
            !beforeSafety.bounds?.visible
          ) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_FIELD_NOT_ACTIONABLE',
              'Password input must be visible, enabled, unobscured and current even when pre-filled.',
              { retryable: false },
            );
          }
          if (!beforeSafety.filled) {
            const clickX = beforeSafety.bounds!.x + (frameOffset?.x ?? 0);
            const clickY = beforeSafety.bounds!.y + (frameOffset?.y ?? 0);
            if (!beforeSafety.bounds?.visible || !Number.isFinite(clickX) || !Number.isFinite(clickY)) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_FIELD_NOT_ACTIONABLE',
                'The password field is not visibly actionable in the exact foreground tab.',
                { retryable: false },
              );
            }
            if (!page.trustedInput && !page.mouse) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_TRUSTED_INPUT_UNAVAILABLE',
                'Native saved-password autofill requires the trusted OS/browser input provider.',
                { retryable: false },
              );
            }
            try {
              // Synthetic DOM click does not activate Chrome/iCloud Passwords suggestions.
              // Route a real pointer click through the existing trusted-input provider.
              if (page.trustedInput) {
                await page.trustedInput({
                  kind: 'click',
                  x: clickX,
                  y: clickY,
                  button: 'left',
                  clickCount: 1,
                });
              } else {
                await page.mouse!.click(clickX, clickY, {
                  button: 'left',
                  clickCount: 1,
                });
              }
            } catch {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
                'Password-field focus may have occurred; observe the exact tab instead of replaying.',
                { retryable: false, effectOutcome: 'outcome_unknown' },
              );
            }
          }
          const postOriginUrl = selection.frameHandle ? selection.frameHandle.url() : page.url();
          if (new URL(postOriginUrl).origin !== expectedOrigin) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
              'The browser changed origins during autofill; inspect the resulting session before continuing.',
              { retryable: false, effectOutcome: 'outcome_unknown' },
            );
          }
          const after = await checkField();
          const afterSafety = await selection.scope.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
            inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
            {
              selector,
              kind: 'password',
              ...(allowExplicitFrame ? { allowExplicitFrame: true } : {}),
            },
          );
          if (
            afterSafety.count !== 1 ||
            !afterSafety.kindValid ||
            !afterSafety.actionable ||
            !afterSafety.bounds?.visible ||
            after.filled !== afterSafety.filled
          ) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
              'The password target changed during autofill; inspect the session without replaying.',
              { retryable: false, effectOutcome: 'outcome_unknown' },
            );
          }
          return {
            provider: browserResultProvider(connection.provider),
            sessionId: target.sessionId,
            origin: expectedOrigin,
            ...(selection.frame ? { frame: selection.frame } : {}),
            ...(usernameSelector ? { accountMatched: true } : {}),
            passwordFieldFilled: after.count === 1 && after.password && after.filled,
            nextAction: after.count === 1 && after.password && after.filled ? 'verify_login' : 'complete_os_autofill',
            loginVerified: false,
            credentialMaterialReturned: false,
            browserConnection: connection,
          };
        },
        { requireExistingResource: true },
      );
    }
    default:
      return undefined;
  }
}
