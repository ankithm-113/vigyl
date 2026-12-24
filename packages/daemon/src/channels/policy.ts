/**
 * Which approvals a chat channel may give, and the one path every channel's
 * Approve / Deny takes.
 *
 * The guide's security rule, kept exactly: a channel without biometric
 * (Telegram, Slack, Discord, Teams, and WhatsApp on its own path) may approve
 * only `write`-risk requests. A destructive request is refused there with
 * "approve it in the Vigyl app", and the owner's paired app devices can
 * approve it (they are its delegates; ChannelRegistry pushes it to them).
 * Telegram and Slack followed this rule from 2026-12-25 (Ankith); before, they
 * approved destructive requests too. The only way back, for every chat at
 * once, is channels.chat_destructive_approval: true, an explicit policy
 * switch, off by default.
 *
 * Risk comes from the pending approval's own subject, never from the chat
 * message or from what the channel remembers:
 *   - a tool call: the tool's annotations (destructiveHint, readOnlyHint, set
 *     by each server's risk table), whether it is a known tool at all, whether
 *     it is an untrusted plugin, and its name as a backstop;
 *   - a command: the Supervisor's isDestructive, its action, and the command
 *     text checked independently of the model, the same way hitl.ts gives the
 *     operator's keywords their own vote.
 * Anything not clearly `write` is `destructive`, and so is an approval that
 * cannot be found.
 */
import { logger } from '../logger';
import type { McpTool, McpToolCall } from '../mcp-guy';
import type { ProgressReporter } from '../self-heal';
import type { ParsedCommand } from '../supervisor';
import type { CommandResult } from '../daemon';
import type { ApprovalOwner } from '../hitl';
import type { ApprovalRisk, ChannelCapabilities, ChannelDaemon } from './types';

export const DESTRUCTIVE_CHAT_REFUSAL =
  'This request is destructive, and this chat cannot approve destructive requests: approve it in the Vigyl app.';

/** What a chat says when the approval is not pending at all (its risk is unknown, so it is refused too). */
export const NOT_PENDING_CHAT_REFUSAL = 'That approval is no longer pending: it expired or was already handled.';

/** Command words that delete, kill or overwrite. Compared as whole words. */
const DESTRUCTIVE_COMMAND_WORDS: ReadonlySet<string> = new Set([
  'rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'shred', 'truncate', 'mkfs', 'dd', 'fdisk', 'format',
  'kill', 'pkill', 'killall', 'taskkill', 'shutdown', 'reboot', 'halt', 'poweroff',
  'drop', 'delete', 'destroy', 'prune', 'purge', 'wipe', 'uninstall', 'remove-item', 'stop-process',
  'stop-computer', 'restart-computer', 'clear-content', 'rollback',
]);

/** Phrases that are destructive although no single word is. */
const DESTRUCTIVE_COMMAND_PHRASES: readonly string[] = [
  'push --force', 'push -f', 'push --delete', 'reset --hard', 'clean -f', 'clean -x', 'checkout -- .',
  'system prune', 'volume rm', 'branch -d', 'stash clear', 'chmod -r', 'chown -r', '--force-with-lease',
];

/** Supervisor actions that can take something down. */
const DESTRUCTIVE_ACTIONS: ReadonlySet<string> = new Set(['stop']);

/** Tool-name words that mark a destructive tool even if its server forgot the annotation. */
const DESTRUCTIVE_TOOL_WORDS: ReadonlySet<string> = new Set([
  'delete', 'destroy', 'drop', 'prune', 'purge', 'wipe', 'rollback', 'rebuild', 'poweroff', 'deallocate',
  'terminate', 'stop', 'down', 'remove', 'rm', 'reset', 'truncate', 'uninstall',
]);

const SEPARATORS = new Set([' ', ';', '|', '&', '(', ')', '<', '>', '`', '"', "'", ',', '=', '{', '}', String.fromCharCode(9), String.fromCharCode(10), String.fromCharCode(13)]);

function words(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const ch of text.toLowerCase()) {
    if (SEPARATORS.has(ch)) {
      if (current !== '') out.push(current);
      current = '';
    } else current += ch;
  }
  if (current !== '') out.push(current);
  // A path like /bin/rm or C:/x/del.exe counts by its last part.
  return out.map((word) => {
    const slash = Math.max(word.lastIndexOf('/'), word.lastIndexOf(String.fromCharCode(92)));
    const base = slash === -1 ? word : word.slice(slash + 1);
    return base.endsWith('.exe') ? base.slice(0, -4) : base;
  });
}

/** The risk of an approved shell command. */
export function commandRisk(parsed: Pick<ParsedCommand, 'command' | 'action' | 'isDestructive'>): ApprovalRisk {
  if (parsed.isDestructive) return 'destructive';
  if (DESTRUCTIVE_ACTIONS.has(parsed.action)) return 'destructive';
  const text = parsed.command.toLowerCase();
  if (words(text).some((word) => DESTRUCTIVE_COMMAND_WORDS.has(word))) return 'destructive';
  if (DESTRUCTIVE_COMMAND_PHRASES.some((phrase) => text.includes(phrase))) return 'destructive';
  return 'write';
}

/** The risk of an approved tool call. `tool` is the hub's record, undefined when unknown. */
export function toolRisk(tool: McpTool | undefined, call: Pick<McpToolCall, 'tool'>): ApprovalRisk {
  if (tool === undefined) return 'destructive';
  if (tool.destructive) return 'destructive';
  // A plugin's annotations are the plugin's own claim; only trust_tools counts.
  if (tool.plugin === true && tool.trusted !== true) return 'destructive';
  const parts = call.tool.toLowerCase().split('_');
  const joined = parts.join('');
  if (parts.some((part) => DESTRUCTIVE_TOOL_WORDS.has(part)) || joined.includes('poweroff')) return 'destructive';
  return 'write';
}

/**
 * May this channel approve a request of this risk? Biometric channels may
 * approve anything; others only `write`, unless the Enterprise switch is on.
 * An unknown risk counts as destructive.
 */
export function chatMayApprove(
  capabilities: ChannelCapabilities,
  risk: ApprovalRisk | undefined,
  chatDestructiveApproval: boolean,
): boolean {
  if (capabilities.biometric) return true;
  if (risk === 'write') return true;
  return chatDestructiveApproval;
}

export type Decision =
  | { kind: 'refused'; message: string }
  | { kind: 'denied'; denied: boolean }
  | { kind: 'ran'; result: CommandResult };

export interface DecisionInput {
  approvalId: string;
  /** The person who pressed the button, as an owner key (a Telegram chat id is a number). */
  owner: ApprovalOwner;
  approve: boolean;
  capabilities: ChannelCapabilities;
  channel: string;
  onProgress?: ProgressReporter;
}

/**
 * The only way a channel acts on an approval. Deny always reaches
 * daemon.deny (denying is safe); approve reaches daemon.approve only when
 * chatMayApprove allows the pending approval's risk. A refused approve leaves
 * the approval pending: it is not consumed.
 */
export class ApprovalDecider {
  constructor(
    private readonly daemon: Pick<ChannelDaemon, 'approve' | 'deny' | 'approvalRisk'>,
    private readonly options: { chatDestructiveApproval: boolean },
  ) {}

  get chatDestructiveApproval(): boolean {
    return this.options.chatDestructiveApproval;
  }

  /**
   * The risk and whether this channel may approve it, for drawing the prompt.
   * `pending` is false when no store holds it: still refused (unknown counts
   * as destructive), but a chat can say "no longer pending" instead.
   */
  assess(approvalId: string, capabilities: ChannelCapabilities): { risk: ApprovalRisk; allowed: boolean; pending: boolean } {
    const found = this.daemon.approvalRisk(approvalId);
    const risk: ApprovalRisk = found ?? 'destructive';
    return { risk, allowed: chatMayApprove(capabilities, found, this.options.chatDestructiveApproval), pending: found !== undefined };
  }

  async decide(input: DecisionInput): Promise<Decision> {
    if (!input.approve) {
      return { kind: 'denied', denied: this.daemon.deny(input.approvalId, { owner: input.owner }) };
    }
    const { risk, allowed } = this.assess(input.approvalId, input.capabilities);
    if (!allowed) {
      logger.warn('Chat approval of a destructive request refused', {
        channel: input.channel,
        approvalId: input.approvalId,
        risk,
      });
      return { kind: 'refused', message: DESTRUCTIVE_CHAT_REFUSAL };
    }
    const result = await this.daemon.approve(input.approvalId, input.onProgress ?? (() => undefined), {
      owner: input.owner,
    });
    return { kind: 'ran', result };
  }
}
