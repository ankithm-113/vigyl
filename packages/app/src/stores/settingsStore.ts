import { create } from 'zustand';
import type { KeyValueStore } from '../lib/storage';
import { DEFAULT_SETTINGS, SETTINGS_KEY, parseSettings, serializeSettings, type AppSettings } from '../lib/settings';

/**
 * The settings toggles (voice, status notification, widget data).
 *
 * The defaults apply until `load` reads the saved record, so a slow or failed
 * read can only ever leave the opt-in surfaces off. A failed write keeps the
 * new value in memory for this session and reports it in `lastError`.
 */
export interface SettingsState extends AppSettings {
  loaded: boolean;
  lastError: string | null;
  load(): Promise<void>;
  set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): Promise<void>;
}

type Storage = Pick<KeyValueStore, 'getItemAsync' | 'setItemAsync'>;

function pick(state: AppSettings): AppSettings {
  return { voice: state.voice, statusNotification: state.statusNotification, widgetData: state.widgetData, voiceAgent: state.voiceAgent, glance: state.glance };
}

function buildSettingsStore(getStorage: () => Storage | undefined) {
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(action: () => Promise<T>): Promise<T> => {
    const result = queue.then(action);
    queue = result.catch(() => undefined);
    return result;
  };

  return create<SettingsState>()((setState, get) => ({
    ...DEFAULT_SETTINGS,
    loaded: false,
    lastError: null,

    load: () => run(async () => {
      const storage = getStorage();
      let raw: string | null = null;
      try {
        raw = storage ? await storage.getItemAsync(SETTINGS_KEY) : null;
      } catch {
        setState({ loaded: true, lastError: 'Could not read settings. Using the defaults.' });
        return;
      }
      setState({ ...parseSettings(raw), loaded: true, lastError: null });
    }),

    set: (key, value) => run(async () => {
      if (typeof value !== 'boolean') return;
      const next = { ...pick(get()), [key]: value };
      setState({ [key]: value } as Partial<SettingsState>);
      try {
        await getStorage()?.setItemAsync(SETTINGS_KEY, serializeSettings(next));
        setState({ lastError: null });
      } catch {
        setState({ lastError: 'Could not save settings. The change lasts until the app restarts.' });
      }
    }),
  }));
}

export function createSettingsStore(storage?: Storage) {
  return buildSettingsStore(() => storage);
}

let configuredStorage: Storage | undefined;

export function configureSettingsStorage(storage: Storage): void {
  configuredStorage = storage;
}

export const useSettingsStore = buildSettingsStore(() => configuredStorage);
