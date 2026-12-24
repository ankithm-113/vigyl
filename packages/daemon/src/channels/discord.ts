/**
 * Discord channel (Month 14, feature 32).
 *
 * The daemon connects OUT to Discord's Gateway (a WebSocket, through the `ws`
 * package already in the repo) and receives slash commands and button presses
 * as INTERACTION_CREATE events, so no public HTTP endpoint is needed. Replies
 * go to Discord's REST API with the bot token.
 *
 *   /vigyl run <request>   runs through daemon.handleCommand as discord:<user id>
 *   /vigyl status          the daemon's state
 *   Approve / Deny buttons custom ids vigyl:approve:<approval id> and
 *                          vigyl:deny:<approval id>, decided by ApprovalDecider
 *
 * Who may use it: only allowed_user_ids, and only in allowed_channel_ids when
 * that list is set. Anyone else gets an ephemeral refusal (an interaction must
 * be answered, and an ephemeral one is seen only by the person who asked).
 * Approvals are owned by discord:<user id>; the channel checks the presser is
 * the requester for a clear answer, and the daemon's ApprovalStore checks the
 * same owner again with expiry and single use. Discord has no biometric check,
 * so a destructive request can only be denied here (policy.ts), unless
 * channels.chat_destructive_approval is on.
 *
 * Gateway: Hello -> heartbeat at the given interval (with the first beat
 * jittered), Identify with intents 0 (interactions need none), Resume with the
 * session id and last sequence after a drop, reconnect with exponential
 * backoff, re-identify after an invalid session, and give up on the fatal
 * close codes (bad token, bad intents). A missed heartbeat ACK closes the
 * zombie connection and resumes.
 *
 * The bot token comes from DISCORD_BOT_TOKEN in .env only and is never logged.
 */
import { WebSocket } from 'ws';
import { logger } from '../logger';
import { RateLimiter, redactText } from '../slack';
import type { ApprovalDecider } from './policy';
import { renderApprovalMarkdown, renderResultMarkdown } from './render';
import type { ApprovalRequest, Channel, ChannelCapabilities, IncomingCommand, Result, Target } from './types';

export const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const DISCORD_API_BASE = 'https://discord.com/api/v10';
/** Discord's limit on a message's content. */
export const DISCORD_MESSAGE_MAX = 2_000;
export const DISCORD_APPROVE_PREFIX = 'vigyl:approve:';
export const DISCORD_DENY_PREFIX = 'vigyl:deny:';
/** Interactions need no intents. */
export const DISCORD_INTENTS = 0;

/** Close codes after which reconnecting cannot help. */
export const DISCORD_FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes after which the session cannot be resumed. */
const NO_RESUME_CLOSE_CODES: ReadonlySet<number> = new Set([4007, 4009]);

const SNOWFLAKE = new RegExp('^[0-9]{15,21}$');
const APPROVAL_ID = new RegExp('^[0-9a-fA-F-]{8,64}$');
const EPHEMERAL = 64;
const MAX_REQUEST_CHARS = 2_000;
const DEDUPE_CAPACITY = 500;
const DEFAULT_RATE_LIMIT = { max: 10, windowMs: 60_000 };

// Gateway opcodes.
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

// Interaction types and responses.
const INTERACTION_COMMAND = 2;
const INTERACTION_COMPONENT = 3;
const RESPONSE_MESSAGE = 4;
const RESPONSE_DEFERRED = 5;
const RESPONSE_UPDATE = 7;

export function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && SNOWFLAKE.test(value);
}

/** The approval owner key for a Discord user. */
export function discordOwnerKey(userId: string): string {
  return 'discord:' + userId;
}

export interface DiscordChannelOptions {
  botToken: string;
  applicationId: string;
  /** When set, slash commands are registered in this server only (instant); otherwise globally. */
  guildId: string;
  allowedUserIds: readonly string[];
  /** Empty means any channel the bot can see, DMs included. */
  allowedChannelIds: readonly string[];
}

/** The `discord` config block, already validated. */
export interface DiscordConfigLike {
  bot_token: string;
  application_id: string;
  guild_id: string;
  allowed_user_ids: readonly string[];
  allowed_channel_ids: readonly string[];
}

export function discordOptionsFromConfig(discord: DiscordConfigLike): DiscordChannelOptions {
  return {
    botToken: discord.bot_token,
    applicationId: discord.application_id,
    guildId: discord.guild_id,
    allowedUserIds: [...discord.allowed_user_ids],
    allowedChannelIds: [...discord.allowed_channel_ids],
  };
}

/** The slice of fetch used here; tests pass a fake. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface DiscordDeps {
  gatewayUrl?: string;
  apiBase?: string;
  fetch?: FetchLike;
  /** Reconnect delays: initial, doubled per attempt, capped. */
  backoff?: { initialMs: number; maxMs: number };
  /** How long start() waits for READY. */
  readyTimeoutMs?: number;
  /** 0..1, for the first heartbeat's jitter. */
  random?: () => number;
  now?: () => number;
  /** Register the /vigyl command on start. Default true. */
  registerCommands?: boolean;
  rateLimit?: { max: number; windowMs: number };
}

/** The reply handle a Discord Target carries. */
interface DiscordContext {
  interactionToken: string;
}

interface TrackedApproval {
  owner: string;
  request: ApprovalRequest;
  conversationId: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The /vigyl command definition registered with Discord. */
export const VIGYL_SLASH_COMMAND = {
  name: 'vigyl',
  description: 'Run a request on your server through Vigyl',
  type: 1,
  options: [
    {
      type: 1,
      name: 'run',
      description: 'Run a request',
      options: [{ type: 3, name: 'request', description: 'What to do', required: true, max_length: 1000 }],
    },
    { type: 1, name: 'status', description: 'Show the daemon status' },
  ],
};

export class DiscordChannel implements Channel {
  readonly id = 'discord';
  readonly capabilities: ChannelCapabilities = { buttons: true, threads: false, biometric: false };

  private readonly gatewayUrl: string;
  private readonly apiBase: string;
  private readonly fetchImpl: FetchLike;
  private readonly backoff: { initialMs: number; maxMs: number };
  private readonly readyTimeoutMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly registerCommands: boolean;
  private readonly limiter: RateLimiter;
  private readonly listeners: Array<(cmd: IncomingCommand) => void> = [];
  private readonly approvals = new Map<string, TrackedApproval>();
  private readonly seen: string[] = [];
  private readonly seenSet = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();

  private ws: WebSocket | undefined;
  private sessionId: string | undefined;
  private resumeUrl: string | undefined;
  private seq: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private awaitingAck = false;
  private attempts = 0;
  private stopping = false;
  private fatal: string | undefined;
  private readyWaiter: { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout } | undefined;
  /** Counters for tests and `vigyl doctor`-style checks. */
  readonly stats = { identifies: 0, resumes: 0, heartbeats: 0, reconnects: 0 };

  constructor(
    private readonly options: DiscordChannelOptions,
    private readonly decider: ApprovalDecider,
    deps: DiscordDeps = {},
  ) {
    this.gatewayUrl = deps.gatewayUrl ?? DISCORD_GATEWAY_URL;
    this.apiBase = deps.apiBase ?? DISCORD_API_BASE;
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
    this.backoff = deps.backoff ?? { initialMs: 1_000, maxMs: 60_000 };
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 30_000;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.registerCommands = deps.registerCommands ?? true;
    const rate = deps.rateLimit ?? DEFAULT_RATE_LIMIT;
    this.limiter = new RateLimiter(rate.max, rate.windowMs);
  }

  isAllowedUser(userId: string): boolean {
    return this.options.allowedUserIds.includes(userId);
  }

  isAllowedChannel(channelId: string): boolean {
    const allowed = this.options.allowedChannelIds;
    return allowed.length === 0 || allowed.includes(channelId);
  }

  get connected(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN && this.sessionId !== undefined;
  }

  onCommand(cb: (cmd: IncomingCommand) => void): void {
    this.listeners.push(cb);
  }

  /** Resolves when every interaction received so far has been handled. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.fatal = undefined;
    if (this.options.allowedUserIds.length === 0) {
      logger.warn('Discord: no allowed_user_ids configured; every interaction will be refused');
    }
    if (this.registerCommands) await this.putCommands();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = undefined;
        reject(new Error('Discord Gateway did not become ready in time'));
      }, this.readyTimeoutMs);
      this.readyWaiter = { resolve, reject, timer };
      this.connect(this.gatewayUrl);
    });
    logger.info('Discord channel started', {
      allowedUsers: this.options.allowedUserIds.length,
      channelsPinned: this.options.allowedChannelIds.length,
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearHeartbeat();
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.readyWaiter !== undefined) {
      clearTimeout(this.readyWaiter.timer);
      this.readyWaiter.reject(new Error('Discord channel stopped'));
      this.readyWaiter = undefined;
    }
    const ws = this.ws;
    this.ws = undefined;
    if (ws !== undefined) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }
    this.sessionId = undefined;
    this.seq = null;
  }

  async sendResult(target: Target, result: Result): Promise<void> {
    const content = renderResultMarkdown(result, DISCORD_MESSAGE_MAX - 100);
    await this.deliver(target, { content, components: [] });
  }

  async requestApproval(target: Target, req: ApprovalRequest): Promise<boolean> {
    const buttons: JsonRecord[] = [];
    if (req.chatMayApprove) {
      buttons.push({ type: 2, style: 3, label: 'Approve', custom_id: DISCORD_APPROVE_PREFIX + req.approvalId });
    }
    buttons.push({ type: 2, style: 4, label: 'Deny', custom_id: DISCORD_DENY_PREFIX + req.approvalId });
    this.pruneApprovals();
    this.approvals.set(req.approvalId, {
      owner: discordOwnerKey(target.userId),
      request: req,
      conversationId: target.conversationId,
    });
    const content = renderApprovalMarkdown(req, this.now()).slice(0, DISCORD_MESSAGE_MAX - 50);
    const ok = await this.deliver(target, { content, components: [{ type: 1, components: buttons }] });
    if (!ok) this.approvals.delete(req.approvalId);
    return ok;
  }

  // -------------------------------------------------------------------------
  // Gateway

  private connect(url: string): void {
    if (this.stopping) return;
    const ws = new WebSocket(url, { maxPayload: 4 * 1024 * 1024, handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('message', (data) => {
      let payload: unknown;
      try {
        payload = JSON.parse(String(data));
      } catch {
        logger.warn('Discord Gateway sent a payload that is not JSON');
        return;
      }
      if (isRecord(payload)) this.onPayload(ws, payload);
    });
    ws.on('close', (code) => {
      if (this.ws === ws) this.onClose(code);
    });
    ws.on('error', (err) => {
      logger.warn('Discord Gateway connection error', { reason: this.scrub(err.message) });
    });
  }

  private send(ws: WebSocket, payload: JsonRecord): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(payload));
  }

  private onPayload(ws: WebSocket, payload: JsonRecord): void {
    if (typeof payload.s === 'number') this.seq = payload.s;
    switch (payload.op) {
      case OP_HELLO: {
        const d = isRecord(payload.d) ? payload.d : {};
        const interval = typeof d.heartbeat_interval === 'number' && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
        this.startHeartbeat(ws, interval);
        if (this.sessionId !== undefined && this.seq !== null) {
          this.stats.resumes += 1;
          this.send(ws, { op: OP_RESUME, d: { token: this.options.botToken, session_id: this.sessionId, seq: this.seq } });
        } else {
          this.stats.identifies += 1;
          this.send(ws, {
            op: OP_IDENTIFY,
            d: {
              token: this.options.botToken,
              intents: DISCORD_INTENTS,
              properties: { os: process.platform, browser: 'vigyl', device: 'vigyl' },
            },
          });
        }
        return;
      }
      case OP_HEARTBEAT_ACK:
        this.awaitingAck = false;
        return;
      case OP_HEARTBEAT:
        this.beat(ws);
        return;
      case OP_RECONNECT:
        logger.info('Discord asked for a reconnect; resuming');
        ws.close(4000, 'reconnect');
        return;
      case OP_INVALID_SESSION:
        if (payload.d !== true) {
          this.sessionId = undefined;
          this.seq = null;
        }
        logger.info('Discord session invalidated', { resumable: payload.d === true });
        ws.close(4000, 'invalid session');
        return;
      case OP_DISPATCH:
        this.onDispatch(String(payload.t ?? ''), payload.d);
        return;
      default:
        return;
    }
  }

  private onDispatch(type: string, d: unknown): void {
    if (type === 'READY' && isRecord(d)) {
      this.sessionId = str(d.session_id);
      this.resumeUrl = str(d.resume_gateway_url);
      this.attempts = 0;
      const waiter = this.readyWaiter;
      this.readyWaiter = undefined;
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      logger.info('Discord Gateway ready');
      return;
    }
    if (type === 'RESUMED') {
      this.attempts = 0;
      logger.info('Discord Gateway session resumed');
      return;
    }
    if (type === 'INTERACTION_CREATE' && isRecord(d)) {
      const work = this.onInteraction(d).catch((err: unknown) => {
        logger.error('Discord interaction handling failed', { reason: this.scrub(String(err)) });
      });
      this.inFlight.add(work);
      void work.finally(() => this.inFlight.delete(work));
    }
  }

  private startHeartbeat(ws: WebSocket, interval: number): void {
    this.clearHeartbeat();
    this.awaitingAck = false;
    const tick = (): void => {
      if (this.awaitingAck) {
        logger.warn('Discord heartbeat not acknowledged; reconnecting');
        ws.terminate();
        return;
      }
      this.beat(ws);
      this.heartbeatTimer = setTimeout(tick, interval);
    };
    this.heartbeatTimer = setTimeout(tick, Math.floor(interval * this.random()));
  }

  private beat(ws: WebSocket): void {
    this.awaitingAck = true;
    this.stats.heartbeats += 1;
    this.send(ws, { op: OP_HEARTBEAT, d: this.seq });
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private onClose(code: number): void {
    this.clearHeartbeat();
    this.ws = undefined;
    if (this.stopping) return;
    if (DISCORD_FATAL_CLOSE_CODES.has(code)) {
      this.fatal = 'Discord closed the connection with code ' + code + ' (check the bot token and intents)';
      logger.error(this.fatal);
      const waiter = this.readyWaiter;
      this.readyWaiter = undefined;
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(this.fatal));
      }
      return;
    }
    if (NO_RESUME_CLOSE_CODES.has(code)) {
      this.sessionId = undefined;
      this.seq = null;
    }
    const delay = Math.min(this.backoff.maxMs, this.backoff.initialMs * 2 ** this.attempts);
    this.attempts += 1;
    this.stats.reconnects += 1;
    logger.warn('Discord Gateway closed; reconnecting', { code, delayMs: delay });
    const url = this.sessionId !== undefined && this.resumeUrl !== undefined ? this.resumeUrl : this.gatewayUrl;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect(url);
    }, delay);
  }

  // -------------------------------------------------------------------------
  // Interactions

  private isDuplicate(id: string): boolean {
    if (this.seenSet.has(id)) return true;
    this.seenSet.add(id);
    this.seen.push(id);
    while (this.seen.length > DEDUPE_CAPACITY) {
      const old = this.seen.shift();
      if (old !== undefined) this.seenSet.delete(old);
    }
    return false;
  }

  private async onInteraction(d: JsonRecord): Promise<void> {
    const interactionId = str(d.id);
    const token = str(d.token);
    if (interactionId === undefined || token === undefined) return;
    if (str(d.application_id) !== this.options.applicationId) return;
    if (this.isDuplicate(interactionId)) return;

    const member = isRecord(d.member) ? d.member : {};
    const user = isRecord(member.user) ? member.user : isRecord(d.user) ? d.user : {};
    const userId = str(user.id);
    const channelRecord = isRecord(d.channel) ? d.channel : {};
    const channelId = str(d.channel_id) ?? str(channelRecord.id);
    if (userId === undefined || channelId === undefined) return;

    const reply = (content: string): Promise<boolean> =>
      this.respond(interactionId, token, { type: RESPONSE_MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });

    if (!isSnowflake(userId) || !this.isAllowedUser(userId)) {
      logger.warn('Discord interaction from a user who is not allowed', { userId, channelId });
      await reply('You are not allowed to use Vigyl here.');
      return;
    }
    if (!this.isAllowedChannel(channelId)) {
      logger.warn('Discord interaction in a channel that is not allowed', { userId, channelId });
      await reply('Vigyl does not take commands in this channel.');
      return;
    }

    const data = isRecord(d.data) ? d.data : {};
    const target: Target = { conversationId: channelId, userId, context: { interactionToken: token } satisfies DiscordContext };

    if (d.type === INTERACTION_COMPONENT) {
      await this.onButton(interactionId, token, str(data.custom_id) ?? '', userId, target);
      return;
    }
    if (d.type !== INTERACTION_COMMAND || data.name !== VIGYL_SLASH_COMMAND.name) return;

    const options = Array.isArray(data.options) ? data.options : [];
    const sub = isRecord(options[0]) ? options[0] : {};
    const owner = discordOwnerKey(userId);
    if (!this.limiter.allow(owner, this.now())) {
      await reply('Too many commands in the last minute. Wait a little and try again.');
      return;
    }

    if (sub.name === 'status') {
      if (!(await this.respond(interactionId, token, { type: RESPONSE_DEFERRED, data: { flags: EPHEMERAL } }))) return;
      this.emit({ channel: this.id, owner, kind: 'status', text: '', target });
      return;
    }
    if (sub.name !== 'run') return;
    const args = Array.isArray(sub.options) ? sub.options : [];
    const request = args.map((arg) => (isRecord(arg) && arg.name === 'request' ? arg.value : undefined)).find((v) => typeof v === 'string');
    const text = typeof request === 'string' ? request.trim() : '';
    if (text === '' || text.length > MAX_REQUEST_CHARS) {
      await reply('Tell me what to do, in up to ' + MAX_REQUEST_CHARS + ' characters: /vigyl run check disk usage');
      return;
    }
    if (!(await this.respond(interactionId, token, { type: RESPONSE_DEFERRED }))) return;
    this.emit({ channel: this.id, owner, kind: 'run', text, target });
  }

  private emit(cmd: IncomingCommand): void {
    for (const listener of this.listeners) {
      try {
        listener(cmd);
      } catch (err) {
        logger.warn('Discord command listener failed', { reason: this.scrub(String(err)) });
      }
    }
  }

  private async onButton(interactionId: string, token: string, customId: string, userId: string, target: Target): Promise<void> {
    const approve = customId.startsWith(DISCORD_APPROVE_PREFIX);
    const deny = customId.startsWith(DISCORD_DENY_PREFIX);
    if (!approve && !deny) return;
    const approvalId = customId.slice(approve ? DISCORD_APPROVE_PREFIX.length : DISCORD_DENY_PREFIX.length);
    if (!APPROVAL_ID.test(approvalId)) return;
    const owner = discordOwnerKey(userId);
    const ephemeral = (content: string): Promise<boolean> =>
      this.respond(interactionId, token, { type: RESPONSE_MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });

    const tracked = this.approvals.get(approvalId);
    if (tracked !== undefined && tracked.owner !== owner) {
      logger.warn('Discord approval pressed by someone other than the requester', { userId, approvalId });
      await ephemeral('Only the person who asked can approve or deny this.');
      return;
    }

    if (deny) {
      const decision = await this.decider.decide({ approvalId, owner, approve: false, capabilities: this.capabilities, channel: this.id });
      this.approvals.delete(approvalId);
      const denied = decision.kind === 'denied' && decision.denied;
      await this.respond(interactionId, token, {
        type: RESPONSE_UPDATE,
        data: {
          content: denied ? 'Denied. Nothing was run.' : 'That approval is no longer pending: it expired or was already handled.',
          components: [],
          allowed_mentions: { parse: [] },
        },
      });
      return;
    }

    // Refusals answer at once; an allowed approve is acknowledged before it runs (3 s limit).
    const { allowed } = this.decider.assess(approvalId, this.capabilities);
    if (!allowed) {
      const decision = await this.decider.decide({ approvalId, owner, approve: true, capabilities: this.capabilities, channel: this.id });
      await ephemeral(decision.kind === 'refused' ? decision.message : 'That approval could not be taken here.');
      return;
    }
    await this.respond(interactionId, token, {
      type: RESPONSE_UPDATE,
      data: { content: 'Approved. Running now.', components: [], allowed_mentions: { parse: [] } },
    });
    const decision = await this.decider.decide({ approvalId, owner, approve: true, capabilities: this.capabilities, channel: this.id });
    if (decision.kind === 'refused') {
      await this.followUp(token, { content: decision.message, flags: EPHEMERAL });
      return;
    }
    if (decision.kind !== 'ran') return;
    if (decision.result.status === 'busy' && tracked !== undefined) {
      // The daemon refused before claiming: the approval still stands. Offer the buttons again.
      await this.followUp(token, { content: renderResultMarkdown(decision.result, 500) + ' Press Approve again when it finishes.' });
      await this.requestApproval({ ...target, conversationId: tracked.conversationId }, tracked.request);
      return;
    }
    this.approvals.delete(approvalId);
    await this.followUp(token, { content: renderResultMarkdown(decision.result, DISCORD_MESSAGE_MAX - 100) });
  }

  private pruneApprovals(): void {
    const cutoff = this.now() - 60_000;
    for (const [id, tracked] of this.approvals) if (tracked.request.expiresAt < cutoff) this.approvals.delete(id);
  }

  // -------------------------------------------------------------------------
  // REST

  private scrub(text: string): string {
    const token = this.options.botToken;
    const plain = token === '' ? text : text.split(token).join('[REDACTED]');
    return redactText(plain).slice(0, 300);
  }

  private async rest(method: string, path: string, body?: unknown, auth = true): Promise<boolean> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://vigyl.dev, 1)' };
    if (auth) headers['Authorization'] = 'Bot ' + this.options.botToken;
    try {
      const response = await this.fetchImpl(this.apiBase + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        logger.warn('Discord API call failed', { method, status: response.status, detail: this.scrub(detail) });
      }
      return response.ok;
    } catch (err) {
      logger.warn('Discord API call failed', { method, reason: this.scrub(err instanceof Error ? err.message : String(err)) });
      return false;
    }
  }

  private async putCommands(): Promise<void> {
    const where =
      this.options.guildId === ''
        ? '/applications/' + this.options.applicationId + '/commands'
        : '/applications/' + this.options.applicationId + '/guilds/' + this.options.guildId + '/commands';
    const ok = await this.rest('PUT', where, [VIGYL_SLASH_COMMAND]);
    if (!ok) throw new Error('could not register the /vigyl command (check DISCORD_BOT_TOKEN and application_id)');
  }

  private respond(interactionId: string, token: string, body: JsonRecord): Promise<boolean> {
    return this.rest('POST', '/interactions/' + interactionId + '/' + token + '/callback', body, false);
  }

  private followUp(token: string, body: JsonRecord): Promise<boolean> {
    return this.rest('POST', '/webhooks/' + this.options.applicationId + '/' + token, { allowed_mentions: { parse: [] }, ...body }, false);
  }

  /** Edit the deferred reply; if the token has expired (15 min), post in the channel instead. */
  private async deliver(target: Target, body: JsonRecord): Promise<boolean> {
    const message = { allowed_mentions: { parse: [] }, ...body };
    const context = isRecord(target.context) ? target.context : {};
    const token = str(context.interactionToken);
    if (token !== undefined) {
      const edited = await this.rest('PATCH', '/webhooks/' + this.options.applicationId + '/' + token + '/messages/@original', message, false);
      if (edited) return true;
    }
    if (!isSnowflake(target.conversationId)) return false;
    return this.rest('POST', '/channels/' + target.conversationId + '/messages', message);
  }
}
