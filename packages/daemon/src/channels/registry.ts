/**
 * The channels the daemon runs (Month 14). VigylDaemon owns one: start()
 * starts the registered channels, stop() stops them first. A channel that
 * fails to start is logged and survived, like Slack in run.ts: one bad token
 * must not take the daemon or the other channels down.
 *
 * The registry is also the command path: a channel's onCommand lands in
 * dispatch(), which calls daemon.handleCommand with the channel's owner key
 * and hands the result back to the channel (sendResult, or requestApproval
 * when the daemon asks for one). Every command is made with the owner's
 * paired app devices as delegates, and an approval this channel may only deny
 * (a destructive one, policy.ts) is pushed to them: the app is where it is
 * approved.
 */
import { logger } from '../logger';
import { ApprovalDecider } from './policy';
import type { HandleOptions } from '../daemon';
import type { Channel, ChannelDaemon, IncomingCommand } from './types';

/** How the app names the chat an approval came from ("Requested by Telegram"). */
const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  teams: 'Teams',
  'google-chat': 'Google Chat',
};

export function channelLabel(id: string): string {
  return CHANNEL_LABELS[id] ?? id.slice(0, 32);
}

export interface ChannelRegistryOptions {
  /** channels.chat_destructive_approval: the Enterprise switch. Default false. */
  chatDestructiveApproval?: boolean;
}

function reasonOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

export class ChannelRegistry {
  private readonly channels = new Map<string, Channel>();
  private readonly running = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private started = false;
  /** The decision path every channel's buttons use. */
  readonly decider: ApprovalDecider;

  constructor(
    private readonly daemon: ChannelDaemon,
    options: ChannelRegistryOptions = {},
  ) {
    this.decider = new ApprovalDecider(daemon, { chatDestructiveApproval: options.chatDestructiveApproval === true });
  }

  /** Add a channel. When the registry is already started, the channel is started now. */
  async register(channel: Channel): Promise<void> {
    if (this.channels.has(channel.id)) throw new Error('A channel with id "' + channel.id + '" is already registered');
    this.channels.set(channel.id, channel);
    channel.onCommand((cmd) => {
      const work = this.dispatch(channel, cmd);
      this.inFlight.add(work);
      void work.finally(() => this.inFlight.delete(work));
      return work;
    });
    if (this.started) await this.startOne(channel);
  }

  get(id: string): Channel | undefined {
    return this.channels.get(id);
  }

  /** Registered channel ids, and which of them are running. */
  list(): Array<{ id: string; running: boolean }> {
    return [...this.channels.keys()].map((id) => ({ id, running: this.running.has(id) }));
  }

  /** Start every registered channel. Resolves with the ids that started. */
  async startAll(): Promise<string[]> {
    this.started = true;
    for (const channel of this.channels.values()) await this.startOne(channel);
    return [...this.running];
  }

  /** Stop every running channel. Never throws. */
  async stopAll(): Promise<void> {
    this.started = false;
    for (const channel of this.channels.values()) {
      if (!this.running.has(channel.id)) continue;
      try {
        await channel.stop();
      } catch (err) {
        logger.warn('Channel did not stop cleanly', { channel: channel.id, reason: reasonOf(err) });
      }
      this.running.delete(channel.id);
    }
  }

  /** Resolves when every command dispatched so far has been answered. For tests and shutdown. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private async startOne(channel: Channel): Promise<void> {
    if (this.running.has(channel.id)) return;
    try {
      await channel.start();
      this.running.add(channel.id);
      logger.info('Channel started', { channel: channel.id });
    } catch (err) {
      logger.error('Channel could not start; the daemon keeps running without it', {
        channel: channel.id,
        reason: reasonOf(err),
      });
      await channel.stop().catch(() => undefined);
    }
  }

  /** One command from a channel, through the daemon's command path. Never throws. */
  async dispatch(channel: Channel, cmd: IncomingCommand): Promise<void> {
    try {
      if (cmd.kind === 'status') {
        const status = this.daemon.status;
        const text =
          status === undefined
            ? 'Vigyl is running.'
            : 'Vigyl ' + status.version + ': ' + (status.busy ? 'running a command' : 'idle') +
              ', ' + status.pendingApprovals + ' approval(s) pending.';
        await channel.sendResult(cmd.target, { status: 'notice', text });
        return;
      }
      const delegates = this.daemon.appApprovers?.() ?? [];
      const options: HandleOptions = delegates.length === 0 ? { owner: cmd.owner } : { owner: cmd.owner, delegates };
      const result = await this.daemon.handleCommand(cmd.text, cmd.onProgress ?? (() => undefined), options);
      if (result.status === 'approval_required') {
        const { risk, allowed } = this.decider.assess(result.approvalId, channel.capabilities);
        // A request this chat may only deny goes to the app as well, where it can be approved.
        const offered = !allowed && this.daemon.offerToApp?.(result, channelLabel(channel.id)) === true;
        const delivered = await channel.requestApproval(cmd.target, { ...result, risk, chatMayApprove: allowed });
        if (!delivered && !offered) {
          // Nobody can press a button that was never shown: do not leave it pending.
          this.daemon.deny(result.approvalId, { owner: cmd.owner });
          logger.warn('Approval prompt not delivered; the request was denied', { channel: channel.id });
        }
        return;
      }
      await channel.sendResult(cmd.target, result);
    } catch (err) {
      logger.error('Channel command failed', { channel: channel.id, reason: reasonOf(err) });
      await channel.sendResult(cmd.target, { status: 'error', reason: reasonOf(err) }).catch(() => undefined);
    }
  }
}
