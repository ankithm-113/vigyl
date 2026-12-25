import { create } from 'zustand';
import type { OnCallApproval } from '../lib/wsClient';
import type { ServerEvent } from '@vigylx/daemon';
import type { ResultSummary } from '../lib/lowBandwidth';
import type { StepUp } from '../lib/stepUp';

export const MAX_COMMANDS = 50;
export const MAX_OUTPUT_LINES = 500;
const MAX_OUTPUT_LINE_LENGTH = 2000;
const ANSI_SEQUENCE = new RegExp(String.fromCharCode(27) + '[[][0-?]*[ -/]*[@-~]', 'g');

function outputLines(output: string): string[] {
  const lines = output.replaceAll(String.fromCharCode(13), '').replace(ANSI_SEQUENCE, '')
    .split(String.fromCharCode(10));
  while (lines.at(-1) === '') lines.pop();
  return lines.slice(-MAX_OUTPUT_LINES).map(line => line.slice(0, MAX_OUTPUT_LINE_LENGTH));
}

function mergeResultOutput(previous: string[], output: string | undefined): string[] {
  if (output === undefined) return previous;
  const lines = output.replaceAll(String.fromCharCode(13), '').replace(ANSI_SEQUENCE, '')
    .split(String.fromCharCode(10));
  while (lines.at(-1) === '') lines.pop();
  if (!lines.length) return previous;
  const retained = lines.slice(-MAX_OUTPUT_LINES).map(line => line.slice(0, MAX_OUTPUT_LINE_LENGTH));

  // Progress currently carries status messages only. If the start of the
  // result was already streamed, reuse that overlap without removing genuine
  // repeated lines within the terminal output itself.
  let overlap = Math.min(previous.length, retained.length);
  while (overlap > 0 && !retained.slice(0, overlap).every(
    (line, i) => line === previous[previous.length - overlap + i],
  )) overlap--;
  return [...previous, ...retained.slice(overlap)].slice(-MAX_OUTPUT_LINES);
}

export type ApprovalMetadata = Required<Pick<ServerEvent['payload'], 'approvalId' | 'message' | 'reasons'>> &
  Pick<ServerEvent['payload'], 'expiresAt' | 'command'> & OnCallApproval & {
    /** Part 3 (139): the approval needs a second factor (lib/stepUp.ts). Never holds a code. */
    stepUp?: StepUp;
    /** Why the last approve was refused while the approval stays pending (a wrong or used code). */
    notice?: string;
  };
export type ApprovalDecision = 'approved' | 'denied';

export interface CommandEntry {
  id: string;
  text: string;
  output: string[];
  status: 'pending' | 'streaming' | 'success' | 'error' | 'awaiting_approval' | 'denied';
  timestamp: Date;
  message?: string;
  approval?: ApprovalMetadata & { decision?: ApprovalDecision };
  /** Part 2: the server sent the first and last lines only (low-bandwidth mode). */
  summarized?: ResultSummary;
  /** Part 2: the full output was fetched with /logs; `truncated` when only its tail fitted. */
  fullLog?: { truncated: boolean };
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
  setStatus(requestId: string, status: 'success' | 'error', message?: string, output?: string): void;
  /** Part 2: mark a result as summarized by the server. */
  markSummarized(requestId: string, summary: ResultSummary): void;
  /** Part 2: put the full output (from /logs) in place of the summary. */
  replaceOutput(requestId: string, output: string, truncated: boolean): void;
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
      setStatus: (requestId, status, message, output) => update(requestId, command => ({
        ...command,
        output: mergeResultOutput(command.output, output),
        status: command.status === 'denied' && status === 'success' ? 'denied' : status,
        message,
      })),

      markSummarized: (requestId, summary) => update(requestId, command => ({
        ...command, summarized: { totalLines: summary.totalLines, omittedLines: summary.omittedLines },
      })),

      replaceOutput: (requestId, output, truncated) => update(requestId, command => {
        const { summarized: _summarized, ...rest } = command;
        return { ...rest, output: outputLines(output), fullLog: { truncated: truncated === true } };
      }),

      clear: () => {
        links.clear();
        set({ commands: [] });
      },
    };
  });
}

export const useCommandStore = createCommandStore();
