/**
 * Telegram behind the Channel interface (Month 14, feature 33).
 *
 * TelegramInterface (bot.ts) keeps its grammY bot, its commands, its
 * messages and its buttons. This adapter registers it in the daemon's
 * ChannelRegistry: start/stop come from the registry, every request the bot
 * receives goes through ChannelRegistry.dispatch (so the owner's paired app
 * devices are delegates and a destructive prompt reaches the app), and
 * results and prompts come back through sendResult / requestApproval.
 *
 * Approvals follow the channel rule (policy.ts): no biometric, so `write`
 * only. A destructive request shows Deny only and "approve it in the Vigyl
 * app"; an Approve press for one is refused and the approval stays pending.
 * channels.chat_destructive_approval: true restores chat approval of
 * destructive requests for every chat; it is read once, by the registry's
 * decider, which this adapter hands to the bot.
 */
import { TELEGRAM_CAPABILITIES, type TelegramInterface } from '../bot';
import type { ApprovalDecider } from './policy';
import type { ApprovalRequest, Channel, ChannelCapabilities, CommandListener, Result, Target } from './types';

export class TelegramChannel implements Channel {
  readonly id = 'telegram';
  readonly capabilities: ChannelCapabilities = TELEGRAM_CAPABILITIES;

  constructor(
    private readonly bot: Pick<
      TelegramInterface,
      'start' | 'stop' | 'setCommandListener' | 'useDecider' | 'deliver' | 'deliverApproval'
    >,
    decider: ApprovalDecider,
  ) {
    bot.useDecider(decider);
  }

  start(): Promise<void> {
    return this.bot.start();
  }

  stop(): Promise<void> {
    return this.bot.stop();
  }

  onCommand(cb: CommandListener): void {
    this.bot.setCommandListener(cb);
  }

  sendResult(target: Target, result: Result): Promise<void> {
    return this.bot.deliver(target, result);
  }

  requestApproval(target: Target, req: ApprovalRequest): Promise<boolean> {
    return this.bot.deliverApproval(target, req);
  }
}
