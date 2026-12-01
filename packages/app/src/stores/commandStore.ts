import { create } from 'zustand';
import type { ServerEvent } from '@vigylx/daemon';

export const MAX_COMMANDS = 50;
export const MAX_OUTPUT_LINES = 500;

export type ApprovalMetadata = Required<Pick<ServerEvent['payload'], 'approvalId' | 'message' | 'reasons'>> &
  Pick<ServerEvent['payload'], 'expiresAt' | 'command'>;
export type ApprovalDecision = 'approved' | 'denied';

export interface CommandEntry {
  id: string;
  text: string;
  output: string[];
  status: 'pending' | 'streaming' | 'success' | 'error' | 'awaiting_approval' | 'denied';
  timestamp: Date;
  message?: string;
  approval?: ApprovalMetadata & { decision?: ApprovalDecision };
}

export interface CommandState {
  workspaceId: string | null;
  commands: CommandEntry[];
  setWorkspace(id: string | null): void;
  addCommand(text: string, requestId: string): void;
  linkRequest(requestId: string, entryId: string): void;
  appendOutput(requestId: string, line: string): void;
  markAwaitingApproval(requestId: string, approval: ApprovalMetadata): void;
  recordApprovalDecision(requestId: string, decision: ApprovalDecision): void;
  setStatus(requestId: string, status: 'success' | 'error', message?: string): void;
  clear(): void;
}

export function createCommandStore() {
  return create<CommandState>((set, get) => {
    // Approve/deny frames have their own request IDs; their events still
    // belong to the original command entry.
    const links = new Map<string, string>();

    function find(requestId: string): CommandEntry | undefined {
      const id = links.get(requestId) ?? requestId;
      return get().commands.find(command => command.id === id);
    }

    function update(requestId: string, change: (command: CommandEntry) => CommandEntry): void {
      const entry = find(requestId);
      if (!entry) return;
      const updated = change(entry);
      if (updated !== entry) {
        set(state => ({ commands: state.commands.map(command => command.id === entry.id ? updated : command) }));
      }
    }

    return {
      workspaceId: null,
      commands: [],

      setWorkspace: id => {
        if (id === get().workspaceId) return;
        links.clear();
        set({ workspaceId: id, commands: [] });
      },

      addCommand: (text, requestId) => {
        if (get().workspaceId === null || find(requestId)) return;
        const entry: CommandEntry = { id: requestId, text, output: [], status: 'pending', timestamp: new Date() };
        const commands = [entry, ...get().commands].slice(0, MAX_COMMANDS);
        const retained = new Set(commands.map(command => command.id));
        for (const [id, entryId] of links) {
          if (!retained.has(entryId)) links.delete(id);
        }
        set({ commands });
      },

      linkRequest: (requestId, entryId) => {
        if (find(requestId)) return;
        const entry = find(entryId);
        if (entry) links.set(requestId, entry.id);
      },

      appendOutput: (requestId, line) => update(requestId, command => ({
        ...command, output: [...command.output, line].slice(-MAX_OUTPUT_LINES), status: 'streaming',
      })),

      markAwaitingApproval: (requestId, approval) => update(requestId, command => ({
        ...command, status: 'awaiting_approval', approval: { ...approval, reasons: [...approval.reasons] },
      })),

      recordApprovalDecision: (requestId, decision) => update(requestId, command => command.approval ? {
        ...command,
        status: command.status !== 'awaiting_approval' ? command.status : decision === 'denied' ? 'denied' : 'pending',
        approval: { ...command.approval, decision },
      } : command),

      // The daemon confirms a deny with a `success` event ("Denied."). That
      // success belongs to the deny, not the command, so it must not turn a
      // refused command into a green tick. A failed deny still shows as an error.
      setStatus: (requestId, status, message) => update(requestId, command => ({
        ...command,
        status: command.status === 'denied' && status === 'success' ? 'denied' : status,
        message,
      })),

      clear: () => {
        links.clear();
        set({ commands: [] });
      },
    };
  });
}

export const useCommandStore = createCommandStore();
