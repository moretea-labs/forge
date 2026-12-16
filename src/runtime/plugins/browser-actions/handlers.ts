import { handleSessionAndHandoffAction } from './session-and-handoff';
import { handleNavigationAction } from './navigation';
import { handleInspectionAction } from './inspection';
import { handleInteractionAction } from './interaction';
import { handlePasswordAutofillAction } from './password-autofill';
import { handleInputAndFilesAction } from './input-and-files';
import { handleCaptchaAction } from './captcha';
import type { BrowserActionContext } from './types';

export const BROWSER_ACTION_HANDLERS: Array<
  (ctx: BrowserActionContext) => Promise<Record<string, unknown> | undefined>
> = [
  handleSessionAndHandoffAction,
  handleNavigationAction,
  handleInspectionAction,
  handleInteractionAction,
  handlePasswordAutofillAction,
  handleInputAndFilesAction,
  handleCaptchaAction,
];
