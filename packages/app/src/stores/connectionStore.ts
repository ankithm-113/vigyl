import { create } from 'zustand';
import type { AgentState } from '../lib/wsClient';

/**
 * Connection status and the live agent pipeline, for one connection at a time.
 *
 * The guide keeps a bare `connected` flag and whatever agent state arrived
 * last. Both go wrong when the connection changes: a late `agent_state` from
 * the old server would light up the new server's pipeline, and a pipeline
 * frozen at "executing" after the socket drops looks like work in progress.
 *
 * A workspace id is not enough to tell connections apart (found in review):
 * switching office -> home -> office would let a late callback from the
 * first office connection through, and so would replacing a workspace's host
 * or secret under the same id. So every connection gets a token from
 * `beginConnection`, and an update carrying any other token is dropped.
 */

export type ConnectionStatus =
  /** No workspace selected, or not asked to connect yet. */
  | 'idle'
  | 'connecting'
  | 'connected'
  /** Was connected or trying; the client is backing off before retrying. */
  | 'reconnecting'
  /** The daemon refused the credentials (4001). The client has stopped. */
  | 'unauthorized';

export const IDLE_AGENTS: Readonly<AgentState> = Object.freeze({
  supervisor: 'idle',
  machinePeer: 'idle',
  monitor: 'idle',
  mcpGuy: 'idle',
});

export interface ConnectionState {
  workspaceId: string | null;
  /** Token of the current connection; 0 until one begins. */
  connectionId: number;
  status: ConnectionStatus;
  /** Convenience for the guide's screens: `status === 'connected'`. */
  connected: boolean;
  agentState: AgentState;
  /** Daemon clock minus phone clock, from the current connection's hello. */
  clockOffsetMs: number;

  /** Switch workspace. A different id resets everything and invalidates old tokens. */
  setWorkspace: (workspaceId: string | null) => void;
  /**
   * Start a connection for the active workspace and return its token, or null
   * if `workspaceId` is not active. Call it for every new client, including a
   * reconnect with replaced credentials: it invalidates the previous token.
   */
  beginConnection: (workspaceId: string) => number | null;
  /** Ignored unless `connectionId` is the current token. */
  setStatus: (connectionId: number, status: ConnectionStatus) => void;
  /** Ignored unless `connectionId` is current and the connection is up. */
  setAgentState: (connectionId: number, agentState: AgentState) => void;
  /** Record the daemon's clock from `hello`. Ignored unless `connectionId` is current. */
  setServerTime: (connectionId: number, serverTime: number, localNow?: number) => void;
  /**
   * The daemon's time now, estimated from the phone clock plus the offset.
   * Approval deadlines are daemon timestamps, so countdowns use this.
   */
  serverNow: (localNow?: number) => number;
  reset: () => void;
}

const AGENT_VALUES: { [K in keyof AgentState]: readonly AgentState[K][] } = {
  supervisor: ['idle', 'parsing', 'routing'],
  machinePeer: ['idle', 'executing', 'healing'],
  monitor: ['idle', 'watching', 'classifying'],
  mcpGuy: ['idle', 'calling', 'done'],
};

/** True when every field is one of the four agents' known states. */
export function isAgentState(value: unknown): value is AgentState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (Object.keys(AGENT_VALUES) as (keyof AgentState)[]).every((agent) =>
    (AGENT_VALUES[agent] as readonly unknown[]).includes(record[agent]),
  );
}

const STATUSES: readonly ConnectionStatus[] = ['idle', 'connecting', 'connected', 'reconnecting', 'unauthorized'];

export function createConnectionStore() {
  // Tokens only ever increase, across workspaces and resets, so a token from
  // any earlier connection can never match a later one.
  let lastToken = 0;

  return create<ConnectionState>()((set, get) => ({
    workspaceId: null,
    connectionId: 0,
    status: 'idle',
    connected: false,
    agentState: { ...IDLE_AGENTS },
    clockOffsetMs: 0,

    setWorkspace: (workspaceId) => {
      if (workspaceId === get().workspaceId) return;
      set({ workspaceId, connectionId: ++lastToken, status: 'idle', connected: false, agentState: { ...IDLE_AGENTS }, clockOffsetMs: 0 });
    },

    beginConnection: (workspaceId) => {
      if (workspaceId !== get().workspaceId) return null;
      const connectionId = ++lastToken;
      set({ connectionId, status: 'connecting', connected: false, agentState: { ...IDLE_AGENTS }, clockOffsetMs: 0 });
      return connectionId;
    },

    setServerTime: (connectionId, serverTime, localNow = Date.now()) => {
      if (connectionId !== get().connectionId || !Number.isFinite(serverTime) || !Number.isFinite(localNow)) return;
      // Ignores network latency (tens of ms); a deadline is minutes long.
      set({ clockOffsetMs: serverTime - localNow });
    },

    serverNow: (localNow = Date.now()) => localNow + get().clockOffsetMs,

    setStatus: (connectionId, status) => {
      if (connectionId !== get().connectionId || !STATUSES.includes(status)) return;
      const connected = status === 'connected';
      // Agent state is only meaningful while the socket is up. Leaving it at
      // "executing" after a drop would show work that nobody is reporting on.
      set(connected ? { status, connected } : { status, connected, agentState: { ...IDLE_AGENTS } });
    },

    setAgentState: (connectionId, agentState) => {
      const current = get();
      if (connectionId !== current.connectionId || !current.connected || !isAgentState(agentState)) return;
      // Copy only the four known fields, so extra keys from the wire never
      // reach the screens.
      set({
        agentState: {
          supervisor: agentState.supervisor,
          machinePeer: agentState.machinePeer,
          monitor: agentState.monitor,
          mcpGuy: agentState.mcpGuy,
        },
      });
    },

    reset: () =>
      set({ workspaceId: null, connectionId: ++lastToken, status: 'idle', connected: false, agentState: { ...IDLE_AGENTS }, clockOffsetMs: 0 }),
  }));
}

export const useConnectionStore = createConnectionStore();
