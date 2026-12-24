/**
 * Microsoft Teams channel (Month 14, feature 31).
 *
 * The Bot Framework delivers activities by POSTing to a messaging endpoint,
 * so this is a route on the existing webhook listener, POST /teams/messages,
 * off unless teams.enabled (and webhooks.enabled, which runs the listener).
 * Microsoft needs a public HTTPS URL for it: the relay or a tunnel
 * (cloudflared, ngrok) in front of the loopback listener.
 *
 *   - Every request must carry a valid Bot Framework JWT (teams-auth.ts);
 *     anything unverified gets 401 and is never parsed further.
 *   - Only allowed_aad_object_ids may command; with tenant_id set, only that
 *     tenant. The approval owner is teams:<aad object id>.
 *   - Messages (optionally "@Vigyl run <request>" or "@Vigyl status") go
 *     through daemon.handleCommand via the registry.
 *   - Approvals are an Adaptive Card with Action.Execute Approve / Deny
 *     carrying the approval id (an Action.Submit / messageBack value with the
 *     same fields is accepted too). The decision goes to ApprovalDecider:
 *     Teams has no biometric check, so destructive requests are deny-only
 *     here unless channels.chat_destructive_approval is on.
 *   - Untrusted text goes into Adaptive Card TextRuns, which do not render
 *     markdown, so output cannot draw links or formatting.
 *   - Replies use a client-credentials token from MICROSOFT_APP_ID and
 *     MICROSOFT_APP_PASSWORD, sent only to the serviceUrl the signed token
 *     named, over https.
 */
import { logger } from '../logger';
import { RateLimiter, redactText, sanitizeOutput } from '../slack';
import type { FetchLike } from './discord';
import type { ApprovalDecider } from './policy';
import { plainInline, renderResultMarkdown } from './render';
import { BotFrameworkKeys, BotTokenClient, verifyBotFrameworkJwt, type SigningKeySource } from './teams-auth';
import type { ApprovalRequest, Channel, ChannelCapabilities, IncomingCommand, Result, Target } from './types';

export const TEAMS_MESSAGES_PATH = '/teams/messages';
export const TEAMS_APPROVE_VERB = 'vigyl_approve';
export const TEAMS_DENY_VERB = 'vigyl_deny';
const ADAPTIVE_CARD = 'application/vnd.microsoft.card.adaptive';
const AAD_OBJECT_ID = new RegExp('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');
const APPROVAL_ID = new RegExp('^[0-9a-fA-F-]{8,64}$');
const MENTION = new RegExp('<at>[^<]*</at>', 'g');
const MAX_REQUEST_CHARS = 2_000;
const CARD_TEXT_MAX = 6_000;
const DEFAULT_RATE_LIMIT = { max: 10, windowMs: 60_000 };

export function isAadObjectId(value: unknown): value is string {
  return typeof value === 'string' && AAD_OBJECT_ID.test(value);
}

export function teamsOwnerKey(aadObjectId: string): string {
  return 'teams:' + aadObjectId.toLowerCase();
}

export interface TeamsChannelOptions {
  appId: string;
  appPassword: string;
  /** '' accepts any tenant (and uses the multi-tenant token endpoint). */
  tenantId: string;
  allowedAadObjectIds: readonly string[];
}

export interface TeamsConfigLike {
  app_id: string;
  app_password: string;
  tenant_id: string;
  allowed_aad_object_ids: readonly string[];
}

export function teamsOptionsFromConfig(teams: TeamsConfigLike): TeamsChannelOptions {
  return {
    appId: teams.app_id,
    appPassword: teams.app_password,
    tenantId: teams.tenant_id,
    allowedAadObjectIds: [...teams.allowed_aad_object_ids],
  };
}

export interface TeamsDeps {
  fetch?: FetchLike;
  keys?: SigningKeySource;
  tokens?: { getToken(): Promise<string> };
  now?: () => number;
  rateLimit?: { max: number; windowMs: number };
}

/** What the webhook listener hands a route, and what it sends back. */
export interface TeamsHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface TeamsHttpResponse {
  status: number;
  body?: unknown;
}

interface TeamsContext {
  serviceUrl: string;
  activityId: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function textRun(text: string, monospace = false): JsonRecord {
  return { type: 'TextRun', text, ...(monospace ? { fontType: 'Monospace' } : {}) };
}

function richText(text: string, monospace = false): JsonRecord {
  return { type: 'RichTextBlock', inlines: [textRun(text, monospace)] };
}

function card(body: JsonRecord[], actions: JsonRecord[] = []): JsonRecord {
  return {
    type: 'message',
    attachments: [
      {
        contentType: ADAPTIVE_CARD,
        content: {
          type: 'AdaptiveCard',
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          version: '1.4',
          body,
          ...(actions.length === 0 ? {} : { actions }),
        },
      },
    ],
  };
}

/** The approval card: Action.Execute buttons carrying the approval id. */
export function renderTeamsApprovalCard(req: ApprovalRequest, now: number = Date.now()): JsonRecord {
  const secondsLeft = Math.max(0, Math.round((req.expiresAt - now) / 1000));
  const body: JsonRecord[] = [
    richText('This needs approval (' + req.risk + '): ' + plainInline(req.description, 200)),
    richText(sanitizeOutput(req.command).slice(0, 1_500), true),
    richText(req.reasons.slice(0, 8).map((reason) => '- ' + plainInline(reason, 200)).join(String.fromCharCode(10))),
    richText('Expires in ' + secondsLeft + ' s. Only the person who asked can decide.'),
  ];
  if (!req.chatMayApprove) body.push(richText('Teams can only deny this request: approve it in the Vigyl app.'));
  const actions: JsonRecord[] = [];
  if (req.chatMayApprove) {
    actions.push({ type: 'Action.Execute', title: 'Approve', verb: TEAMS_APPROVE_VERB, data: { approvalId: req.approvalId } });
  }
  actions.push({ type: 'Action.Execute', title: 'Deny', verb: TEAMS_DENY_VERB, data: { approvalId: req.approvalId } });
  return card(body, actions);
}

export function renderTeamsResultCard(result: Result): JsonRecord {
  return card([richText(renderResultMarkdown(result, CARD_TEXT_MAX), true)]);
}

/** The approval action in an invoke (Action.Execute) or a message value (Action.Submit / messageBack). */
export function approvalAction(activity: JsonRecord): { approve: boolean; approvalId: string } | undefined {
  const value = isRecord(activity.value) ? activity.value : undefined;
  if (value === undefined) return undefined;
  let verb: unknown;
  let data: unknown;
  if (activity.type === 'invoke') {
    if (activity.name !== 'adaptiveCard/action') return undefined;
    const action = isRecord(value.action) ? value.action : {};
    verb = action.verb;
    data = action.data;
  } else {
    verb = value.verb;
    data = value;
  }
  const approvalId = isRecord(data) ? data.approvalId : undefined;
  if (verb !== TEAMS_APPROVE_VERB && verb !== TEAMS_DENY_VERB) return undefined;
  if (typeof approvalId !== 'string' || !APPROVAL_ID.test(approvalId)) return undefined;
  return { approve: verb === TEAMS_APPROVE_VERB, approvalId };
}

/** The command in a message's text: the bot mention removed, "run " optional. */
export function parseTeamsText(text: string): { kind: 'run' | 'status'; text: string } | undefined {
  const flat = text.replace(MENTION, ' ').split(String.fromCharCode(160)).join(' ').trim();
  if (flat === '') return undefined;
  const lower = flat.toLowerCase();
  if (lower === 'status' || lower === '/status') return { kind: 'status', text: '' };
  for (const prefix of ['run ', '/run ']) {
    if (lower.startsWith(prefix)) return { kind: 'run', text: flat.slice(prefix.length).trim() };
  }
  return { kind: 'run', text: flat };
}

function invokeMessage(text: string): TeamsHttpResponse {
  return { status: 200, body: { statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: text } };
}

export class TeamsChannel implements Channel {
  readonly id = 'teams';
  readonly capabilities: ChannelCapabilities = { buttons: true, threads: true, biometric: false };
  private readonly keys: SigningKeySource;
  private readonly tokens: { getToken(): Promise<string> };
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly limiter: RateLimiter;
  private readonly listeners: Array<(cmd: IncomingCommand) => void> = [];
  private readonly approvals = new Map<string, { owner: string; request: ApprovalRequest }>();
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;

  constructor(
    private readonly options: TeamsChannelOptions,
    private readonly decider: ApprovalDecider,
    deps: TeamsDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
    this.now = deps.now ?? Date.now;
    this.keys = deps.keys ?? new BotFrameworkKeys({ fetch: this.fetchImpl, now: this.now });
    this.tokens =
      deps.tokens ??
      new BotTokenClient({
        appId: options.appId,
        appPassword: options.appPassword,
        tenantId: options.tenantId,
        fetch: this.fetchImpl,
        now: this.now,
      });
    const rate = deps.rateLimit ?? DEFAULT_RATE_LIMIT;
    this.limiter = new RateLimiter(rate.max, rate.windowMs);
  }

  isAllowedUser(aadObjectId: string): boolean {
    const wanted = aadObjectId.toLowerCase();
    return this.options.allowedAadObjectIds.some((id) => id.toLowerCase() === wanted);
  }

  onCommand(cb: (cmd: IncomingCommand) => void): void {
    this.listeners.push(cb);
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  async start(): Promise<void> {
    if (this.options.appId === '' || this.options.appPassword === '') {
      throw new Error('MICROSOFT_APP_ID and MICROSOFT_APP_PASSWORD must be set in .env');
    }
    if (this.options.allowedAadObjectIds.length === 0) {
      logger.warn('Teams: no allowed_aad_object_ids configured; every message will be refused');
    }
    this.running = true;
    logger.info('Teams channel started', { path: TEAMS_MESSAGES_PATH, allowedUsers: this.options.allowedAadObjectIds.length });
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  async sendResult(target: Target, result: Result): Promise<void> {
    await this.post(target, renderTeamsResultCard(result));
  }

  async requestApproval(target: Target, req: ApprovalRequest): Promise<boolean> {
    this.prune();
    this.approvals.set(req.approvalId, { owner: teamsOwnerKey(target.userId), request: req });
    const ok = await this.post(target, renderTeamsApprovalCard(req, this.now()));
    if (!ok) this.approvals.delete(req.approvalId);
    return ok;
  }

  /** The POST /teams/messages handler the webhook listener calls. */
  readonly handleHttp = async (request: TeamsHttpRequest): Promise<TeamsHttpResponse> => {
    if (!this.running) return { status: 503, body: { error: 'unavailable' } };
    let activity: JsonRecord | undefined;
    try {
      const parsed: unknown = JSON.parse(request.body.toString('utf8'));
      activity = isRecord(parsed) ? parsed : undefined;
    } catch {
      activity = undefined;
    }
    const header = request.headers['authorization'];
    const verdict = await verifyBotFrameworkJwt(typeof header === 'string' ? header : undefined, {
      appId: this.options.appId,
      keys: this.keys,
      serviceUrl: activity === undefined ? undefined : str(activity.serviceUrl),
      channelId: activity === undefined ? undefined : str(activity.channelId),
      now: this.now,
    });
    if (!verdict.ok) {
      logger.warn('Teams request refused', { failure: verdict.failure });
      return { status: 401, body: { error: 'unauthorized' } };
    }
    if (activity === undefined) return { status: 400, body: { error: 'bad_request' } };
    return this.onActivity(activity);
  };

  private async onActivity(activity: JsonRecord): Promise<TeamsHttpResponse> {
    const serviceUrl = str(activity.serviceUrl);
    const activityId = str(activity.id);
    const conversation = isRecord(activity.conversation) ? activity.conversation : {};
    const conversationId = str(conversation.id);
    const from = isRecord(activity.from) ? activity.from : {};
    const aadObjectId = str(from.aadObjectId);
    if (serviceUrl === undefined || !serviceUrl.startsWith('https://') || conversationId === undefined || activityId === undefined) {
      return { status: 200 };
    }
    const isAction = approvalAction(activity);
    if (activity.type !== 'message' && isAction === undefined) return { status: 200 };

    const channelData = isRecord(activity.channelData) ? activity.channelData : {};
    const tenantRecord = isRecord(channelData.tenant) ? channelData.tenant : {};
    const tenant = str(conversation.tenantId) ?? str(tenantRecord.id);
    const target: Target = {
      conversationId,
      userId: aadObjectId ?? '',
      context: { serviceUrl, activityId } satisfies TeamsContext,
    };
    const refuse = async (text: string): Promise<TeamsHttpResponse> => {
      if (activity.type === 'invoke') return invokeMessage(text);
      await this.post(target, card([richText(text)]));
      return { status: 200 };
    };

    if (this.options.tenantId !== '' && (tenant === undefined || tenant.toLowerCase() !== this.options.tenantId.toLowerCase())) {
      logger.warn('Teams activity from another tenant ignored');
      return activity.type === 'invoke' ? invokeMessage('Not allowed.') : { status: 200 };
    }
    if (aadObjectId === undefined || !isAadObjectId(aadObjectId) || !this.isAllowedUser(aadObjectId)) {
      logger.warn('Teams activity from a user who is not allowed', { aadObjectId: aadObjectId ?? 'none' });
      return refuse('You are not allowed to use Vigyl here.');
    }
    const owner = teamsOwnerKey(aadObjectId);

    if (isAction !== undefined) return this.onAction(isAction, owner, target, activity.type === 'invoke');

    const parsed = parseTeamsText(typeof activity.text === 'string' ? activity.text : '');
    if (parsed === undefined) return { status: 200 };
    if (!this.limiter.allow(owner, this.now())) return refuse('Too many commands in the last minute. Wait a little and try again.');
    if (parsed.kind === 'run' && (parsed.text === '' || parsed.text.length > MAX_REQUEST_CHARS)) {
      return refuse('Tell me what to do, in up to ' + MAX_REQUEST_CHARS + ' characters: run check disk usage');
    }
    this.emit({ channel: this.id, owner, kind: parsed.kind, text: parsed.text, target });
    return { status: 200 };
  }

  private emit(cmd: IncomingCommand): void {
    for (const listener of this.listeners) {
      try {
        listener(cmd);
      } catch (err) {
        logger.warn('Teams command listener failed', { reason: redactText(String(err)).slice(0, 300) });
      }
    }
  }

  private async onAction(
    action: { approve: boolean; approvalId: string },
    owner: string,
    target: Target,
    isInvoke: boolean,
  ): Promise<TeamsHttpResponse> {
    const answer = async (text: string): Promise<TeamsHttpResponse> => {
      if (isInvoke) return invokeMessage(text);
      await this.post(target, card([richText(text)]));
      return { status: 200 };
    };
    const tracked = this.approvals.get(action.approvalId);
    if (tracked !== undefined && tracked.owner !== owner) {
      logger.warn('Teams approval pressed by someone other than the requester', { approvalId: action.approvalId });
      return answer('Only the person who asked can approve or deny this.');
    }
    if (!action.approve) {
      const decision = await this.decider.decide({ ...action, owner, capabilities: this.capabilities, channel: this.id });
      this.approvals.delete(action.approvalId);
      const denied = decision.kind === 'denied' && decision.denied;
      return answer(denied ? 'Denied. Nothing was run.' : 'That approval is no longer pending: it expired or was already handled.');
    }
    if (!this.decider.assess(action.approvalId, this.capabilities).allowed) {
      const decision = await this.decider.decide({ ...action, owner, capabilities: this.capabilities, channel: this.id });
      return answer(decision.kind === 'refused' ? decision.message : 'That approval could not be taken here.');
    }
    // Bot Framework wants the answer within seconds; the command may take minutes.
    const work = (async () => {
      const decision = await this.decider.decide({ ...action, owner, capabilities: this.capabilities, channel: this.id });
      if (decision.kind === 'refused') {
        await this.post(target, card([richText(decision.message)]));
        return;
      }
      if (decision.kind !== 'ran') return;
      if (decision.result.status !== 'busy') this.approvals.delete(action.approvalId);
      await this.sendResult(target, decision.result);
      if (decision.result.status === 'busy' && tracked !== undefined) await this.requestApproval(target, tracked.request);
    })().catch((err: unknown) => {
      logger.error('Teams approval handling failed', { reason: redactText(String(err)).slice(0, 300) });
    });
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
    return answer('Approved. Running now.');
  }

  private prune(): void {
    const cutoff = this.now() - 60_000;
    for (const [id, tracked] of this.approvals) if (tracked.request.expiresAt < cutoff) this.approvals.delete(id);
  }

  /** Reply in the conversation, threaded under the activity that asked. */
  private async post(target: Target, activity: JsonRecord): Promise<boolean> {
    const context = isRecord(target.context) ? target.context : {};
    const serviceUrl = str(context.serviceUrl);
    const activityId = str(context.activityId);
    if (serviceUrl === undefined || !serviceUrl.startsWith('https://')) return false;
    const base = serviceUrl.endsWith('/') ? serviceUrl : serviceUrl + '/';
    const url =
      base + 'v3/conversations/' + encodeURIComponent(target.conversationId) + '/activities' +
      (activityId === undefined ? '' : '/' + encodeURIComponent(activityId));
    try {
      const token = await this.tokens.getToken();
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ ...activity, ...(activityId === undefined ? {} : { replyToId: activityId }) }),
      });
      if (!response.ok) logger.warn('Teams reply failed', { status: response.status });
      return response.ok;
    } catch (err) {
      logger.warn('Teams reply failed', { reason: redactText(err instanceof Error ? err.message : String(err)).slice(0, 300) });
      return false;
    }
  }
}
