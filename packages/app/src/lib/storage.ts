import { isValidDeviceId, type DeviceCredentials } from './auth';

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface Workspace {
  id: string;
  name: string;
  host: string;
  port: number;
  deviceId: string;
  /**
   * The host the user agreed to reach over plain ws:// (board task 12).
   * Only kept while it equals host; editing the server clears it.
   */
  plaintextConfirmedHost?: string;
}

export const WORKSPACES_KEY = 'vigyl.workspaces';

function secretKey(id: string): string {
  if (typeof id !== 'string' || !id || /[^A-Za-z0-9._-]/.test(id)) {
    throw new Error('Invalid workspace id');
  }
  return 'vigyl.secret.' + id;
}

export function validateEndpoint(host: string, port: number): void {
  // A bare DNS name or IPv4 address, never a URL or a userinfo component.
  if (typeof host !== 'string' || !host || host.length > 253 || /[^A-Za-z0-9.-]/.test(host) ||
      !host.split('.').every(label => label.length > 0 && label.length <= 63 &&
        !label.startsWith('-') && !label.endsWith('-'))) {
    throw new Error('Host must be a hostname or IPv4 address without a scheme, port or path');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be an integer from 1 to 65535');
  }
}

function validateWorkspace(value: unknown): Workspace {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid workspace');
  }
  const { id, name, host, port, deviceId, plaintextConfirmedHost } = value as Workspace;
  secretKey(id);
  validateEndpoint(host, port);
  if (typeof name !== 'string' || !name.trim()) throw new Error('Workspace name is required');
  if (typeof deviceId !== 'string' || /[^A-Za-z0-9_-]/.test(deviceId) || !isValidDeviceId(deviceId)) {
    throw new Error('Invalid device id');
  }
  // Explicit projection prevents extra fields (including secrets) from leaking.
  return {
    id, name: name.trim(), host, port, deviceId,
    ...(plaintextConfirmedHost === host ? { plaintextConfirmedHost } : {}),
  };
}

export class WorkspaceStorage {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: KeyValueStore) {}

  private async readList(): Promise<Workspace[]> {
    const raw = await this.store.getItemAsync(WORKSPACES_KEY);
    if (raw === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    // Skip bad entries one at a time. Discarding the whole list for one bad
    // entry looked safe, but the next save wrote that empty list back and
    // silently deleted every other server.
    const list: Workspace[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      try {
        const workspace = validateWorkspace(entry);
        if (seen.has(workspace.id)) continue;
        seen.add(workspace.id);
        list.push(workspace);
      } catch {
        // invalid entry: leave it out
      }
    }
    return list;
  }

  // Serialize reads and writes so overlapping updates cannot lose list entries
  // or pair one device's metadata with another device's secret.
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  listWorkspaces(): Promise<Workspace[]> {
    return this.run(() => this.readList());
  }

  saveWorkspace(workspace: Workspace, secret: string): Promise<void> {
    return this.run(async () => {
      const clean = validateWorkspace(workspace);
      if (typeof secret !== 'string' || !secret.trim()) throw new Error('Device secret is required');
      const list = await this.readList();
      const key = secretKey(clean.id);
      const previous = await this.store.getItemAsync(key);
      await this.store.setItemAsync(key, secret.trim());
      const index = list.findIndex(entry => entry.id === clean.id);
      if (index === -1) list.push(clean);
      else list[index] = clean;
      try {
        await this.store.setItemAsync(WORKSPACES_KEY, JSON.stringify(list));
      } catch (error) {
        if (previous === null) await this.store.deleteItemAsync(key);
        else await this.store.setItemAsync(key, previous);
        throw error;
      }
    });
  }

  removeWorkspace(id: string): Promise<void> {
    return this.run(async () => {
      const key = secretKey(id);
      const list = await this.readList();
      await this.store.deleteItemAsync(key);
      await this.store.setItemAsync(WORKSPACES_KEY, JSON.stringify(list.filter(entry => entry.id !== id)));
    });
  }

  /** Records the user's go-ahead for plain ws:// to this workspace's current host. */
  confirmPlaintext(id: string, host: string): Promise<void> {
    return this.run(async () => {
      secretKey(id);
      const list = await this.readList();
      const index = list.findIndex(entry => entry.id === id);
      const entry = list[index];
      if (!entry) throw new Error('Unknown workspace');
      // A go-ahead given for one host must never attach to another.
      if (entry.host !== host) throw new Error('Server changed; confirm again');
      list[index] = { ...entry, plaintextConfirmedHost: host };
      await this.store.setItemAsync(WORKSPACES_KEY, JSON.stringify(list));
    });
  }

  getCredentials(id: string): Promise<DeviceCredentials | null> {
    return this.run(async () => {
      const key = secretKey(id);
      const workspace = (await this.readList()).find(entry => entry.id === id);
      if (!workspace) return null;
      const secret = await this.store.getItemAsync(key);
      return secret?.trim() ? { deviceId: workspace.deviceId, secret } : null;
    });
  }
}
