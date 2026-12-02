import { appStoreConnectPluginAdapter } from './app-store-connect-adapter';
import { browserPluginAdapter } from './browser-registration';
import { computerPluginAdapter } from './computer-registration';
import { githubPluginAdapter } from './github-adapter';
import { gmailPluginAdapter } from './gmail-adapter';
import { googleCalendarPluginAdapter } from './google-calendar-adapter';
import { googleTasksPluginAdapter } from './google-tasks-adapter';
import { iosPluginAdapter } from './ios-adapter';
import { localSystemPluginAdapter } from './local-system-adapter';
import { resendPluginAdapter } from './resend-adapter';
import { xiaohongshuPluginAdapter } from './xiaohongshu-publish';
import type { AssistantPluginAdapter } from './types';

const FIRST_PARTY_CORE_ADAPTERS: readonly AssistantPluginAdapter[] = [
  githubPluginAdapter,
  computerPluginAdapter,
  browserPluginAdapter,
  appStoreConnectPluginAdapter,
  iosPluginAdapter,
  gmailPluginAdapter,
  googleCalendarPluginAdapter,
  googleTasksPluginAdapter,
  resendPluginAdapter,
  xiaohongshuPluginAdapter,
  localSystemPluginAdapter,
];

export { FIRST_PARTY_CORE_ADAPTERS };
