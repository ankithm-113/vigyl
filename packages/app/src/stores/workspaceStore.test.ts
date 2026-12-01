import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStorage, WORKSPACES_KEY, type KeyValueStore, type Workspace } from '../lib/storage';
import { configureWorkspaceStorage, createWorkspaceStore, useWorkspaceStore } from './workspaceStore';

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

type Storage = Parameters<typeof createWorkspaceStore>[0];

const office: Workspace = { id: 'office-1', name: 'Office', host: 'localhost', port: 8472, deviceId: 'device-1' };
const home: Workspace = { ...office, id: 'home-2', name: 'Home', deviceId: 'device-2' };
const secret = 'test-only-secret';

function setup() {
  const memory = new MemoryStore();
  const storage = new WorkspaceStorage(memory);
  return { memory, storage, store: createWorkspaceStore(storage) };
}

test('the single app store requires configuration without loading native modules', async () => {
  await assert.rejects(useWorkspaceStore.getState().load(), /not configured/);
  await assert.rejects(useWorkspaceStore.getState().addWorkspace(office, secret), /not configured/);
  await assert.rejects(useWorkspaceStore.getState().removeWorkspace(office.id), /not configured/);
  await assert.rejects(useWorkspaceStore.getState().getCredentials(office.id), /not configured/);
  const { storage } = setup();
  configureWorkspaceStorage(storage);
  await useWorkspaceStore.getState().addWorkspace(office, secret);
  assert.deepEqual(useWorkspaceStore.getState().workspaces, [office]);
  assert.equal(JSON.stringify(useWorkspaceStore.getState()).includes(secret), false);
});

test('workspace state only holds metadata, and credentials pass through to storage', async () => {
  const { store, storage } = setup();
  const extra = { ...office, name: ' Office ', secret };
  assert.equal(store.getState().loaded, false);
  await store.getState().addWorkspace(extra, secret);
  assert.deepEqual(store.getState().workspaces, [office]);
  assert.equal(store.getState().activeId, office.id);
  assert.equal(JSON.stringify(store.getState()).includes(secret), false);
  assert.deepEqual(await store.getState().getCredentials(office.id), { deviceId: office.deviceId, secret });
  assert.deepEqual(await storage.listWorkspaces(), [office]);
  await store.getState().load();
  assert.equal(store.getState().loaded, true);
  assert.equal(JSON.stringify(store.getState()).includes(secret), false);
});

test('adding before load preserves saved workspaces and upserts metadata', async () => {
  const { store, storage } = setup();
  await storage.saveWorkspace(office, secret);
  await store.getState().addWorkspace(home, 'another-secret');
  const renamed = { ...office, name: 'Renamed' };
  await store.getState().addWorkspace(renamed, 'replacement');
  assert.deepEqual(store.getState().workspaces, [renamed, home]);
  assert.deepEqual(store.getState().workspaces, await storage.listWorkspaces());
  assert.deepEqual(await store.getState().getCredentials(office.id), { deviceId: office.deviceId, secret: 'replacement' });
});

test('removing active workspace deletes credentials and falls back to the remaining workspace', async () => {
  const { memory, store } = setup();
  await store.getState().addWorkspace(office, secret);
  await store.getState().addWorkspace(home, 'home-secret');
  await store.getState().removeWorkspace(home.id);
  assert.equal(memory.values.has('vigyl.secret.' + home.id), false);
  assert.equal(await store.getState().getCredentials(home.id), null);
  assert.deepEqual(store.getState().workspaces, [office]);
  assert.equal(store.getState().activeId, office.id);
  await store.getState().removeWorkspace(office.id);
  assert.equal(store.getState().activeId, null);
  assert.deepEqual(store.getState().workspaces, []);
});

test('setActive ignores unknown IDs and reload keeps a valid selection', async () => {
  const { store } = setup();
  await store.getState().addWorkspace(office, secret);
  await store.getState().addWorkspace(home, 'home-secret');
  store.getState().setActive(office.id);
  store.getState().setActive('unknown');
  await store.getState().load();
  assert.equal(store.getState().activeId, office.id);
  await store.getState().removeWorkspace(home.id);
  assert.equal(store.getState().activeId, office.id);
});

test('failed writes reject and preserve the entire Zustand state', async () => {
  const { store, memory, storage } = setup();
  await store.getState().addWorkspace(office, secret);
  const previous = store.getState();
  const writeError = new Error('write failed');
  const originalSet = memory.setItemAsync.bind(memory);
  memory.setItemAsync = async (key, value) => {
    if (key === WORKSPACES_KEY) throw writeError;
    await originalSet(key, value);
  };
  await assert.rejects(store.getState().addWorkspace(home, 'home-secret'), error => error === writeError);
  assert.equal(store.getState(), previous);
  assert.deepEqual(await storage.listWorkspaces(), [office]);
  assert.equal(await storage.getCredentials(home.id), null);

  const removeError = new Error('delete failed');
  memory.deleteItemAsync = async () => { throw removeError; };
  await assert.rejects(store.getState().removeWorkspace(office.id), error => error === removeError);
  assert.equal(store.getState(), previous);
  assert.deepEqual(await storage.listWorkspaces(), [office]);
});

test('corrupted lists load safely, including partially valid metadata', async () => {
  const { memory, store } = setup();
  for (const raw of ['not json', 'null', '{}', '[null]']) {
    memory.values.set(WORKSPACES_KEY, raw);
    await store.getState().load();
    assert.equal(store.getState().loaded, true);
    assert.deepEqual(store.getState().workspaces, []);
    assert.equal(store.getState().activeId, null);
  }
  memory.values.set(WORKSPACES_KEY, JSON.stringify([{ ...office, secret }, null]));
  await store.getState().load();
  assert.deepEqual(store.getState().workspaces, [office]);
  assert.equal(JSON.stringify(store.getState()).includes(secret), false);
});

test('a storage read rejection is recoverable and its details stay out of state', async () => {
  const { store, memory } = setup();
  const originalGet = memory.getItemAsync.bind(memory);
  memory.getItemAsync = async () => { throw new Error(secret); };
  await store.getState().load();
  assert.equal(store.getState().loaded, false);
  assert.equal(store.getState().lastError, 'Could not load workspaces');
  assert.equal(JSON.stringify(store.getState()).includes(secret), false);
  memory.getItemAsync = originalGet;
  await store.getState().load();
  assert.equal(store.getState().loaded, true);
  assert.equal(store.getState().lastError, null);
});

test('overlapping actions serialize the full storage and state transaction, even without a storage queue', async () => {
  const workspaces = new Map<string, Workspace>();
  const secrets = new Map<string, string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  const storage: Storage = {
    async listWorkspaces() { return [...workspaces.values()]; },
    async saveWorkspace(workspace, value) {
      entered++;
      await gate;
      workspaces.set(workspace.id, workspace);
      secrets.set(workspace.id, value);
    },
    async removeWorkspace(id) {
      workspaces.delete(id);
      secrets.delete(id);
    },
    async getCredentials(id) {
      const workspace = workspaces.get(id);
      const value = secrets.get(id);
      return workspace && value ? { deviceId: workspace.deviceId, secret: value } : null;
    },
    async confirmPlaintext() {},
  };
  const store = createWorkspaceStore(storage);
  const first = store.getState().addWorkspace(office, secret);
  const second = store.getState().addWorkspace(home, 'home-secret');
  const remove = store.getState().removeWorkspace(office.id);
  const load = store.getState().load();
  // Drain the microtasks leading to the first pending save.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(entered, 1);
  assert.deepEqual(store.getState().workspaces, []);
  release();
  await Promise.all([first, second, remove, load]);
  assert.equal(entered, 2);
  assert.deepEqual(store.getState().workspaces, await storage.listWorkspaces());
  assert.deepEqual(store.getState().workspaces, [home]);
  assert.equal(store.getState().activeId, home.id);
  assert.equal(secrets.has(office.id), false);
});

test('a rejected action does not poison the queue for subsequent actions', async () => {
  const { storage, store } = setup();
  const failed = store.getState().addWorkspace({ ...office, port: 0 }, secret);
  const next = store.getState().addWorkspace(home, 'home-secret');
  await assert.rejects(failed, /Port/);
  await next;
  assert.deepEqual(store.getState().workspaces, await storage.listWorkspaces());
  assert.deepEqual(store.getState().workspaces, [home]);
});

test('saving credentials bumps a non-secret revision, so the connection can restart', async () => {
  const workspace: Workspace = { id: 'office-1', name: 'Office', host: 'localhost', port: 8472, deviceId: 'device-1' };
  const storage = new WorkspaceStorage(new MemoryStore());
  const store = createWorkspaceStore(storage);
  const before = store.getState().credentialsRevision;
  await store.getState().addWorkspace(workspace, 'first');
  const once = store.getState().credentialsRevision;
  assert.ok(once > before);
  await store.getState().addWorkspace(workspace, 'second');
  assert.ok(store.getState().credentialsRevision > once);
  assert.equal(JSON.stringify(store.getState()).includes('second'), false);
});

test('confirmPlaintext records the go-ahead for the current host, in state and storage', async () => {
  const { storage, store } = setup();
  const lan: Workspace = { ...office, host: '192.168.1.20' };
  await store.getState().addWorkspace(lan, secret);
  assert.equal(store.getState().workspaces[0]?.plaintextConfirmedHost, undefined);
  await store.getState().confirmPlaintext(lan.id);
  assert.equal(store.getState().workspaces[0]?.plaintextConfirmedHost, '192.168.1.20');
  assert.deepEqual(store.getState().workspaces, await storage.listWorkspaces());
  // Editing the host through the form asks again.
  await store.getState().addWorkspace({ ...lan, host: '192.168.1.21' }, secret);
  assert.equal(store.getState().workspaces[0]?.plaintextConfirmedHost, undefined);
});
