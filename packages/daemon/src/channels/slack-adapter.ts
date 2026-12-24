/**
 * Slack behind the Channel interface, as a thin wrapper (Month 14).
 *
 * SlackInterface (slack.ts, Month 5) is not changed: it still reads its own
 * messages, runs them through daemon.handleCommand, renders its own approval
 * prompts and sends button presses to daemon.approve/deny with the presser's
 * owner key. This wrapper only gives it the common lifecycle and a way to post
 * a result to its notify channel, so the registry can hold it beside Discord
 * and Teams. Porting Slack's message handling onto onCommand (and so onto the
 * chat approval rule in policy.ts) is a follow-up; until then Slack approves
 * exactly as it did.
 */
import type { SlackInterface } from '../slack';
import { renderResultMarkdown } from './render';
import type { ApprovalRequest, Channel, ChannelCapabilities, IncomingCommand, Result, Target } from './types';

/** Slack's limit on a section block is 3,000 characters. */
const SLACK_NOTICE_MAX = 2_800;

export class SlackChannel implements Channel {
  readonly id = 'slack';
  readonly capabilities: ChannelCapabilities = { buttons: true, threads: true, biometric: false };
  private readonly listeners: Array<(cmd: IncomingCommand) => void> = [];

  constructor(private readonly slack: Pick<SlackInterface, 'start' | 'stop' | 'notify'>) {}

  start(): Promise<void> {
    return this.slack.start();
  }

  stop(): Promise<void> {
    return this.slack.stop();
  }

  /** Kept for the port; SlackInterface runs its own commands and emits none. */
  onCommand(cb: (cmd: IncomingCommand) => void): void {
    this.listeners.push(cb);
  }

  /** Posts to notify_channel_id (a no-op without one); slack.ts sanitizes and escapes it. */
  async sendResult(_target: Target, result: Result): Promise<void> {
    await this.slack.notify(renderResultMarkdown(result, SLACK_NOTICE_MAX));
  }

  /**
   * Slack renders approval prompts only for requests it made itself, owned by
   * the Slack user who asked. One from elsewhere is not shown here.
   */
  async requestApproval(_target: Target, _req: ApprovalRequest): Promise<boolean> {
    return false;
  }
}
