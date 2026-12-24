/**
 * Slack behind the Channel interface (Month 14).
 *
 * SlackInterface (slack.ts, Month 5) still reads its own Socket Mode events,
 * checks who may talk to it, renders its own messages and buttons, and checks
 * that only the requester presses them. Registered through this adapter, each
 * command it accepts goes through ChannelRegistry.dispatch (the owner's
 * paired app devices become delegates, and a prompt Slack may only deny is
 * pushed to the app), and the answer comes back through sendResult /
 * requestApproval into the same thread.
 *
 * Approvals follow the channel rule (policy.ts): `write` only. A destructive
 * request shows Deny only and "approve it in the Vigyl app"; an Approve click
 * for one is refused and stays pending. channels.chat_destructive_approval
 * is the one switch back, read by the registry's decider handed over here.
 */
import { SLACK_CAPABILITIES, type SlackInterface } from '../slack';
import type { ApprovalDecider } from './policy';
import type { ApprovalRequest, Channel, ChannelCapabilities, CommandListener, Result, Target } from './types';

export class SlackChannel implements Channel {
  readonly id = 'slack';
  readonly capabilities: ChannelCapabilities = SLACK_CAPABILITIES;

  constructor(
    private readonly slack: Pick<
      SlackInterface,
      'start' | 'stop' | 'setCommandListener' | 'useDecider' | 'deliverTo' | 'deliverApprovalTo'
    >,
    decider: ApprovalDecider,
  ) {
    slack.useDecider(decider);
  }

  start(): Promise<void> {
    return this.slack.start();
  }

  stop(): Promise<void> {
    return this.slack.stop();
  }

  onCommand(cb: CommandListener): void {
    this.slack.setCommandListener(cb);
  }

  /** Into the command's thread; a Target Slack did not make goes to notify_channel_id (a no-op without one). */
  sendResult(target: Target, result: Result): Promise<void> {
    return this.slack.deliverTo(target, result);
  }

  /** In the requester's thread; a Target Slack did not make is not shown here. */
  requestApproval(target: Target, req: ApprovalRequest): Promise<boolean> {
    return this.slack.deliverApprovalTo(target, req);
  }
}
