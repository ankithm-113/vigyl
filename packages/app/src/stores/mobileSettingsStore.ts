import { create } from 'zustand';
import type { KeyValueStore } from '../lib/storage';
import {
  MOBILE_SETTINGS_KEY, defaultMobileSettings, parseMobileSettings, serializeMobileSettings, type MobileSettings,
} from '../lib/mobileSettings';
import { normalizeSavedChecks } from '../lib/shortcuts';

/**
 * Low-bandwidth mode and the saved shortcut checks (part 2). The defaults
 * apply until `load` reads the saved record; a failed write keeps the change
 * for this session and says so in `lastError`, like settingsStore.
 */
export interface MobileSettingsState extends MobileSettings {
  loaded: boolean;
  lastError: string | null;
  load(): Promise<void>;
  setLowBandwidth(value: boolean): Promise<void>;
  setSavedChecks(ids: readonly string[]): Promise<void>;
}

type Storage = Pick<KeyValueStore, 'getItemAsync' | 'setItemAsync'>;

function buildStore(getStorage: () => Storage | undefined) {
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(action: () => Promise<T>): Promise<T> => {
    const result = queue.then(action);
    queue = result.catch(() => undefined);
    return result;
  };

  return create<MobileSettingsState>()((setState, get) => {
    const save = async (next: MobileSettings): Promise<void> => {
      setState({ lowBandwidth: next.lowBandwidth, savedChecks: next.savedChecks });
      try {
        await getStorage()?.setItemAsync(MOBILE_SETTINGS_KEY, serializeMobileSettings(next));
        setState({ lastError: null });
      } catch {
        setState({ lastError: 'Could not save settings. The change lasts until the app restarts.' });
      }
    };
    return {
      ...defaultMobileSettings(),
      loaded: false,
      lastError: null,

      load: () => run(async () => {
        let raw: string | null = null;
        try {
          raw = (await getStorage()?.getItemAsync(MOBILE_SETTINGS_KEY)) ?? null;
        } catch {
          setState({ loaded: true, lastError: 'Could not read settings. Using the defaults.' });
          return;
        }
        setState({ ...parseMobileSettings(raw), loaded: true, lastError: null });
      }),

      setLowBandwidth: (value) => run(async () => {
        if (typeof value !== 'boolean') return;
        await save({ lowBandwidth: value, savedChecks: get().savedChecks });
      }),

      setSavedChecks: (ids) => run(async () => {
        await save({ lowBandwidth: get().lowBandwidth, savedChecks: normalizeSavedChecks(ids) });
      }),
    };
  });
}

export function createMobileSettingsStore(storage?: Storage) {
  return buildStore(() => storage);
}

let configuredStorage: Storage | undefined;

export function configureMobileSettingsStorage(storage: Storage): void {
  configuredStorage = storage;
}

export const useMobileSettingsStore = buildStore(() => configuredStorage);
