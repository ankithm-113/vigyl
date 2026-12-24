/**
 * Shared fakes for the channel tests. Not exported from the package index.
 */
import { randomUUID } from 'crypto';
import type { ApprovalRequiredResult, CommandResult, HandleOptions } from '../src/daemon';
import type { ProgressReporter } from '../src/self-heal';
import type { ApprovalRisk, ChannelDaemon } from '../src/channels/types';

export interface DaemonCall {
  kind: 'handle' | 'approve' | 'deny';
  text?: string;
  approvalId?: string;
  owner: HandleOptions['owner'];
}

export function completed(command = 'df -h', output = 'Filesystem  Size'): CommandResult {
  return { status: 'completed', command, description: 'Check disk usage.', attempts: 1, exitCode: 0, output, patches: [] };
}

export function approvalResult(overrides: Partial<ApprovalRequiredResult> = {}): ApprovalRequiredResult {
  return {
    status: 'approval_required',
    approvalId: randomUUID(),
    command: 'git push origin main',
    description: 'Push the branch.',
    isDestructive: false,
    expiresAt: Date.now() + 300_000,
    reasons: ['it matches the "push" approval rule'],
    ...overrides,
  };
}

/** A ChannelDaemon that records calls; risks are set per approval id. */
export class FakeChannelDaemon implements ChannelDaemon {
  readonly calls: DaemonCall[] = [];
  readonly risks = new Map<string, ApprovalRisk>();
  /** Results handleCommand returns, in order; completed() when empty. */
  readonly queue: CommandResult[] = [];
  approveResult: CommandResult = completed('git push origin main', 'pushed');
  readonly status = { busy: false, version: '9.9.9', pendingApprovals: 2 };

  async handleCommand(text: string, _onProgress: ProgressReporter, options: HandleOptions = {}): Promise<CommandResult> {
    this.calls.push({ kind: 'handle', text, owner: options.owner });
    const next = this.queue.shift() ?? completed();
    if (next.status === 'approval_required') {
      this.risks.set(next.approvalId, this.risks.get(next.approvalId) ?? (next.isDestructive ? 'destructive' : 'write'));
    }
    return next;
  }

  async approve(approvalId: string, _onProgress: ProgressReporter, options: HandleOptions = {}): Promise<CommandResult> {
    this.calls.push({ kind: 'approve', approvalId, owner: options.owner });
    this.risks.delete(approvalId);
    return this.approveResult;
  }

  deny(approvalId: string, options: HandleOptions = {}): boolean {
    this.calls.push({ kind: 'deny', approvalId, owner: options.owner });
    return this.risks.delete(approvalId);
  }

  approvalRisk(approvalId: string): ApprovalRisk | undefined {
    return this.risks.get(approvalId);
  }

  of(kind: DaemonCall['kind']): DaemonCall[] {
    return this.calls.filter((call) => call.kind === kind);
  }
}

/** Poll until `check` is true, or fail after `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 3_000, what = 'condition'): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that records requests and answers 200 (or what `answer` says). */
export function recordingFetch(answer?: (request: RecordedRequest) => { status: number; text: string } | undefined): {
  requests: RecordedRequest[];
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
} {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    fetch: async (url, init) => {
      let body: unknown = init.body;
      if (typeof init.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const request = { method: init.method, url, headers: init.headers, body };
      requests.push(request);
      const reply = answer?.(request) ?? { status: 200, text: '{}' };
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => reply.text };
    },
  };
}
