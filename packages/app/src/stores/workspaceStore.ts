import { create } from 'zustand';
import type { Workspace, WorkspaceStorage } from '../lib/storage';
import type { DeviceCredentials } from '../lib/auth';

type Storage = Pick<WorkspaceStorage, 'listWorkspaces' | 'saveWorkspace' | 'removeWorkspace' | 'getCredentials' | 'confirmPlaintext'> &
  Partial<Pick<WorkspaceStorage, 'getRelayCredential' | 'saveRelayCredential'>>;

export interface WorkspaceState {
  workspaces: Workspace[];
  activeId: string | null;
  loaded: boolean;
  lastError: string | null;
  /**
   * Bumped every time credentials are saved. Not a secret and not derived from
   * one: it only tells the connection layer that a reconnect is needed (for
   * example after correcting a wrong secret for the same server).
   */
  credentialsRevision: number;
  load(): Promise<void>;
  addWorkspace(workspace: Workspace, secret: string): Promise<void>;
  removeWorkspace(id: string): Promise<void>;
  setActive(id: string): void;
  /** The user's one-time go-ahead for plain ws:// to this server's host. */
  confirmPlaintext(id: string): Promise<void>;
  getCredentials(id: string): Promise<DeviceCredentials | null>;
  /** The relay client credential for a server reached via the relay (Month 10). */
  getRelayCredential(id: string): Promise<string | null>;
  saveRelayCredential(id: string, credential: string): Promise<void>;
}

function metadata({ id, name, host, port, deviceId, plaintextConfirmedHost, relay }: Workspace): Workspace {
  return {
    id, name: name.trim(), host, port, deviceId,
    ...(plaintextConfirmedHost === host ? { plaintextConfirmedHost } : {}),
    ...(relay ? { relay: { url: relay.url, serverId: relay.serverId } } : {}),
  };
}

function activeIdFor(workspaces: Workspace[], activeId: string | null): string | null {
  return workspaces.some(workspace => workspace.id === activeId) ? activeId : workspaces[0]?.id ?? null;
}

function buildWorkspaceStore(getStorage: () => Storage) {
  let queue: Promise<unknown> = Promise.resolve();

  // Serialize the whole read, persist, publish sequence, not just the writes.
  function run<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.catch(() => undefined);
    return result;
  }

  return create<WorkspaceState>((set, get) => ({
    workspaces: [],
    activeId: null,
    loaded: false,
    lastError: null,
    credentialsRevision: 0,

    load: () => run(async () => {
      const storage = getStorage();
      try {
        const workspaces = (await storage.listWorkspaces()).map(metadata);
        set({ workspaces, activeId: activeIdFor(workspaces, get().activeId), loaded: true, lastError: null });
      } catch {
        // Storage errors may carry sensitive native error details.
        set({ lastError: 'Could not load workspaces' });
      }
    }),

    addWorkspace: async (workspace, secret) => {
      const clean = metadata(workspace);
      return run(async () => {
        const storage = getStorage();
        // Read before writing so adding before load also preserves saved entries,
        // and a failed read cannot turn a successful write into a reported failure.
        const workspaces = (await storage.listWorkspaces()).map(metadata);
        await storage.saveWorkspace(clean, secret);
        const index = workspaces.findIndex(entry => entry.id === clean.id);
        if (index === -1) workspaces.push(clean);
        else workspaces[index] = clean;
        set({ workspaces, activeId: clean.id, loaded: true, lastError: null, credentialsRevision: get().credentialsRevision + 1 });
      });
    },

    removeWorkspace: id => run(async () => {
      const storage = getStorage();
      const workspaces = (await storage.listWorkspaces()).map(metadata).filter(entry => entry.id !== id);
      await storage.removeWorkspace(id);
      set({ workspaces, activeId: activeIdFor(workspaces, get().activeId), loaded: true, lastError: null });
    }),

    setActive: id => {
      if (get().workspaces.some(workspace => workspace.id === id)) set({ activeId: id });
    },

    confirmPlaintext: id => run(async () => {
      const workspace = get().workspaces.find(entry => entry.id === id);
      if (!workspace) return;
      await getStorage().confirmPlaintext(id, workspace.host);
      set({
        workspaces: get().workspaces.map(entry =>
          entry.id === id && entry.host === workspace.host ? { ...entry, plaintextConfirmedHost: workspace.host } : entry),
      });
    }),

    getCredentials: id => run(() => getStorage().getCredentials(id)),
    getRelayCredential: id => run(async () => (await getStorage().getRelayCredential?.(id)) ?? null),
    saveRelayCredential: (id, credential) => run(async () => {
      await getStorage().saveRelayCredential?.(id, credential);
    }),
  }));
}

export function createWorkspaceStore(storage: Storage) {
  return buildWorkspaceStore(() => storage);
}

let configuredStorage: Storage | undefined;

export function configureWorkspaceStorage(storage: Storage): void {
  configuredStorage = storage;
}

export const useWorkspaceStore = buildWorkspaceStore(() => {
  if (!configuredStorage) throw new Error('Workspace storage is not configured');
  return configuredStorage;
});
