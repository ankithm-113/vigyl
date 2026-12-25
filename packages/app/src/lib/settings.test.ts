import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, SETTINGS_KEY, parseSettings, serializeSettings } from './settings';
import { createSettingsStore } from '../stores/settingsStore';

class MemoryStore {
  readonly values = new Map<string, string>();
  failRead = false;
  failWrite = false;
  async getItemAsync(key: string) {
    if (this.failRead) throw new Error('native read failed');
    return this.values.get(key) ?? null;
  }
  async setItemAsync(key: string, value: string) {
    if (this.failWrite) throw new Error('native write failed');
    this.values.set(key, value);
  }
}

test('defaults: voice on; the status notification and widget data off', () => {
  assert.deepEqual({ ...DEFAULT_SETTINGS }, { voice: true, statusNotification: false, widgetData: false, voiceAgent: false, glance: false });
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  assert.deepEqual(parseSettings(null), DEFAULT_SETTINGS);
});

test('a stored record is read field by field; junk falls back to the defaults', () => {
  assert.deepEqual(parseSettings('{"voice":false,"statusNotification":true,"widgetData":true}'),
    { voice: false, statusNotification: true, widgetData: true, voiceAgent: false, glance: false });
  assert.deepEqual(parseSettings('{"widgetData":true}'), { ...DEFAULT_SETTINGS, widgetData: true });
  assert.deepEqual(parseSettings('{"widgetData":"yes","voice":0}'), DEFAULT_SETTINGS);
  for (const junk of ['', 'not json', '[]', 'null', '42', '{"voice":false' + ' '.repeat(2000) + '}']) {
    assert.deepEqual(parseSettings(junk), DEFAULT_SETTINGS, junk.slice(0, 20));
  }
});

test('unknown fields are dropped on the way in and out', () => {
  const parsed = parseSettings('{"voice":true,"deviceSecret":"x","extra":true}');
  assert.deepEqual(Object.keys(parsed).sort(), ['glance', 'statusNotification', 'voice', 'voiceAgent', 'widgetData']);
  const written = serializeSettings({ ...parsed, ...({ extra: true } as object) });
  assert.deepEqual(JSON.parse(written), { voice: true, statusNotification: false, widgetData: false, voiceAgent: false, glance: false });
});

test('the store starts at the defaults, loads the saved record and saves each change', async () => {
  const storage = new MemoryStore();
  storage.values.set(SETTINGS_KEY, '{"voice":false}');
  const store = createSettingsStore(storage);
  assert.equal(store.getState().voice, true);
  assert.equal(store.getState().widgetData, false);
  assert.equal(store.getState().loaded, false);

  await store.getState().load();
  assert.equal(store.getState().loaded, true);
  assert.equal(store.getState().voice, false);

  await store.getState().set('widgetData', true);
  assert.equal(store.getState().widgetData, true);
  assert.deepEqual(JSON.parse(storage.values.get(SETTINGS_KEY)!), { voice: false, statusNotification: false, widgetData: true, voiceAgent: false, glance: false });
});

test('a failed read keeps the defaults (opt-in surfaces stay off); a failed write keeps the change for the session', async () => {
  const storage = new MemoryStore();
  storage.values.set(SETTINGS_KEY, '{"widgetData":true}');
  storage.failRead = true;
  const store = createSettingsStore(storage);
  await store.getState().load();
  assert.equal(store.getState().loaded, true);
  assert.equal(store.getState().widgetData, false);
  assert.match(store.getState().lastError ?? '', /defaults/);

  storage.failWrite = true;
  await store.getState().set('statusNotification', true);
  assert.equal(store.getState().statusNotification, true);
  assert.match(store.getState().lastError ?? '', /restarts/);
});

test('a non-boolean value is refused', async () => {
  const store = createSettingsStore(new MemoryStore());
  await store.getState().set('voice', 'off' as unknown as boolean);
  assert.equal(store.getState().voice, true);
});
