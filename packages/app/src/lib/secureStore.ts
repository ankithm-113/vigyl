import * as SecureStore from 'expo-secure-store';
import { WorkspaceStorage, type KeyValueStore } from './storage';

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const secureStore: KeyValueStore = {
  getItemAsync: key => SecureStore.getItemAsync(key, options),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, options),
  deleteItemAsync: key => SecureStore.deleteItemAsync(key, options),
};

export const workspaceStorage = new WorkspaceStorage(secureStore);
