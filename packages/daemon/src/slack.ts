/**
 * Slack interface (Socket Mode).
 *
 * The Slack counterpart of bot.ts, and as thin: all state that matters for
 * safety (pending approvals, their expiry and who owns them) lives in the
 * daemon's ApprovalStore. This file decides who may talk to the daemon, turns
 * messages into handleCommand calls, renders results, and turns button clicks
 * back into approve/deny calls carrying the clicker's owner key.
 *
 * Socket Mode, not the Events API over HTTP: the daemon opens an outbound
 * WebSocket, so nothing on the server has to accept inbound connections.
 *
 * The build guide's version is not followed. It ran commands for anyone in
 * the workspace, never used its channel setting, let anyone (including the
 * requester's colleagues) press Approve, decided what needed approval with its
 * own regex, and re-ran "approved" commands with a flag that skipped the gate.
 * Here:
 *
 *   - Only the operator's allowedUserIds may command (isAllowedUser), in the
 *     allowedChannelIds when that list is set, in the pinned team when teamId
 *     is set. Everyone else gets silence: a reply would confirm the bot exists
 *     and is listening.
 *   - What needs approval is the daemon's decision; this file only renders it.
 *   - Only the person who asked can approve (onBlockActions compares owner
 *     keys), and the daemon's ApprovalStore checks the same owner again, along
 *     with expiry and single use. Nothing runs except through daemon.approve.
 *   - Everything shown passes through sanitizeOutput (control bytes, ANSI,
 *     redactSecrets plus Slack tokens) and escapeMrkdwn.
 *   - Month 14: Slack is a Channel (channels/slack-adapter.ts). Registered,
 *     its commands go through ChannelRegistry.dispatch, and approvals follow
 *     the channel rule (channels/policy.ts): `write` may be approved here; a
 *     destructive (or unknown) request shows Deny only and "approve it in the
 *     Vigyl app", and an Approve click for one is refused and left pending.
 *     channels.chat_destructive_approval: true is the one way back.
 *
 * Config mapping (the `slack` block in vigyl.config.json, snake_case):
 *   bot_token -> botToken, app_token -> appToken,
 *   allowed_user_ids -> allowedUserIds, allowed_channel_ids -> allowedChannelIds,
 *   team_id -> teamId, trigger_prefix -> triggerPrefix,
 *   notify_channel_id -> notifyChannelId.
 *
 * Slack app setup this expects: Socket Mode on; bot scopes chat:write,
 * channels:history, groups:history, im:history (and mpim:history for group
 * DMs); event subscriptions message.channels, message.groups, message.im;
 * Interactivity on (Socket Mode delivers block_actions without a request URL).
 */
import { logger, redactSecrets } from './logger';
import { explainStopReason, progressBar } from './bot';
import type { AnalysisOutcome, CommandResult, ApprovalRequiredResult, SelfHealEvent, VigylDaemon } from './daemon';
import type { SlackConfig } from './config';
import { ApprovalDecider, DESTRUCTIVE_CHAT_REFUSAL, NOT_PENDING_CHAT_REFUSAL } from './channels/policy';
import type { ApprovalRequest, ChannelCapabilities, CommandListener, Result, Target } from './channels/types';

/** Slack has buttons and threads and no biometric check: `write` approvals only. */
export const SLACK_CAPABILITIES: ChannelCapabilities = { buttons: true, threads: true, biometric: false };

// ---------------------------------------------------------------------------
// Options and seams
// ---------------------------------------------------------------------------

/** What run.ts passes in, mapped from the `slack` config block (see above). */
export interface SlackInterfaceOptions {
  /** Bot token, xoxb-. Used for the Web API. */
  botToken: string;
  /** App-level token, xapp-, with connections:write. Opens the socket. */
  appToken: string;
  /** Slack user ids allowed to command the daemon. Empty means nobody. */
  allowedUserIds: readonly string[];
  /**
   * Channel ids commands are accepted in. Empty means any channel the bot is
   * in, DMs included. When set, it is the complete list: a DM is only
   * accepted if its D... id is listed too.
   */
  allowedChannelIds: readonly string[];
  /** Workspace id (T...) to pin to; '' accepts any team the app is in. */
  teamId: string;
  /** Messages in channels must start with this. Default '!vigyl'. */
  triggerPrefix: string;
  /** Channel for notify(); '' disables it. */
  notifyChannelId: string;
}

export const DEFAULT_TRIGGER_PREFIX = '!vigyl';

/**
 * The line posted to notify_channel_id after a self-heal (guide 2.5). Plain
 * text: notify() redacts and escapes it.
 */
export function selfHealNotice(event: SelfHealEvent): string {
  const files = event.patchedFiles.length === 0 ? '' : ' Patched: ' + event.patchedFiles.join(', ') + '.';
  const patches = event.attempts - 1;
  const tries = patches + (patches === 1 ? ' patch' : ' patches');
  return event.success
    ? ':white_check_mark: Self-heal fixed "' + event.command + '" after ' + tries + '.' + files
    : ':warning: Self-heal could not fix "' + event.command + '" after ' + tries + '. It needs you.' + files;
}

/** Map the validated `slack` config block onto the interface's options. */
export function slackOptionsFromConfig(slack: SlackConfig): SlackInterfaceOptions {
  return {
    botToken: slack.bot_token,
    appToken: slack.app_token,
    allowedUserIds: [...slack.allowed_user_ids],
    allowedChannelIds: [...slack.allowed_channel_ids],
    teamId: slack.team_id,
    triggerPrefix: slack.trigger_prefix,
    notifyChannelId: slack.notify_channel_id,
  };
}

/** The daemon calls this interface makes, and no others. analyze is optional (Month 7). */
export type SlackDaemon = Pick<VigylDaemon, 'handleCommand' | 'approve' | 'deny'> & Partial<Pick<VigylDaemon, 'analyze' | 'approvalRisk'>>;

/**
 * The argument of an explicit "/analyze <x>", or undefined when the command is
 * anything else. An exact first word, never a guess from free text. In a DM
 * Slack's own client claims a leading "/", so there it is sent as
 * "!vigyl /analyze <x>".
 */
export function analyzeArgument(command: string): string | undefined {
  const trimmed = command.trim();
  const first = trimmed.split(' ')[0] ?? '';
  if (first.toLowerCase() !== '/analyze') return undefined;
  return trimmed.slice(first.length).trim();
}

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

export interface SlackPostArgs {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: SlackBlock[];
}

export interface SlackUpdateArgs {
  channel: string;
  ts: string;
  text: string;
  blocks?: SlackBlock[];
}

export interface SlackEphemeralArgs {
  channel: string;
  user: string;
  text: string;
  thread_ts?: string;
}

/** The slice of @slack/web-api's WebClient used here; tests pass a fake. */
export interface SlackWebClientLike {
  auth: {
    test(): Promise<{ ok?: boolean; user_id?: string; bot_id?: string; team_id?: string }>;
  };
  chat: {
    postMessage(args: SlackPostArgs): Promise<{ ok?: boolean; ts?: string }>;
    update(args: SlackUpdateArgs): Promise<unknown>;
    postEphemeral(args: SlackEphemeralArgs): Promise<unknown>;
  };
}

/** The slice of @slack/socket-mode's SocketModeClient used here. */
export interface SlackSocketClientLike {
  on(event: string, listener: (payload?: unknown) => void): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<void>;
  removeAllListeners?(event?: string): unknown;
}

/** One Socket Mode envelope, as SocketModeClient emits it on 'slack_event'. */
export interface SlackEnvelope {
  ack: (response?: Record<string, unknown>) => Promise<void>;
  type: string;
  envelope_id?: string;
  body?: unknown;
  retry_num?: number;
}

export interface SlackInterfaceDeps {
  socket?: SlackSocketClientLike;
  web?: SlackWebClientLike;
  now?: () => number;
  /** Commands per user per window. Default 10 a minute. */
  rateLimit?: { max: number; windowMs: number };
  /** Minimum gap between progress edits. Default 1200 ms. */
  progressIntervalMs?: number;
  /** channels.chat_destructive_approval, until the registry's decider is handed over. Default false. */
  chatDestructiveApproval?: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ZWSP = String.fromCharCode(0x200b);
const BACKTICK = String.fromCharCode(96);
const FENCE = BACKTICK + BACKTICK + BACKTICK;
const ELLIPSIS = String.fromCharCode(0x2026);

/** Slack's limit on a section block's text. */
export const SLACK_SECTION_MAX = 3_000;
/** Slack's limit on a whole message's text. */
export const SLACK_MESSAGE_MAX = 40_000;
/** Output kept in a result's code block, fences included, under the section limit. */
export const SLACK_OUTPUT_BUDGET = 2_800;

/** Slack allows roughly one chat.update per second per channel. */
const EDIT_INTERVAL_MS = 1_200;
const PROGRESS_WINDOW = 8;
const DEFAULT_RATE_LIMIT = { max: 10, windowMs: 60_000 };
/** Remembered event ids, so a redelivered event never runs a command twice. */
const DEDUPE_CAPACITY = 500;

export const ACTION_APPROVE = 'vigyl_approve';
export const ACTION_DENY = 'vigyl_deny';

/** Slack ids: T..., U..., W..., C..., G..., D... Upper-case letters and digits. */
const SLACK_ID = new RegExp('^[A-Z0-9]{2,40}$');

// Terminal noise. Built from char codes: escape sequences do not survive
// saving in this repo.
const ANSI_CSI = new RegExp(ESC + '[[][0-9;?<=>!]*[ -/]*[@-~]', 'g');
const ANSI_OSC = new RegExp(ESC + '][^' + BEL + ESC + ']*(?:' + BEL + ')?', 'g');
const ANSI_CHARSET = new RegExp(ESC + '[()*+][0-9A-Za-z]', 'g');
const ANSI_SHORT = new RegExp(ESC + '[@-_]', 'g');
const CONTROL_CHARS = new RegExp(
  '[' +
    Array.from({ length: 32 }, (_unused, code) => code)
      .filter((code) => code !== 9 && code !== 10)
      .map((code) => String.fromCharCode(code))
      .join('') +
    String.fromCharCode(127) +
    ']',
  'g',
);
/** Bidi overrides can make a shown command read differently from what runs. */
const BIDI_CONTROLS = new RegExp(
  '[' +
    String.fromCharCode(0x202a) +
    '-' +
    String.fromCharCode(0x202e) +
    String.fromCharCode(0x2066) +
    '-' +
    String.fromCharCode(0x2069) +
    ']',
  'g',
);
/**
 * Slack tokens, scrubbed here as well as by logger.redactSecrets: this covers
 * every xox?- kind (xoxe, xoxs included), and output shown in a channel is
 * the one place a leaked token is immediately readable by other people.
 */
const SLACK_TOKENS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp('xox[a-z]-[A-Za-z0-9-]{8,}', 'g'), 'xox?-[REDACTED]'],
  [new RegExp('xapp-[A-Za-z0-9-]{8,}', 'g'), 'xapp-[REDACTED]'],
];
const FENCE_RUN = new RegExp(BACKTICK + '(?=' + BACKTICK + ')', 'g');
const WHITESPACE_RUN = new RegExp('[ ' + String.fromCharCode(9) + NL + ']+', 'g');

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

export function isSlackId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_ID.test(value);
}

/**
 * The owner key for a Slack user: `slack:<teamId>:<userId>`.
 *
 * Passed to the daemon as HandleOptions.owner, so history, sessions, approvals
 * and free-tier counting are per Slack user, and can never collide with a
 * Telegram chat id (a number) or another workspace's user.
 */
export function slackOwnerKey(teamId: string, userId: string): string {
  return `slack:${teamId}:${userId}`;
}

/** Remove secrets: the logger's patterns plus Slack tokens. */
export function redactText(text: string): string {
  let out = String(redactSecrets(text));
  for (const [pattern, replacement] of SLACK_TOKENS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Make arbitrary text safe to show: ANSI and control bytes stripped (tab and
 * newline kept), carriage-return overprinting resolved the way a terminal
 * shows it, bidi overrides removed, secrets redacted. Not escaped for mrkdwn.
 */
export function sanitizeOutput(raw: string): string {
  let text = raw
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_CHARSET, '')
    .replace(ANSI_SHORT, '');
  text = text
    .split(CR + NL)
    .join(NL)
    .split(NL)
    .map((line) => {
      if (!line.includes(CR)) return line;
      const parts = line.split(CR);
      return parts[parts.length - 1] ?? '';
    })
    .join(NL);
  text = text.replace(CONTROL_CHARS, '').replace(BIDI_CONTROLS, '');
  // Redact after stripping, so a colour code inside a token cannot hide it.
  return redactText(text);
}

/** Slack's mrkdwn needs exactly these three escaped. & first. */
export function escapeMrkdwn(text: string): string {
  return text.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
}

/**
 * Undo Slack's escaping of incoming message text. Slack sends `ls > out` as
 * `ls &gt; out`; the daemon must see what the user typed. &amp; last.
 */
export function unescapeSlackText(text: string): string {
  return text.split('&lt;').join('<').split('&gt;').join('>').split('&amp;').join('&');
}

/**
 * Break every run of backticks with a zero-width space, so output can never
 * close the code block it is shown in and continue as live markup.
 */
export function neutraliseFences(text: string): string {
  return text.replace(FENCE_RUN, BACKTICK + ZWSP);
}

/** Keep the END of long output: errors are reported last. */
export function tailTruncate(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const kept = text.slice(-Math.max(0, budget));
  return `${ELLIPSIS} [${text.length - kept.length} earlier characters omitted] ${ELLIPSIS}${NL}${kept}`;
}

/**
 * A fenced code block of sanitized, escaped, fence-proof text, at most
 * `budget` characters including the fences. Empty input gives ''.
 */
export function codeBlock(raw: string, budget: number = SLACK_OUTPUT_BUDGET): string {
  const clean = sanitizeOutput(raw).trim();
  if (clean === '') return '';
  const inner = Math.max(64, budget - (FENCE.length * 2 + 2));
  let keep = inner;
  for (;;) {
    const body = neutraliseFences(escapeMrkdwn(tailTruncate(clean, keep)));
    if (body.length <= inner || keep <= 32) {
      return FENCE + NL + body.slice(-inner) + NL + FENCE;
    }
    // Escaping grew it; shrink the raw slice by the overshoot and retry.
    keep = Math.max(32, keep - (body.length - inner) - 1);
  }
}

/** One line of untrusted text for prose: sanitized, single-line, capped, escaped. */
export function inlineText(raw: string, max = 300): string {
  const flat = sanitizeOutput(raw).replace(WHITESPACE_RUN, ' ').trim();
  const capped = flat.length <= max ? flat : flat.slice(0, max) + ELLIPSIS;
  return escapeMrkdwn(capped);
}

/** Inline code for short values (paths). Backticks cannot be escaped, so they are swapped. */
function inlineCode(raw: string, max = 200): string {
  return BACKTICK + inlineText(raw, max).split(BACKTICK).join("'") + BACKTICK;
}

function clampSection(text: string): string {
  if (text.length <= SLACK_SECTION_MAX) return text;
  return text.slice(0, SLACK_SECTION_MAX - 20) + NL + ELLIPSIS + ' [truncated]';
}

function section(text: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text: clampSection(text) } };
}

function mention(userId: string): string {
  return isSlackId(userId) ? `<@${userId}>` : 'someone';
}

/**
 * Parse a trigger. Returns the command text (possibly '' for a bare prefix),
 * or undefined when the message is not addressed to Vigyl.
 *
 * In a channel the prefix is required, case-insensitive, and must be followed
 * by whitespace or nothing ("!vigylx" is not a trigger). In a DM to the bot it
 * is optional and stripped when present.
 */
export function parseTrigger(text: string, prefix: string, isDirectMessage: boolean): string | undefined {
  const trimmed = text.trim();
  const wanted = (prefix === '' ? DEFAULT_TRIGGER_PREFIX : prefix).toLowerCase();
  if (trimmed.slice(0, wanted.length).toLowerCase() === wanted) {
    const rest = trimmed.slice(wanted.length);
    if (rest === '') return '';
    if (rest.trimStart() !== rest) return rest.trim();
  }
  return isDirectMessage ? trimmed : undefined;
}

/** Fixed-window-free rate limit: at most `max` within any `windowMs`. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

export interface RenderedSlackMessage {
  /** Notification / fallback text. */
  text: string;
  blocks: SlackBlock[];
}

/** The approval prompt: reasons, exact command, Approve / Deny carrying the id. */
export function renderApprovalRequest(
  result: ApprovalRequiredResult,
  requesterId: string,
  now: number = Date.now(),
  /** False for a request this chat may only deny (destructive, channels/policy.ts): Deny only. */
  chatMayApprove = true,
): RenderedSlackMessage {
  const secondsLeft = Math.max(0, Math.round((result.expiresAt - now) / 1000));
  const why = result.reasons.map((reason) => `${String.fromCharCode(0x2022)} ${inlineText(reason)}`);
  const deny: SlackBlock = {
    type: 'button',
    action_id: ACTION_DENY,
    style: 'danger',
    text: { type: 'plain_text', text: 'Deny' },
    value: result.approvalId,
  } as unknown as SlackBlock;
  if (!chatMayApprove) {
    return {
      text: 'Vigyl: a command needs approval in the Vigyl app',
      blocks: [
        section(`:lock: *${inlineText(DESTRUCTIVE_CHAT_REFUSAL)}*`),
        section(`:warning: *This needs approval* (asked by ${mention(requesterId)})${NL}${inlineText(result.description)}`),
        section(`Command:${NL}${codeBlock(result.command, 1_500)}`),
        section(['Why:', ...why].join(NL)),
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `Expires in ${secondsLeft}s. Only ${mention(requesterId)} can deny it here.` }],
        },
        { type: 'actions', block_id: 'vigyl_approval', elements: [deny] },
      ],
    };
  }
  const blocks: SlackBlock[] = [
    section(`:warning: *This needs approval* (asked by ${mention(requesterId)})${NL}${inlineText(result.description)}`),
    section(`Command:${NL}${codeBlock(result.command, 1_500)}`),
    section(['Why:', ...why].join(NL)),
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Expires in ${secondsLeft}s. Only ${mention(requesterId)} can approve or deny it.`,
        },
      ],
    },
    {
      type: 'actions',
      block_id: 'vigyl_approval',
      elements: [
        {
          type: 'button',
          action_id: ACTION_APPROVE,
          style: 'primary',
          text: { type: 'plain_text', text: 'Approve' },
          value: result.approvalId,
        },
        {
          type: 'button',
          action_id: ACTION_DENY,
          style: 'danger',
          text: { type: 'plain_text', text: 'Deny' },
          value: result.approvalId,
        },
      ],
    },
  ];
  return { text: 'Vigyl: a command needs approval', blocks };
}

/**
 * A /analyze reply. The analysis is a code block kept from its START (the
 * summary comes first), sanitized, escaped and fence-proof like any output.
 */
export function renderSlackAnalysis(outcome: AnalysisOutcome): RenderedSlackMessage {
  if (outcome.status === 'refused') {
    return { text: 'Vigyl: log analysis refused', blocks: [section(`:no_entry: ${inlineText(outcome.message, 500)}`)] };
  }
  const inner = SLACK_OUTPUT_BUDGET - (FENCE.length * 2 + 2);
  let body = neutraliseFences(escapeMrkdwn(sanitizeOutput(outcome.text).trim()));
  if (body.length > inner) body = body.slice(0, inner - 2) + ELLIPSIS;
  return {
    text: 'Vigyl: log analysis',
    blocks: [section(':mag: *Log analysis*'), section(FENCE + NL + body + NL + FENCE)],
  };
}

/** Turn a CommandResult into a Slack message. Pure; no Slack calls. */
export function renderSlackResult(result: CommandResult, requesterId = ''): RenderedSlackMessage {
  switch (result.status) {
    case 'completed':
    case 'failed': {
      const done = result.status === 'completed';
      const header = done
        ? `:white_check_mark: *Done* ${String.fromCharCode(0x2014)} ${inlineText(result.description)}`
        : `:x: *Failed* ${String.fromCharCode(0x2014)} ${inlineText(result.description)}`;
      const detail = [`Exit code ${result.exitCode} ${String.fromCharCode(0xb7)} ${result.attempts} attempt(s)`];
      if (done && result.attempts > 1) detail.push('_Succeeded after self-healing._');
      if (!done) detail.push(`_${escapeMrkdwn(explainStopReason(result.reason))}_`);
      const blocks: SlackBlock[] = [section([header, ...detail].join(NL))];
      if (!done && result.message !== undefined && result.message.trim() !== '') {
        blocks.push(section(codeBlock(result.message, 600)));
      }
      if (result.patches.length > 0) {
        const lines = result.patches
          .slice(0, 10)
          .map((patch) => `Patched ${inlineCode(patch.proposedPath)} ${String.fromCharCode(0x2014)} ${inlineText(patch.explanation, 200)}`);
        if (result.patches.length > 10) lines.push(`${ELLIPSIS} and ${result.patches.length - 10} more`);
        blocks.push(section(lines.join(NL)));
      }
      blocks.push(section(`Command:${NL}${codeBlock(result.command, 1_000)}`));
      const output = codeBlock(result.output);
      if (output !== '') blocks.push(section(output));
      return { text: done ? 'Vigyl: done' : 'Vigyl: failed', blocks };
    }

    case 'approval_required':
      return renderApprovalRequest(result, requesterId);

    case 'rejected': {
      const parts = [`:no_entry: *Refused*`, codeBlock(result.reason, 1_200)];
      if (result.command !== undefined && result.command.trim() !== '') {
        parts.push(`Command:${NL}${codeBlock(result.command, 1_000)}`);
      }
      return { text: 'Vigyl: refused', blocks: [section(parts.join(NL))] };
    }

    case 'limit_reached':
      return {
        text: 'Vigyl: limit reached',
        blocks: [section(escapeMrkdwn(sanitizeOutput(result.message)))],
      };

    case 'busy':
      return {
        text: 'Vigyl: busy',
        blocks: [section(`:hourglass: *Busy*${NL}${inlineText(result.reason)}`)],
      };

    case 'error':
      return {
        text: 'Vigyl: something went wrong',
        blocks: [section(`:warning: *Something went wrong*${NL}${codeBlock(result.reason, 1_500)}`)],
      };

    case 'tool_result': {
      const mark = result.isError ? ':warning:' : ':link:';
      const blocks = [section(`${mark} *${inlineText(result.description)}*`)];
      const body = codeBlock(result.text);
      if (body !== '') blocks.push(section(body));
      return { text: 'Vigyl: service answer', blocks };
    }
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactText(message).slice(0, 300);
}

/**
 * Streams progress into one thread message, edited in place and throttled.
 * Same approach as bot.ts's ProgressPresenter: buffer lines, flush on a timer,
 * newest state wins, and a heartbeat keeps the bar moving through silence.
 */
class SlackProgress {
  private readonly lines: string[] = [];
  private readonly startedAt: number;
  private frame = 0;
  private lastEditAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private closed = false;
  ts: string | undefined;

  constructor(
    private readonly web: SlackWebClientLike,
    private readonly channel: string,
    private readonly threadTs: string,
    private readonly intervalMs: number,
    private readonly now: () => number,
  ) {
    this.startedAt = now();
  }

  get hasTimer(): boolean {
    return this.timer !== undefined;
  }

  /** Post the initial "running" message. */
  async open(text: string): Promise<void> {
    try {
      const sent = await this.web.chat.postMessage({ channel: this.channel, thread_ts: this.threadTs, text });
      this.ts = sent.ts;
    } catch (err) {
      logger.warn('Could not post the Slack progress message', { reason: describeError(err) });
    }
  }

  /** Safe from a synchronous progress callback; never throws. */
  push(line: string): void {
    if (this.closed) return;
    this.lines.push(line);
    const since = this.now() - this.lastEditAt;
    if (since >= this.intervalMs) {
      void this.flush();
      return;
    }
    this.schedule(this.intervalMs - since);
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, Math.max(0, delay));
  }

  private async flush(): Promise<void> {
    if (this.closed || this.inFlight !== undefined || this.lines.length === 0) return;
    this.lastEditAt = this.now();
    this.frame += 1;
    const text =
      progressBar(this.frame, this.now() - this.startedAt) +
      NL +
      codeBlock(this.lines.slice(-PROGRESS_WINDOW).join(NL), 2_500);

    const send = async (): Promise<void> => {
      try {
        if (this.ts === undefined) {
          const sent = await this.web.chat.postMessage({ channel: this.channel, thread_ts: this.threadTs, text });
          this.ts = sent.ts;
        } else {
          await this.web.chat.update({ channel: this.channel, ts: this.ts, text });
        }
      } catch (err) {
        // Rate limits and "message not found" are non-fatal: the result is
        // delivered separately.
        logger.debug('Slack progress update skipped', { reason: describeError(err) });
      }
    };
    this.inFlight = send();
    await this.inFlight;
    this.inFlight = undefined;
    // Heartbeat: keep the bar moving while a step is quiet.
    this.schedule(this.intervalMs * 4);
  }

  /** Stop updating and wait for an edit in flight, so it cannot land after the result. */
  async close(): Promise<void> {
    this.cancel();
    if (this.inFlight !== undefined) await this.inFlight;
  }

  /** Stop updating now. Used by stop(). */
  cancel(): void {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Replace the progress message with the result, or post it when there is none. */
  async finish(message: RenderedSlackMessage): Promise<void> {
    if (this.ts !== undefined) {
      try {
        await this.web.chat.update({ channel: this.channel, ts: this.ts, ...message });
        return;
      } catch (err) {
        logger.warn('Could not update the Slack progress message; posting the result', {
          reason: describeError(err),
        });
      }
    }
    try {
      await this.web.chat.postMessage({ channel: this.channel, thread_ts: this.threadTs, ...message });
    } catch (err) {
      logger.error('Could not deliver a result to Slack', { reason: describeError(err) });
    }
  }
}

interface TrackedApproval {
  ownerKey: string;
  userId: string;
  channel: string;
  threadTs: string;
  messageTs: string | undefined;
  expiresAt: number;
  rendered: RenderedSlackMessage;
  deciding: boolean;
}

/** Where a Slack command's answer goes. */
interface SlackRoute {
  channel: string;
  threadTs: string;
  userId: string;
  ownerKey: string;
}

/** What a Slack Target's context holds: the command's progress message and route. */
interface SlackTargetContext {
  presenter: SlackProgress;
  route: SlackRoute;
}

function slackContextOf(target: Target): SlackTargetContext | undefined {
  const value = target.context as Partial<SlackTargetContext> | undefined;
  return value?.presenter instanceof SlackProgress && value.route !== undefined ? (value as SlackTargetContext) : undefined;
}

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

export class SlackInterface {
  private readonly options: SlackInterfaceOptions;
  private readonly daemon: SlackDaemon;
  private readonly now: () => number;
  private readonly limiter: RateLimiter;
  private readonly progressIntervalMs: number;
  private socket: SlackSocketClientLike | undefined;
  private web: SlackWebClientLike | undefined;
  private botUserId: string | undefined;
  private started = false;
  private readonly seen: string[] = [];
  private readonly seenSet = new Set<string>();
  private readonly approvals = new Map<string, TrackedApproval>();
  private readonly presenters = new Set<SlackProgress>();
  private readonly inFlight = new Set<Promise<void>>();
  /** Who may approve what from Slack (channels/policy.ts). The registry's, once registered. */
  private decider: ApprovalDecider;
  /** The registry's dispatch (SlackChannel). Unset: commands go straight to the daemon. */
  private listener: CommandListener | undefined;

  constructor(options: SlackInterfaceOptions, daemon: SlackDaemon, deps: SlackInterfaceDeps = {}) {
    this.options = {
      ...options,
      triggerPrefix: options.triggerPrefix.trim() === '' ? DEFAULT_TRIGGER_PREFIX : options.triggerPrefix.trim(),
    };
    this.daemon = daemon;
    this.socket = deps.socket;
    this.web = deps.web;
    this.now = deps.now ?? Date.now;
    const rate = deps.rateLimit ?? DEFAULT_RATE_LIMIT;
    this.limiter = new RateLimiter(rate.max, rate.windowMs);
    this.progressIntervalMs = deps.progressIntervalMs ?? EDIT_INTERVAL_MS;
    // A stand-in daemon without approvalRisk counts every approval as destructive.
    this.decider = new ApprovalDecider(
      {
        approve: (approvalId, onProgress, options) => daemon.approve(approvalId, onProgress, options),
        deny: (approvalId, options) => daemon.deny(approvalId, options),
        approvalRisk: (approvalId) => (typeof daemon.approvalRisk === 'function' ? daemon.approvalRisk(approvalId) : undefined),
      },
      { chatDestructiveApproval: deps.chatDestructiveApproval === true },
    );
    if (this.socket !== undefined) this.attach(this.socket);
  }

  /** Commands go to this listener (the registry's dispatch) instead of straight to the daemon. */
  setCommandListener(listener: CommandListener): void {
    this.listener = listener;
  }

  /** Use the registry's decider, so Slack and the other chats read one switch. */
  useDecider(decider: ApprovalDecider): void {
    this.decider = decider;
  }

  /** A result for a Target this interface made (Channel.sendResult). Others go to notify_channel_id. */
  async deliverTo(target: Target, result: Result): Promise<void> {
    const context = slackContextOf(target);
    if (context === undefined) {
      const text = result.status === 'notice' ? result.text : renderSlackResult(result, target.userId).text;
      await this.notify(text);
      return;
    }
    await context.presenter.close();
    if (result.status === 'notice') {
      await context.presenter.finish({ text: result.text, blocks: [section(inlineText(result.text))] });
      return;
    }
    await this.deliver(result, context.presenter, context.route);
  }

  /** An approval prompt for a Target this interface made (Channel.requestApproval), drawn as the registry assessed it. */
  async deliverApprovalTo(target: Target, request: ApprovalRequest): Promise<boolean> {
    const context = slackContextOf(target);
    if (context === undefined) return false;
    await context.presenter.close();
    const { risk: _risk, chatMayApprove, ...result } = request;
    return this.deliver(result, context.presenter, context.route, chatMayApprove);
  }

  /** Is this Slack user on the operator's allow-list? */
  isAllowedUser(userId: string): boolean {
    return this.options.allowedUserIds.includes(userId);
  }

  /** Is this channel allowed? An empty list allows any channel the bot is in. */
  isAllowedChannel(channelId: string): boolean {
    const allowed = this.options.allowedChannelIds;
    return allowed.length === 0 || allowed.includes(channelId);
  }

  /** Progress timers still armed. For tests and shutdown checks. */
  get activeTimers(): number {
    let count = 0;
    for (const presenter of this.presenters) if (presenter.hasTimer) count += 1;
    return count;
  }

  /** Resolves when every envelope received so far has been handled. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.options.allowedUserIds.length === 0) {
      logger.warn('Slack: no allowed_user_ids configured; every message will be ignored');
    }
    if (this.web === undefined || this.socket === undefined) await this.createClients();
    const web = this.web as SlackWebClientLike;
    const socket = this.socket as SlackSocketClientLike;

    try {
      const me = await web.auth.test();
      this.botUserId = str(me.user_id);
      const team = str(me.team_id);
      if (this.options.teamId !== '' && team !== undefined && team !== this.options.teamId) {
        throw new Error(`the bot token belongs to team ${team}, not the pinned team ${this.options.teamId}`);
      }
      await socket.start();
    } catch (err) {
      logger.error('Slack interface could not start', { reason: describeError(err) });
      throw new Error(`Slack interface could not start: ${describeError(err)}`);
    }
    this.started = true;
    logger.info('Slack interface started', {
      allowedUsers: this.options.allowedUserIds.length,
      channelsPinned: this.options.allowedChannelIds.length,
      teamPinned: this.options.teamId !== '',
    });
  }

  async stop(): Promise<void> {
    for (const presenter of this.presenters) presenter.cancel();
    this.presenters.clear();
    const socket = this.socket;
    if (socket !== undefined) {
      try {
        await socket.disconnect();
      } catch (err) {
        logger.debug('Slack socket did not disconnect cleanly', { reason: describeError(err) });
      }
      socket.removeAllListeners?.();
    }
    this.started = false;
    logger.info('Slack interface stopped');
  }

  /**
   * Post to notify_channel_id. No-op (false) when none is configured or the
   * post fails; never throws. Text is sanitized and escaped like any output.
   */
  async notify(text: string): Promise<boolean> {
    const channel = this.options.notifyChannelId;
    if (channel === '' || this.web === undefined) return false;
    const body = clampSection(escapeMrkdwn(sanitizeOutput(text)));
    if (body.trim() === '') return false;
    try {
      await this.web.chat.postMessage({ channel, text: body });
      return true;
    } catch (err) {
      logger.warn('Could not deliver a Slack notification', { reason: describeError(err) });
      return false;
    }
  }

  /**
   * Handle one Socket Mode envelope. Acks first, always: Slack redelivers an
   * unacknowledged envelope after a few seconds, and a command can take
   * minutes. Exposed for tests; the socket listener calls it.
   */
  async handleEnvelope(envelope: SlackEnvelope): Promise<void> {
    try {
      await envelope.ack();
    } catch (err) {
      logger.warn('Could not acknowledge a Slack envelope', { reason: describeError(err) });
    }
    if (this.isDuplicate(envelope)) return;

    try {
      if (envelope.type === 'events_api') await this.onEvent(envelope.body);
      else if (envelope.type === 'interactive') await this.onInteractive(envelope.body);
    } catch (err) {
      logger.error('Slack handler failed', { reason: describeError(err) });
    }
  }

  // -------------------------------------------------------------------------

  private attach(socket: SlackSocketClientLike): void {
    socket.on('slack_event', (payload) => {
      if (!isRecord(payload) || typeof payload.ack !== 'function' || typeof payload.type !== 'string') return;
      const work = this.handleEnvelope(payload as unknown as SlackEnvelope);
      this.inFlight.add(work);
      void work.finally(() => this.inFlight.delete(work));
    });
    for (const state of ['connecting', 'connected', 'reconnecting', 'disconnected']) {
      socket.on(state, () => {
        if (state === 'disconnected' || state === 'reconnecting') {
          logger.warn('Slack connection state', { state });
        } else {
          logger.info('Slack connection state', { state });
        }
      });
    }
  }

  private async createClients(): Promise<void> {
    // Loaded on demand: importing @vigylx/daemon must not pull in the Slack
    // SDK for an operator who never configured it.
    const webApi = await import('@slack/web-api');
    const socketMode = await import('@slack/socket-mode');
    // The SDKs' debug logs include raw payloads (message text); only warnings
    // and errors are passed on, with tokens scrubbed.
    const slackLogger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (...msg: unknown[]) => logger.warn('Slack SDK', { detail: redactText(msg.map(String).join(' ')) }),
      error: (...msg: unknown[]) => logger.error('Slack SDK', { detail: redactText(msg.map(String).join(' ')) }),
      setLevel: () => undefined,
      getLevel: () => webApi.LogLevel.WARN,
      setName: () => undefined,
    };
    if (this.web === undefined) {
      this.web = new webApi.WebClient(this.options.botToken, {
        logger: slackLogger,
        retryConfig: webApi.retryPolicies.fiveRetriesInFiveMinutes,
      }) as unknown as SlackWebClientLike;
    }
    if (this.socket === undefined) {
      const socket = new socketMode.SocketModeClient({
        appToken: this.options.appToken,
        logger: slackLogger,
      }) as unknown as SlackSocketClientLike;
      this.socket = socket;
      this.attach(socket);
    }
  }

  private isDuplicate(envelope: SlackEnvelope): boolean {
    const body = isRecord(envelope.body) ? envelope.body : {};
    const key = str(body.event_id) ?? str(envelope.envelope_id);
    if (key === undefined) return false;
    if (this.seenSet.has(key)) {
      logger.debug('Slack redelivered an event already handled; ignoring', { key });
      return true;
    }
    this.seenSet.add(key);
    this.seen.push(key);
    while (this.seen.length > DEDUPE_CAPACITY) {
      const old = this.seen.shift();
      if (old !== undefined) this.seenSet.delete(old);
    }
    return false;
  }

  /**
   * The team a request is attributed to, or undefined to drop it. When pinned,
   * every team id the payload carries must match; a Slack Connect guest from
   * another organisation carries their own, and is refused.
   */
  private resolveTeam(candidates: ReadonlyArray<string | undefined>): string | undefined {
    const present = candidates.filter((team): team is string => team !== undefined);
    if (this.options.teamId !== '') {
      if (present.length === 0) return undefined;
      return present.every((team) => team === this.options.teamId) ? this.options.teamId : undefined;
    }
    const first = present[0];
    return isSlackId(first) ? first : undefined;
  }

  private async onEvent(body: unknown): Promise<void> {
    if (!isRecord(body) || !isRecord(body.event)) return;
    const event = body.event;
    if (event.type !== 'message') return;
    // Edits, joins, topic changes, bot_message, message_changed ... none are commands.
    if (event.subtype !== undefined) return;
    if (event.bot_id !== undefined || event.bot_profile !== undefined) return;

    const userId = str(event.user);
    const channel = str(event.channel);
    const ts = str(event.ts);
    const rawText = typeof event.text === 'string' ? event.text : '';
    if (userId === undefined || channel === undefined || ts === undefined) return;
    if (this.botUserId !== undefined && userId === this.botUserId) return;

    const isDm = event.channel_type === 'im';
    const command = parseTrigger(unescapeSlackText(rawText), this.options.triggerPrefix, isDm);
    if (command === undefined) return; // not addressed to us; say and log nothing

    // user_team first: it is the person's own workspace, which can differ
    // from the channel's in a shared channel.
    const team = this.resolveTeam([str(event.user_team), str(event.team), str(body.team_id)]);
    if (team === undefined) {
      logger.warn('Slack message from another team ignored', { userId, channelId: channel });
      return;
    }
    if (!isSlackId(userId) || !this.isAllowedUser(userId)) {
      // Silence. Never the text: it may hold anything.
      logger.warn('Slack message from an unauthorized user ignored', { userId, channelId: channel });
      return;
    }
    if (!this.isAllowedChannel(channel)) {
      logger.warn('Slack message in a channel that is not allowed ignored', { userId, channelId: channel });
      return;
    }

    const ownerKey = slackOwnerKey(team, userId);
    const threadTs = str(event.thread_ts) ?? ts;
    const web = this.web;
    if (web === undefined) return;

    if (!this.limiter.allow(ownerKey, this.now())) {
      logger.warn('Slack user rate-limited', { userId, channelId: channel });
      await web.chat
        .postMessage({
          channel,
          thread_ts: threadTs,
          text: ':hourglass: Too many commands in the last minute. Wait a little and try again.',
        })
        .catch(() => undefined);
      return;
    }

    if (command === '') {
      await web.chat
        .postMessage({
          channel,
          thread_ts: threadTs,
          text: `Tell me what to do: ${inlineCode(this.options.triggerPrefix + ' check disk usage')}`,
        })
        .catch(() => undefined);
      return;
    }

    const toAnalyze = analyzeArgument(command);
    if (toAnalyze !== undefined) {
      await this.runAnalysis(web, channel, threadTs, ownerKey, toAnalyze);
      return;
    }

    const presenter = this.newPresenter(web, channel, threadTs);
    await presenter.open(':hourglass_flowing_sand: Working on it...');
    try {
      const listener = this.listener;
      if (listener !== undefined) {
        // Through the registry; the answer comes back through deliverTo / deliverApprovalTo.
        const context: SlackTargetContext = { presenter, route: { channel, threadTs, userId, ownerKey } };
        await listener({
          channel: 'slack',
          owner: ownerKey,
          kind: 'run',
          text: command,
          target: { conversationId: channel, userId, context },
          onProgress: (line) => presenter.push(line),
        });
        return;
      }
      const result = await this.daemon.handleCommand(command, (line) => presenter.push(line), {
        owner: ownerKey,
      });
      await presenter.close();
      await this.deliver(result, presenter, { channel, threadTs, userId, ownerKey });
    } catch (err) {
      await presenter.close();
      await this.reportUnexpected(presenter, err);
    } finally {
      this.presenters.delete(presenter);
    }
  }

  /** /analyze from an allowed user in an allowed channel (checked by the caller). */
  private async runAnalysis(
    web: SlackWebClientLike,
    channel: string,
    threadTs: string,
    ownerKey: string,
    argument: string,
  ): Promise<void> {
    const analyze = this.daemon.analyze?.bind(this.daemon);
    if (analyze === undefined) {
      await web.chat.postMessage({ channel, thread_ts: threadTs, text: 'Log analysis is not available on this server.' }).catch(() => undefined);
      return;
    }
    const presenter = this.newPresenter(web, channel, threadTs);
    await presenter.open(':mag: Reading the logs...');
    try {
      const outcome = await analyze(argument, { owner: ownerKey, onProgress: (line) => presenter.push(line) });
      await presenter.close();
      await presenter.finish(renderSlackAnalysis(outcome));
    } catch (err) {
      await presenter.close();
      await this.reportUnexpected(presenter, err);
    } finally {
      this.presenters.delete(presenter);
    }
  }

  private newPresenter(web: SlackWebClientLike, channel: string, threadTs: string): SlackProgress {
    const presenter = new SlackProgress(web, channel, threadTs, this.progressIntervalMs, this.now);
    this.presenters.add(presenter);
    return presenter;
  }

  /** Show a result; for an approval, the prompt (Deny only when this chat may not approve it). True when it was posted. */
  private async deliver(
    result: CommandResult,
    presenter: SlackProgress,
    context: SlackRoute,
    chatMayApprove?: boolean,
  ): Promise<boolean> {
    if (result.status !== 'approval_required') {
      await presenter.finish(renderSlackResult(result, context.userId));
      return true;
    }

    const web = this.web;
    if (web === undefined) return false;
    const mayApprove = chatMayApprove ?? this.decider.assess(result.approvalId, SLACK_CAPABILITIES).allowed;
    const rendered = renderApprovalRequest(result, context.userId, this.now(), mayApprove);
    let messageTs: string | undefined;
    let posted = false;
    try {
      const sent = await web.chat.postMessage({ channel: context.channel, thread_ts: context.threadTs, ...rendered });
      messageTs = sent.ts;
      posted = true;
    } catch (err) {
      logger.error('Could not post a Slack approval request', { reason: describeError(err) });
    }
    this.pruneApprovals();
    this.approvals.set(result.approvalId, {
      ownerKey: context.ownerKey,
      userId: context.userId,
      channel: context.channel,
      threadTs: context.threadTs,
      messageTs,
      expiresAt: result.expiresAt,
      rendered,
      deciding: false,
    });
    await presenter.finish({
      text: 'Vigyl: waiting for approval',
      blocks: [
        section(
          mayApprove
            ? `:warning: Waiting for approval from ${mention(context.userId)}.`
            : `:warning: Waiting for approval in the Vigyl app. ${mention(context.userId)} can deny it here.`,
        ),
      ],
    });
    return posted;
  }

  /** Drop tracking for approvals well past their expiry. The daemon is the authority either way. */
  private pruneApprovals(): void {
    const cutoff = this.now() - 60_000;
    for (const [id, tracked] of this.approvals) {
      if (tracked.expiresAt < cutoff && !tracked.deciding) this.approvals.delete(id);
    }
  }

  private async onInteractive(body: unknown): Promise<void> {
    if (!isRecord(body) || body.type !== 'block_actions') return;
    const actions = Array.isArray(body.actions) ? body.actions : [];
    const action = actions[0];
    if (!isRecord(action)) return;
    const actionId = action.action_id;
    if (actionId !== ACTION_APPROVE && actionId !== ACTION_DENY) return;
    const approvalId = str(action.value);
    if (approvalId === undefined || approvalId.length > 200) return;

    const user = isRecord(body.user) ? body.user : {};
    const userId = str(user.id);
    const channelRecord = isRecord(body.channel) ? body.channel : {};
    const channel = str(channelRecord.id);
    const message = isRecord(body.message) ? body.message : {};
    const container = isRecord(body.container) ? body.container : {};
    const messageTs = str(message.ts) ?? str(container.message_ts);
    const teamRecord = isRecord(body.team) ? body.team : {};
    if (userId === undefined || channel === undefined || !isSlackId(userId)) return;

    const team = this.resolveTeam([str(user.team_id), str(teamRecord.id)]);
    if (team === undefined) {
      logger.warn('Slack button press from another team ignored', { userId, channelId: channel });
      return;
    }
    if (!this.isAllowedChannel(channel)) {
      logger.warn('Slack button press in a channel that is not allowed ignored', { userId, channelId: channel });
      return;
    }

    const web = this.web;
    if (web === undefined) return;
    const clickerKey = slackOwnerKey(team, userId);
    const tracked = this.approvals.get(approvalId);
    const threadTs = tracked?.threadTs ?? str(message.thread_ts) ?? messageTs;

    // Only the person who asked. Checked here for a clear answer, and again
    // by the daemon's ApprovalStore against the same owner key.
    const isRequester = tracked === undefined ? this.isAllowedUser(userId) : tracked.ownerKey === clickerKey;
    if (!isRequester || !this.isAllowedUser(userId)) {
      logger.warn('Slack approval pressed by someone other than the requester', {
        userId,
        channelId: channel,
        approvalId,
      });
      await web.chat
        .postEphemeral({
          channel,
          user: userId,
          text: 'Only the person who asked can approve or deny this.',
          ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
        })
        .catch(() => undefined);
      return;
    }

    if (tracked?.deciding === true) {
      await web.chat
        .postEphemeral({ channel, user: userId, text: 'That approval is already being handled.' })
        .catch(() => undefined);
      return;
    }

    const targetTs = tracked?.messageTs ?? messageTs;
    const updateApproval = async (text: string): Promise<void> => {
      if (targetTs === undefined) return;
      await web.chat
        .update({ channel, ts: targetTs, text: 'Vigyl approval', blocks: [section(text)] })
        .catch((err: unknown) => {
          logger.debug('Could not update the Slack approval message', { reason: describeError(err) });
        });
    };

    if (actionId === ACTION_DENY) {
      const denied = this.daemon.deny(approvalId, { owner: clickerKey });
      this.approvals.delete(approvalId);
      await updateApproval(
        denied
          ? `:x: Denied by ${mention(userId)}. Nothing was run.`
          : ':warning: That approval is no longer pending: it expired or was already handled.',
      );
      return;
    }

    // The channel rule: a destructive (or unknown) request is not approved from
    // a chat. Nothing changes: the prompt and the approval stay, for Deny here
    // or Approve in the app.
    const refuse = async (): Promise<void> => {
      logger.warn('Slack approval of a destructive request refused', { userId, channelId: channel, approvalId });
      await web.chat
        .postEphemeral({
          channel,
          user: userId,
          text: ':lock: ' + DESTRUCTIVE_CHAT_REFUSAL,
          ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
        })
        .catch(() => undefined);
    };
    const verdict = this.decider.assess(approvalId, SLACK_CAPABILITIES);
    if (!verdict.allowed) {
      if (!verdict.pending) {
        // Expired or used: nothing to approve here or in the app.
        this.approvals.delete(approvalId);
        await updateApproval(':warning: ' + NOT_PENDING_CHAT_REFUSAL);
        return;
      }
      await refuse();
      return;
    }

    if (tracked !== undefined) tracked.deciding = true;
    // Buttons go first, so a second press has nothing to press.
    await updateApproval(`:white_check_mark: Approved by ${mention(userId)}. Running now.`);

    const presenter = this.newPresenter(web, channel, threadTs ?? targetTs ?? '');
    try {
      const decision = await this.decider.decide({
        approvalId,
        owner: clickerKey,
        approve: true,
        capabilities: SLACK_CAPABILITIES,
        channel: 'slack',
        onProgress: (line) => presenter.push(line),
      });
      await presenter.close();
      if (decision.kind !== 'ran') {
        // Its risk changed since the check above: refused, still pending, buttons back.
        if (tracked !== undefined) {
          tracked.deciding = false;
          if (targetTs !== undefined) await web.chat.update({ channel, ts: targetTs, ...tracked.rendered }).catch(() => undefined);
        }
        await refuse();
        return;
      }
      const result = decision.result;

      if (result.status === 'busy') {
        // The daemon refused before claiming, so the approval still stands:
        // put the buttons back.
        if (tracked !== undefined) {
          tracked.deciding = false;
          if (targetTs !== undefined) {
            await web.chat.update({ channel, ts: targetTs, ...tracked.rendered }).catch(() => undefined);
          }
        }
        await web.chat
          .postEphemeral({ channel, user: userId, text: `Busy: ${inlineText(result.reason)} Press Approve again when it finishes.` })
          .catch(() => undefined);
        return;
      }

      this.approvals.delete(approvalId);
      if (result.status === 'rejected') {
        // The store's own verdict: expired, already used, or not yours.
        await updateApproval(`:warning: ${inlineText(result.reason)}`);
        return;
      }
      await presenter.finish(renderSlackResult(result, userId));
    } catch (err) {
      this.approvals.delete(approvalId);
      await presenter.close();
      await this.reportUnexpected(presenter, err);
    } finally {
      this.presenters.delete(presenter);
    }
  }

  private async reportUnexpected(presenter: SlackProgress, err: unknown): Promise<void> {
    const reason = describeError(err);
    logger.error('Slack command handling threw', { reason });
    await presenter.finish({
      text: 'Vigyl: something went wrong',
      blocks: [section(`:warning: *Something went wrong*${NL}${codeBlock(reason, 1_000)}`)],
    });
  }
}
