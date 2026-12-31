import { OS_DEVICE_DRIVERS, RETAINED_CORE_COMMUNICATION_ADAPTERS } from './drivers';
import type { AssistantPluginAdapter } from './types';

const FIRST_PARTY_CORE_ADAPTERS: readonly AssistantPluginAdapter[] = [
  ...OS_DEVICE_DRIVERS,
  ...RETAINED_CORE_COMMUNICATION_ADAPTERS,
];

export { FIRST_PARTY_CORE_ADAPTERS };
