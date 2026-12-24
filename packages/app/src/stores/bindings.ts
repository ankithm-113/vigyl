import { secureStore, workspaceStorage } from '../lib/secureStore';
import { configureWorkspaceStorage } from './workspaceStore';
import { configureSettingsStorage } from './settingsStore';
import { configureMobileSettingsStorage } from './mobileSettingsStore';
import { configureQueueStorage } from './queueStore';

configureWorkspaceStorage(workspaceStorage);
configureSettingsStorage(secureStore);
// Part 2: the offline queue holds command text, so it lives in secure storage too.
configureMobileSettingsStorage(secureStore);
configureQueueStorage(secureStore);
