import { secureStore, workspaceStorage } from '../lib/secureStore';
import { configureWorkspaceStorage } from './workspaceStore';
import { configureSettingsStorage } from './settingsStore';

configureWorkspaceStorage(workspaceStorage);
configureSettingsStorage(secureStore);
