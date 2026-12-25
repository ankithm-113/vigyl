/**
 * Telegram, optional (follow-up to Month 14): the bot is built and registered
 * only when telegramEnabled(config). Month 1 made Telegram the only interface,
 * so the token was required and a daemon that lost polling exited; the owner
 * now uses the app (WebSocket), the dashboard, Slack and the API, and Telegram
 * is one channel among them.
 *
 * Off: no Bot is constructed and nothing polls. Every Telegram sender lives in
 * TelegramInterface (health alerts, runbook suggestions, schedule reports,
 * approval prompts), subscribed from its constructor, so not building it skips
 * all of them; the daemon still publishes to its alert feed, which the app,
 * Slack and WhatsApp read on their own. Approvals: with no bot there are no
 * chat approvers, so only the paired app devices can approve, as before.
 *
 * On: unchanged, except what a polling stop does (onPollingStopped below).
 */
import { telegramEnabled, type VigylConfig } from '../config';
import { TelegramInterface } from '../bot';
import type { ApprovalRequiredResult, CommandResult, VigylDaemon } from '../daemon';
import { logger } from '../logger';
import { TelegramChannel } from './telegram';

/** Retry delays after polling stops while the app can still reach the daemon; the last one repeats. */
export const TELEGRAM_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 60_000, 300_000];

/** What this module needs from the bot (TelegramInterface; tests pass a fake). */
export type TelegramBot = Pick<
  TelegramInterface,
  | 'start'
  | 'stop'
  | 'restartPolling'
  | 'setCommandListener'
  | 'useDecider'
  | 'deliver'
  | 'deliverApproval'
  | 'mayApprove'
  | 'approverChatIds'
  | 'requestApproval'
>;

type SetupDaemon = Pick<VigylDaemon, 'channels' | 'alerts' | 'offerToApp'>;

export interface TelegramSetupOptions {
  /**
   * Can the owner reach this daemon some other way right now (the app's
   * WebSocket server is up)? Read when polling stops, not at startup, so a
   * WebSocket server that failed to bind counts as absent.
   */
  appInterface: () => boolean;
  /** Polling stopped and nothing else reaches the daemon: the caller exits (run.ts). */
  exit: (reason: string) => void;
  /** Builds the bot. Default: TelegramInterface. */
  createBot?: (
    config: VigylConfig,
    daemon: VigylDaemon,
    onPollingStopped: (reason: string) => void,
    onPollingStarted: () => void,
  ) => TelegramBot;
  retryDelaysMs?: readonly number[];
}

export interface TelegramSetup {
  /** telegramEnabled(config): false means no bot exists. */
  readonly enabled: boolean;
  /** For /server: registered and not stopped (false between a polling stop and the retry that brings it back). */
  running(): boolean;
  /** Private chats asked to approve for things with no chat of their own. Empty when off. */
  approverChatIds(): number[];
  /**
   * Ask the owner to approve something with no chat of its own (API keys, the
   * MCP gateway, CI webhooks, proposals). On: the private chats, and the app
   * when a chat may not approve it. Off: the app only.
   */
  askOwner(result: ApprovalRequiredResult, requestedBy: string): Promise<CommandResult | 'denied'>;
  /** Cancel a pending retry. The bot itself is stopped by daemon.stop() (the channel registry). */
  stop(): void;
}

export async function setupTelegram(
  config: VigylConfig,
  daemon: VigylDaemon,
  options: TelegramSetupOptions,
): Promise<TelegramSetup> {
  if (!telegramEnabled(config)) {
    // Said once, at start; nothing below warns again.
    logger.info(config.telegram.bot_token === '' ? 'Telegram off: no bot token' : 'Telegram off: telegram.enabled is false');
    return offSetup(daemon);
  }

  const delays = options.retryDelaysMs !== undefined && options.retryDelaysMs.length > 0 ? options.retryDelaysMs : TELEGRAM_RETRY_DELAYS_MS;
  let running = false;
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;

  const onPollingStarted = (): void => {
    running = true;
    if (failures > 0) {
      logger.info('Telegram polling resumed', { retries: failures });
      publish(daemon, 'info', 'Telegram is back', 'Polling resumed after ' + failures + ' retr' + (failures === 1 ? 'y' : 'ies') + '.');
    }
    failures = 0;
  };

  // When polling stops unexpectedly (a revoked token, a long network outage):
  // - Telegram the only way in: exit, as Month 1 did. A daemon nobody can reach
  //   would hold a pid file and do nothing, and `vigyl start` or a process
  //   supervisor is the right thing to decide on a restart.
  // - The app's WebSocket server is up: the owner can still reach the daemon,
  //   and killing a working interface because another one failed is the wrong
  //   trade. Log it, tell the app once (not on every failed retry), and retry
  //   with backoff until polling is back or the daemon stops.
  const onPollingStopped = (reason: string): void => {
    running = false;
    if (stopped) return;
    if (!options.appInterface()) {
      options.exit(reason);
      return;
    }
    const delay = delays[Math.min(failures, delays.length - 1)] ?? 300_000;
    if (failures === 0) {
      logger.error('Telegram polling stopped; the app still reaches this daemon, so it keeps running and retries', {
        reason,
        retryInSeconds: Math.round(delay / 1000),
      });
      publish(daemon, 'error', 'Telegram polling stopped', reason + ' Retrying with backoff; the app and the other interfaces still work.');
    } else {
      logger.warn('Telegram polling retry failed', { reason, retries: failures, retryInSeconds: Math.round(delay / 1000) });
    }
    failures++;
    if (timer !== undefined) clearTimeout(timer);
    // Not unref'd: nothing awaits it, and the WebSocket server holds the loop open anyway.
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      bot.restartPolling().catch((err: unknown) => onPollingStopped(err instanceof Error ? err.message : String(err)));
    }, delay);
  };

  const create = options.createBot ?? ((c, d, onStop, onStart) => new TelegramInterface(c, d, onStop, onStart));
  const bot = create(config, daemon, onPollingStopped, onPollingStarted);
  // Month 14: Telegram is a channel in the daemon's registry, which starts it
  // now (and stops it first on shutdown). Every request it receives goes
  // through the registry's dispatch.
  await daemon.channels.register(new TelegramChannel(bot, daemon.channels.decider));
  // start() resolved: polling is starting. A failure flips this back.
  running = true;

  return {
    enabled: true,
    running: () => running && !stopped,
    approverChatIds: () => bot.approverChatIds(),
    askOwner: (result, requestedBy) => {
      // A chat may approve only `write` requests; a destructive one is also pushed to the app, which approves it.
      if (!bot.mayApprove(result.approvalId)) daemon.offerToApp(result, requestedBy);
      return bot.requestApproval(result, requestedBy);
    },
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function offSetup(daemon: SetupDaemon): TelegramSetup {
  return {
    enabled: false,
    running: () => false,
    approverChatIds: () => [],
    askOwner: (result, requestedBy) => {
      // The app is the only delegate (run.ts: ownerApprovers), so it is asked.
      // It approves through daemon.approve over the WebSocket; the requester
      // is not told here, the same as when a chat could only deny today.
      // A promise that never settles holds nothing: no timer, no handle.
      daemon.offerToApp(result, requestedBy);
      return new Promise<CommandResult | 'denied'>(() => undefined);
    },
    stop: () => undefined,
  };
}

function publish(daemon: SetupDaemon, level: 'info' | 'error', title: string, text: string): void {
  try {
    daemon.alerts.publish({ source: 'health', level, title, text });
  } catch (err) {
    logger.warn('Could not publish a Telegram alert to the app', { reason: err instanceof Error ? err.message : String(err) });
  }
}
