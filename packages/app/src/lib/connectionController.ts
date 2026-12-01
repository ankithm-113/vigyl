import type { DeviceCredentials } from './auth';
import type { Workspace } from './storage';
import type { BeforeSend, SentRequest, VIGYLWSClient } from './wsClient';
import type { CommandState } from '../stores/commandStore';
import type { ConnectionState } from '../stores/connectionStore';
import type { WorkspaceState } from '../stores/workspaceStore';

/**
 * The one owner of the connection lifecycle.
 *
 * The guide's useWebSocket created a client per render path, keyed only on the
 * workspace id, and let any callback write to any store. The Day 4 and Days
 * 5-6 reviews listed what that breaks; this is the answer to each:
 *
 * - One client at a time. A new one is made when the active workspace changes
 *   or its host, port or device id change; the old one is detached first.
 * - Every callback checks its connection token (`beginConnection`) before
 *   touching a store, so nothing from an old client lands after a switch.
 * - Request ids are registered before the frame is sent (`beforeSend`), so a
 *   reply can never arrive for an entry that does not exist yet.
 * - Approve and deny record the decision on tap, linked to the original entry,
 *   so a submitted decision survives another approval arriving.
 * - On connection loss, commands still waiting for a reply are closed as
 *   errors (their replies went to the dead socket), but approvals still
 *   awaiting a decision are kept: the daemon holds them for this device and
 *   they can be answered after reconnecting.
 *
 * No React and no native modules, so it runs under node:test against the real
 * daemon server.
 */

interface Store<T> {
  getState(): T;
  subscribe(listener: (state: T, previous: T) => void): () => void;
}

/** What the controller needs from a client. VIGYLWSClient satisfies it. */
export type ClientLike = Pick<VIGYLWSClient, 'connect' | 'disconnect' | 'command' | 'approve' | 'deny' | 'on' | 'removeAllListeners'>;

export interface ControllerDeps {
  workspaces: Store<WorkspaceState>;
  commands: Store<CommandState>;
  connection: Store<ConnectionState>;
  createClient: (workspace: Workspace, getCredentials: (id: string) => Promise<DeviceCredentials | null>) => ClientLike;
}

export interface ConnectionController {
  /** Send a command. Returns its request id. Throws if not connected. */
  send(text: string): string;
  approve(entryId: string, approvalId: string): string;
  deny(entryId: string, approvalId: string): string;
  dispose(): void;
}

export const CONNECTION_LOST = 'Connection lost before the server replied.';

function sameEndpoint(a: Workspace | null, b: Workspace | null): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.host === b.host && a.port === b.port && a.deviceId === b.deviceId;
}

export function createConnectionController(deps: ControllerDeps): ConnectionController {
  const commands = () => deps.commands.getState();
  const connection = () => deps.connection.getState();

  let client: ClientLike | null = null;
  let token: number | null = null;
  let current: Workspace | null = null;
  let disposed = false;

  function closeUnfinished(): void {
    for (const entry of commands().commands) {
      if (entry.status === 'pending' || entry.status === 'streaming') {
        commands().setStatus(entry.id, 'error', CONNECTION_LOST);
      }
    }
  }

  function teardown(): void {
    const old = client;
    client = null;
    token = null;
    if (old) {
      // Detach first: an intentional disconnect must not be reported as a loss.
      old.removeAllListeners();
      old.disconnect();
    }
  }

  function start(workspace: Workspace): void {
    const t = connection().beginConnection(workspace.id);
    if (t === null) return;
    const c = deps.createClient(workspace, (id) => deps.workspaces.getState().getCredentials(id));
    client = c;
    token = t;
    const mine = () => !disposed && client === c && token === t;

    c.on('connected', () => {
      if (mine()) connection().setStatus(t, 'connected');
    });
    c.on('hello', (event) => {
      const serverTime = event.payload.serverTime;
      if (mine() && typeof serverTime === 'number') connection().setServerTime(t, serverTime);
    });
    c.on('disconnected', () => {
      if (!mine()) return;
      connection().setStatus(t, 'reconnecting');
      closeUnfinished();
    });
    c.on('unauthorized', () => {
      if (mine()) connection().setStatus(t, 'unauthorized');
    });
    c.on('progress', (event) => {
      if (mine()) commands().appendOutput(event.id, event.payload.message ?? '');
    });
    c.on('success', (event) => {
      if (mine()) commands().setStatus(event.id, 'success', event.payload.message);
    });
    c.on('error', (event) => {
      if (mine()) commands().setStatus(event.id, 'error', event.payload.message);
    });
    c.on('hitl_request', (event) => {
      if (!mine()) return;
      const p = event.payload;
      commands().markAwaitingApproval(event.id, {
        approvalId: p.approvalId ?? '',
        message: p.message ?? '',
        reasons: p.reasons ?? [],
        ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
        ...(p.command !== undefined ? { command: p.command } : {}),
      });
    });
    c.on('agent_state', (event) => {
      if (mine()) connection().setAgentState(t, event.payload);
    });

    // Status comes from the events above. A connect() that rejects (an
    // unauthorized refusal, or a teardown) must not overwrite a newer status.
    c.connect().catch(() => undefined);
  }

  function sync(): void {
    if (disposed) return;
    const state = deps.workspaces.getState();
    const active = state.workspaces.find((w) => w.id === state.activeId) ?? null;
    if (sameEndpoint(active, current)) return;

    const sameWorkspace = active !== null && current !== null && active.id === current.id;
    teardown();
    current = active ? { ...active } : null;

    if (sameWorkspace) {
      // Same workspace, new host/port/device: replies to requests sent over
      // the old connection will never arrive.
      closeUnfinished();
    } else {
      commands().setWorkspace(active?.id ?? null);
      connection().setWorkspace(active?.id ?? null);
    }
    if (active) start(active);
  }

  function connectedClient(): ClientLike {
    if (!client || token === null || !connection().connected) throw new Error('Not connected');
    return client;
  }

  // A reply that never comes (the socket died between sending and replying)
  // still has to end the entry, or it spins for ever.
  function watch(request: SentRequest, owner: ClientLike): string {
    request.result.catch(() => {
      // setStatus resolves approve/deny ids through their links, and ignores
      // ids the store no longer knows (e.g. after a workspace switch).
      if (client === owner) commands().setStatus(request.id, 'error', CONNECTION_LOST);
    });
    return request.id;
  }

  function decide(kind: 'approve' | 'deny', entryId: string, approvalId: string): string {
    const c = connectedClient();
    const register: BeforeSend = (id) => {
      commands().linkRequest(id, entryId);
      commands().recordApprovalDecision(id, kind === 'approve' ? 'approved' : 'denied');
    };
    const request = kind === 'approve' ? c.approve(approvalId, register) : c.deny(approvalId, register);
    return watch(request, c);
  }

  const unsubscribe = deps.workspaces.subscribe(() => sync());
  sync();

  return {
    send(text) {
      const c = connectedClient();
      const request = c.command(text, (id) => commands().addCommand(text, id));
      return watch(request, c);
    },
    approve: (entryId, approvalId) => decide('approve', entryId, approvalId),
    deny: (entryId, approvalId) => decide('deny', entryId, approvalId),
    dispose() {
      if (disposed) return;
      const t = token;
      disposed = true;
      unsubscribe();
      teardown();
      if (t !== null) connection().setStatus(t, 'idle');
    },
  };
}
