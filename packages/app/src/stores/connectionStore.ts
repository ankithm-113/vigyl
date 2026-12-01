import { create } from 'zustand';
import type { AgentState } from '../lib/wsClient';

/**
 * Connection status and the live agent pipeline, for the active workspace only.
 *
 * The guide keeps a bare `connected` flag and whatever agent state arrived
 * last. Both go wrong on a workspace switch: a late `agent_state` from the old
 * server would light up the new server's pipeline, and a pipeline frozen at
 * "executing" when the socket drops looks like work in progress. So every
 * update names the workspace it belongs to, and anything for another
 * workspace is dropped.
 */

export type ConnectionStatus =
  /** No workspace selected, or not asked to connect yet. */
  | 'idle'
  | 'connecting'
  | 'connected'
  /** Was connected; the client is backing off before retrying. */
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
  status: ConnectionStatus;
  /** Convenience for the guide's screens: `status === 'connected'`. */
  connected: boolean;
  agentState: AgentState;

  /** Switch workspace. A different id resets status and agents. */
  setWorkspace: (workspaceId: string | null) => void;
  /** Ignored unless `workspaceId` is the active one. */
  setStatus: (workspaceId: string, status: ConnectionStatus) => void;
  /** Ignored unless `workspaceId` is the active one and it is connected. */
  setAgentState: (workspaceId: string, agentState: AgentState) => void;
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
  return create<ConnectionState>()((set, get) => ({
    workspaceId: null,
    status: 'idle',
    connected: false,
    agentState: { ...IDLE_AGENTS },

    setWorkspace: (workspaceId) => {
      if (workspaceId === get().workspaceId) return;
      set({ workspaceId, status: 'idle', connected: false, agentState: { ...IDLE_AGENTS } });
    },

    setStatus: (workspaceId, status) => {
      if (workspaceId !== get().workspaceId || !STATUSES.includes(status)) return;
      const connected = status === 'connected';
      // Agent state is only meaningful while the socket is up. Leaving it at
      // "executing" after a drop would show work that nobody is reporting on.
      set(connected ? { status, connected } : { status, connected, agentState: { ...IDLE_AGENTS } });
    },

    setAgentState: (workspaceId, agentState) => {
      const current = get();
      if (workspaceId !== current.workspaceId || !current.connected || !isAgentState(agentState)) return;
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

    reset: () => set({ workspaceId: null, status: 'idle', connected: false, agentState: { ...IDLE_AGENTS } }),
  }));
}

export const useConnectionStore = createConnectionStore();
