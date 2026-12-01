import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStorage, WORKSPACES_KEY, type KeyValueStore, type Workspace } from './storage';

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

const workspace: Workspace = { id: 'office-1', name: 'Office', host: 'localhost', port: 8472, deviceId: 'device-1' };
const secret = 'test-only-secret';

test('workspace metadata and device secret are stored separately', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  const extra = { ...workspace, secret };
  await storage.saveWorkspace(extra, secret);
  assert.deepEqual(await storage.listWorkspaces(), [workspace]);
  assert.equal(store.values.get(WORKSPACES_KEY)?.includes(secret), false);
  assert.equal(store.values.get('vigyl.secret.office-1'), secret);
  assert.deepEqual(await storage.getCredentials(workspace.id), { deviceId: workspace.deviceId, secret });
  await storage.saveWorkspace({ ...workspace, name: 'Updated', deviceId: 'device-2' }, 'replacement');
  assert.equal((await storage.listWorkspaces())[0]?.name, 'Updated');
  assert.deepEqual(await storage.getCredentials(workspace.id), { deviceId: 'device-2', secret: 'replacement' });
  await storage.removeWorkspace(workspace.id);
  assert.deepEqual(await storage.listWorkspaces(), []);
  assert.equal(await storage.getCredentials(workspace.id), null);
  assert.equal(store.values.has('vigyl.secret.office-1'), false);
});

test('missing, corrupt or structurally invalid workspace lists are empty', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  assert.deepEqual(await storage.listWorkspaces(), []);
  for (const raw of ['not json', 'null', '{}', '[null]', JSON.stringify([workspace, workspace])]) {
    store.values.set(WORKSPACES_KEY, raw);
    assert.deepEqual(await storage.listWorkspaces(), []);
  }
});

test('unsafe workspace ids are rejected before any store access', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  for (const id of ['', 'a/b', 'a b', 'a:b', 'a' + String.fromCharCode(10)]) {
    await assert.rejects(storage.saveWorkspace({ ...workspace, id }, secret), /Invalid workspace id/);
    await assert.rejects(storage.getCredentials(id), /Invalid workspace id/);
    await assert.rejects(storage.removeWorkspace(id), /Invalid workspace id/);
  }
  assert.equal(store.values.size, 0);
});

test('invalid endpoint, workspace name, device id and secret are rejected', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  for (const host of ['', 'ws://localhost', 'host/path', 'host:8472', 'a b', 'user@host', 'host#fragment', 'host' + String.fromCharCode(10)]) {
    await assert.rejects(storage.saveWorkspace({ ...workspace, host }, secret), /Host/);
  }
  for (const port of [0, 65536, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(storage.saveWorkspace({ ...workspace, port }, secret), /Port/);
  }
  await assert.rejects(storage.saveWorkspace({ ...workspace, name: ' ' }, secret), /name/);
  await assert.rejects(storage.saveWorkspace({ ...workspace, deviceId: 'bad.id' }, secret), /device id/);
  await assert.rejects(storage.saveWorkspace({ ...workspace, deviceId: 'device-1' + String.fromCharCode(10) }, secret), /device id/);
  await assert.rejects(storage.saveWorkspace(workspace, ' '), /secret/);
  assert.equal(store.values.size, 0);
});

test('concurrent saves and removal do not lose unrelated workspaces', async () => {
  const storage = new WorkspaceStorage(new MemoryStore());
  const other = { ...workspace, id: 'other.2', host: '127.0.0.1', port: 65535 };
  await Promise.all([storage.saveWorkspace(workspace, secret), storage.saveWorkspace(other, 'other-secret')]);
  assert.deepEqual(await storage.listWorkspaces(), [workspace, other]);
  await storage.removeWorkspace(workspace.id);
  assert.deepEqual(await storage.listWorkspaces(), [other]);
  assert.equal((await storage.getCredentials(other.id))?.secret, 'other-secret');
});

test('a missing secret is not treated as usable credentials', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  store.values.set(WORKSPACES_KEY, JSON.stringify([workspace]));
  assert.equal(await storage.getCredentials(workspace.id), null);
  assert.equal(await storage.getCredentials('unknown'), null);
});

test('a failed list update rolls back the secret', async () => {
  const store = new MemoryStore();
  const storage = new WorkspaceStorage(store);
  await storage.saveWorkspace(workspace, secret);
  const set = store.setItemAsync.bind(store);
  store.setItemAsync = async (key, value) => {
    if (key === WORKSPACES_KEY) throw new Error('write failed');
    await set(key, value);
  };
  await assert.rejects(storage.saveWorkspace(workspace, 'replacement'), /write failed/);
  assert.equal((await storage.getCredentials(workspace.id))?.secret, secret);
});
