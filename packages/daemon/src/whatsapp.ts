/**
 * WhatsApp (Month 14, feature 34): commands, approvals and alerts over the
 * WhatsApp Cloud API.
 *
 * A route on the webhook listener (webhook-server.ts), so webhooks.enabled
 * must be on and the listener must sit behind a public HTTPS URL, which Meta
 * requires. Off by default (whatsapp.enabled).
 *
 *   GET  /whatsapp/webhook   Meta's subscription handshake: hub.mode=subscribe
 *                            and hub.verify_token equal to WHATSAPP_VERIFY_TOKEN
 *                            (compared in constant time) echo hub.challenge.
 *   POST /whatsapp/webhook   message events. X-Hub-Signature-256 must be the
 *                            HMAC-SHA256 of the raw body with WHATSAPP_APP_SECRET,
 *                            compared in constant time, before anything is
 *                            parsed. A body that fails gets 401 and is never
 *                            logged.
 *
 * Who may use it: only numbers in whatsapp.allowed_numbers (E.164). A message
 * from anyone else gets no reply at all, as in slack.ts: a reply would say the
 * number is listening. A text message is a request through the normal command
 * path (daemon.handleCommand), filed under the owner whatsapp:<number>.
 *
 * Approvals are interactive reply buttons whose ids carry the approval id.
 * WhatsApp has no biometric check, so by the channel rule it may approve only
 * write-risk requests: a destructive one is shown with Deny only and the words
 * "approve it in the Vigyl app". channels.chat_destructive_approval (an
 * explicit Enterprise policy, off by default) lifts that. The risk is decided
 * again when Approve is pressed, an approval this process did not show (after
 * a restart) is never approved from here, and the daemon's ApprovalStore
 * checks the owner, expiry and single use once more.
 *
 * Outbound messages go to the Graph API /<phone-number-id>/messages with
 * WHATSAPP_TOKEN, which comes from .env only. Meta allows free-form messages
 * only within 24 hours of the person's last message (the customer-service
 * window); an alert outside it is sent as the configured template
 * (whatsapp.alert_template, one body parameter) or not at all.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type * as http from 'node:http';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import { summarizeResult } from './dashboard-terminal';
import { logger, redactSecrets } from './logger';
import type { ProgressReporter } from './self-heal';
import { readWebhookBody, type RawWebhookRoute } from './webhook-server';

const NL = String.fromCharCode(10);
const ELLIPSIS = String.fromCharCode(0x2026);

export const WHATSAPP_PATH = '/whatsapp/webhook';
export const WHATSAPP_SIGNATURE_HEADER = 'x-hub-signature-256';
/** The Graph API version used for sending. Meta retires a version about two years after its release. */
export const WHATSAPP_GRAPH_BASE = 'https://graph.facebook.com/v23.0';
export const MAX_WHATSAPP_BODY_BYTES = 256 * 1024;
/** Meta's customer-service window: free-form messages only this long after the person's last message. */
export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A message older than this (a redelivery after an outage) is not run as a command. */
export const MAX_INBOUND_AGE_SECONDS = 600;
export const MAX_WHATSAPP_TEXT = 4096;
export const MAX_WHATSAPP_COMMAND_CHARS = 2000;
const MAX_INTERACTIVE_BODY = 1024;
const MAX_TEMPLATE_PARAMETER = 900;
const DEFAULT_ALERTS_PER_HOUR = 10;
const ALERT_WINDOW_MS = 60 * 60 * 1000;
const MESSAGE_ID_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SEEN_MESSAGES = 10_000;
const SEND_TIMEOUT_MS = 10_000;
/** setTimeout's largest delay. */
const MAX_TIMER_MS = 2_147_483_647;

export const DESTRUCTIVE_WHATSAPP_NOTICE =
  'This request is destructive, and WhatsApp cannot approve destructive requests: approve it in the Vigyl app.';
export const STALE_APPROVAL_NOTICE = 'That approval is no longer open here. Send the request again.';

const APPROVE_PREFIX = 'vigyl-approve:';
const DENY_PREFIX = 'vigyl-deny:';
const APPROVAL_ID = new RegExp('^[A-Za-z0-9_-]{1,128}$');
const E164 = new RegExp('^[+][1-9][0-9]{7,14}$');
const SIGNATURE = new RegExp('^sha256=([0-9a-fA-F]{64})$');
const CHALLENGE = new RegExp('^[A-Za-z0-9_.-]{1,128}$');
const PHONE_NUMBER_ID = new RegExp('^[0-9]{5,32}$');
const TEMPLATE_NAME = new RegExp('^[a-z0-9_]{1,512}$');
const TEMPLATE_LANGUAGE = new RegExp('^[a-z]{2,3}([_-][A-Za-z0-9]{2,8})?$');

export type ApprovalRisk = 'write' | 'destructive';

/** The owner key a number's commands, history and approvals are filed under. */
export function whatsappOwner(number: string): string {
  return 'whatsapp:' + number;
}

export function isE164(value: string): boolean {
  return E164.test(value);
}

export function isWhatsappPhoneNumberId(value: string): boolean {
  return PHONE_NUMBER_ID.test(value);
}

export function isWhatsappTemplateName(value: string): boolean {
  return TEMPLATE_NAME.test(value);
}

export function isWhatsappTemplateLanguage(value: string): boolean {
  return TEMPLATE_LANGUAGE.test(value);
}

/** WhatsApp sends "15551234567"; the allow-list holds "+15551234567". Undefined unless it is E.164. */
export function normalizeWhatsappNumber(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const candidate = trimmed.startsWith('+') ? trimmed : '+' + trimmed;
  return E164.test(candidate) ? candidate : undefined;
}

/** X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body with the app secret>, in constant time. */
export function verifyWhatsappSignature(appSecret: string, rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== 'string' || appSecret === '') return false;
  const match = SIGNATURE.exec(header.trim());
  if (match === null || match[1] === undefined) return false;
  const given = Buffer.from(match[1].toLowerCase(), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * A shared secret against what was sent. Both sides are hashed first, so
 * timingSafeEqual always compares 32 bytes and the time taken says nothing
 * about the length or a common prefix.
 */
export function secretMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || given === '' || expected === '') return false;
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** Meta's GET handshake. The challenge is echoed only when it is short and plain, so nothing else is reflected. */
export function verifyWhatsappHandshake(query: URLSearchParams, verifyToken: string): { status: number; body: string } {
  const tokenOk = secretMatches(verifyToken, query.get('hub.verify_token') ?? '');
  const challenge = query.get('hub.challenge');
  if (query.get('hub.mode') !== 'subscribe' || !tokenOk || challenge === null || !CHALLENGE.test(challenge)) {
    return { status: 403, body: 'Forbidden' };
  }
  return { status: 200, body: challenge };
}

export type WhatsappInbound =
  | { kind: 'text'; id: string; from: string; timestamp: number; text: string }
  | { kind: 'button'; id: string; from: string; timestamp: number; buttonId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function list(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

/**
 * The text messages and button replies in a verified webhook body, for this
 * phone number id only. Statuses, media and anything malformed are skipped.
 */
export function parseWhatsappWebhook(body: unknown, phoneNumberId: string): WhatsappInbound[] {
  const out: WhatsappInbound[] = [];
  if (!isRecord(body) || body['object'] !== 'whatsapp_business_account') return out;
  for (const entry of list(body['entry'], 20)) {
    if (!isRecord(entry)) continue;
    for (const change of list(entry['changes'], 20)) {
      if (!isRecord(change) || change['field'] !== 'messages' || !isRecord(change['value'])) continue;
      const value = change['value'];
      const metadata = value['metadata'];
      if (!isRecord(metadata) || metadata['phone_number_id'] !== phoneNumberId) continue;
      for (const message of list(value['messages'], 50)) {
        if (!isRecord(message)) continue;
        const from = normalizeWhatsappNumber(message['from']);
        const rawId = message['id'];
        const id = typeof rawId === 'string' && rawId !== '' && rawId.length <= 256 ? rawId : undefined;
        const timestamp = Number(message['timestamp']);
        if (from === undefined || id === undefined || !Number.isFinite(timestamp)) continue;
        const text = message['text'];
        const interactive = message['interactive'];
        if (message['type'] === 'text' && isRecord(text) && typeof text['body'] === 'string') {
          out.push({ kind: 'text', id, from, timestamp, text: text['body'] });
        } else if (
          message['type'] === 'interactive' &&
          isRecord(interactive) &&
          interactive['type'] === 'button_reply' &&
          isRecord(interactive['button_reply']) &&
          typeof interactive['button_reply']['id'] === 'string'
        ) {
          out.push({ kind: 'button', id, from, timestamp, buttonId: interactive['button_reply']['id'] });
        }
      }
    }
  }
  return out;
}

export function approvalButtonId(action: 'approve' | 'deny', approvalId: string): string {
  return (action === 'approve' ? APPROVE_PREFIX : DENY_PREFIX) + approvalId;
}

export function parseApprovalButton(raw: string): { action: 'approve' | 'deny'; approvalId: string } | undefined {
  const action = raw.startsWith(APPROVE_PREFIX) ? 'approve' : raw.startsWith(DENY_PREFIX) ? 'deny' : undefined;
  if (action === undefined) return undefined;
  const approvalId = raw.slice(action === 'approve' ? APPROVE_PREFIX.length : DENY_PREFIX.length);
  return APPROVAL_ID.test(approvalId) ? { action, approvalId } : undefined;
}

/** Command words that delete, kill or overwrite: a backstop when the daemon gives no risk. */
const DESTRUCTIVE_WORDS: ReadonlySet<string> = new Set([
  'rm', 'rmdir', 'del', 'erase', 'unlink', 'shred', 'truncate', 'mkfs', 'dd', 'format', 'kill', 'pkill', 'killall',
  'taskkill', 'shutdown', 'reboot', 'halt', 'poweroff', 'drop', 'delete', 'destroy', 'prune', 'purge', 'wipe',
  'uninstall', 'rollback', 'terminate', 'remove-item', 'stop-process',
]);

function commandWords(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const ch of text.toLowerCase()) {
    const keep = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '_' || ch === '.' || ch === '/';
    if (keep) current += ch;
    else {
      if (current !== '') out.push(current);
      current = '';
    }
  }
  if (current !== '') out.push(current);
  return out.map((word) => word.slice(word.lastIndexOf('/') + 1)).flatMap((word) => [word, ...word.split('_')]);
}

/** The risk this file assumes without the daemon's word: destructive when flagged or when a delete-like word appears. */
export function fallbackRisk(result: Pick<ApprovalRequiredResult, 'command' | 'isDestructive'>): ApprovalRisk {
  if (result.isDestructive) return 'destructive';
  return commandWords(result.command).some((word) => DESTRUCTIVE_WORDS.has(word)) ? 'destructive' : 'write';
}

/** Whether a channel without biometrics may approve this risk. */
export function whatsappMayApprove(risk: ApprovalRisk, chatDestructiveApproval: boolean): boolean {
  return risk === 'write' || chatDestructiveApproval;
}

/**
 * Plain text for WhatsApp: secrets redacted, control bytes and bidi overrides
 * dropped (newlines kept), capped on a code point boundary.
 */
export function whatsappText(raw: string, limit: number = MAX_WHATSAPP_TEXT): string {
  const redacted = String(redactSecrets(String(raw)));
  let out = '';
  for (const char of redacted) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 10) out += char;
    else if (code === 9 || code === 13) out += ' ';
    else if (code < 32 || (code >= 127 && code < 160)) continue;
    else if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    else out += char;
  }
  out = out.trim();
  if (out.length <= limit) return out;
  let clipped = '';
  for (const point of out) {
    if (clipped.length + point.length > limit - 1) break;
    clipped += point;
  }
  return clipped + ELLIPSIS;
}

function oneLine(raw: string, limit: number): string {
  return whatsappText(raw.split(NL).join(' '), limit);
}

/** The tail of command output, in a monospace block. */
function outputBlock(output: string | undefined, limit: number): string {
  if (output === undefined || output.trim() === '') return '';
  let text = output.trim();
  if (text.length > limit) text = ELLIPSIS + text.slice(text.length - limit);
  return NL + NL + '```' + NL + text.split('```').join("'''") + NL + '```';
}

/** A finished command as one WhatsApp message. */
export function formatWhatsappResult(result: CommandResult): string {
  const s = summarizeResult(result);
  let text: string;
  switch (s.status) {
    case 'completed':
      text = 'Done: ' + (s.command ?? '') + outputBlock(s.output, 3000);
      break;
    case 'failed':
      text =
        'Failed (exit ' + String(s.exitCode ?? '?') + '): ' + (s.command ?? '') +
        (s.message === undefined ? '' : NL + s.message) + outputBlock(s.output, 2500);
      break;
    case 'tool_result':
      text = (s.isError === true ? 'Tool error: ' : 'Tool: ') + (s.tool ?? '') + outputBlock(s.output, 3000);
      break;
    case 'rejected':
      text = 'Refused: ' + (s.reason ?? 'not allowed');
      break;
    case 'busy':
      text = s.reason ?? 'Busy. Try again shortly.';
      break;
    case 'limit_reached':
      text = s.message ?? 'The plan limit is reached.';
      break;
    case 'approval_required':
      text = 'Waiting for approval.';
      break;
    case 'error':
    default:
      text = 'Something went wrong: ' + (s.reason ?? 'unknown error');
  }
  return whatsappText(text);
}

export interface WhatsappButton {
  id: string;
  title: string;
}

/**
 * The approval message: what would run and why it asks. Approve is offered
 * only when this channel may approve the risk; otherwise Deny alone, with the
 * pointer to the app.
 */
export function whatsappApprovalPrompt(
  result: ApprovalRequiredResult,
  risk: ApprovalRisk,
  chatDestructiveApproval: boolean,
): { text: string; buttons: WhatsappButton[]; canApprove: boolean } {
  const canApprove = whatsappMayApprove(risk, chatDestructiveApproval);
  const lines = [
    'Approval needed' + (risk === 'destructive' ? ' (destructive)' : ''),
    oneLine(result.description, 300),
    'Runs: ' + oneLine(result.command, 300),
  ];
  if (result.reasons.length > 0) lines.push('Why: ' + oneLine(result.reasons.slice(0, 3).join('; '), 200));
  if (!canApprove) lines.push(DESTRUCTIVE_WHATSAPP_NOTICE);
  const buttons: WhatsappButton[] = [];
  if (canApprove) buttons.push({ id: approvalButtonId('approve', result.approvalId), title: 'Approve' });
  buttons.push({ id: approvalButtonId('deny', result.approvalId), title: 'Deny' });
  return { text: whatsappText(lines.join(NL), MAX_INTERACTIVE_BODY), buttons, canApprove };
}

/** The three daemon calls WhatsApp needs. VigylDaemon has them; tests fake them. */
export interface WhatsappCommands {
  handleCommand(text: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  approve(approvalId: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  deny(approvalId: string, options: { owner: string }): boolean;
}

export interface WhatsappIncomingCommand {
  channel: 'whatsapp';
  owner: string;
  /** E.164. */
  from: string;
  text: string;
}

export interface WhatsappTarget {
  /** E.164. */
  number: string;
}

export interface WhatsappFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export type WhatsappFetch = (url: string, init: WhatsappFetchInit) => Promise<{ ok: boolean; status: number }>;

export interface WhatsappChannelOptions {
  daemon: WhatsappCommands;
  phoneNumberId: string;
  /** E.164 numbers allowed to command. Empty means nobody. */
  allowedNumbers: readonly string[];
  /** WHATSAPP_TOKEN: a system user's access token with whatsapp_business_messaging. */
  token: string;
  /** WHATSAPP_APP_SECRET: the Meta app's secret, for X-Hub-Signature-256. */
  appSecret: string;
  /** WHATSAPP_VERIFY_TOKEN: chosen by the operator, typed into Meta's webhook setup. */
  verifyToken: string;
  /** An approved template with one body parameter, for alerts outside the 24-hour window. '' sends none. */
  alertTemplate?: string;
  alertTemplateLanguage?: string;
  /** channels.chat_destructive_approval. */
  chatDestructiveApproval?: boolean;
  /** The daemon's own risk for a pending approval, when it has one (the channel registry). */
  approvalRisk?: (approvalId: string) => ApprovalRisk | undefined;
  maxAlertsPerHour?: number;
  fetch?: WhatsappFetch;
  graphBase?: string;
  /** Clock in ms, for tests. */
  now?: () => number;
}

interface PendingWhatsappApproval {
  approvalId: string;
  number: string;
  risk: ApprovalRisk;
  command: string;
  isDestructive: boolean;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

export interface WhatsappHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface WhatsappHttpResponse {
  status: number;
  contentType: 'text/plain' | 'application/json';
  body: string;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const defaultFetch: WhatsappFetch = async (url, init) => {
  const response = await fetch(url, init);
  // The body is not needed and may hold details of the account; drain it unread.
  await response.arrayBuffer().catch(() => undefined);
  return { ok: response.ok, status: response.status };
};

export class WhatsappChannel {
  readonly id = 'whatsapp';
  readonly capabilities = { buttons: true, threads: false, biometric: false } as const;
  private readonly allowed: ReadonlySet<string>;
  private readonly pending = new Map<string, PendingWhatsappApproval>();
  /** Message id -> when it may be forgotten: Meta redelivers until it sees a 200. */
  private readonly seen = new Map<string, number>();
  /** Number -> the time of its last message, for the 24-hour window. */
  private readonly lastInbound = new Map<string, number>();
  private readonly alertTimes = new Map<string, number[]>();
  private readonly inflight = new Set<Promise<void>>();
  private commandHandler: ((command: WhatsappIncomingCommand) => void) | undefined;
  private running = false;
  private readonly now: () => number;
  private readonly fetcher: WhatsappFetch;
  private readonly graphBase: string;

  constructor(private readonly options: WhatsappChannelOptions) {
    if (!isWhatsappPhoneNumberId(options.phoneNumberId)) throw new Error('whatsapp.phone_number_id must be the numeric phone number id from Meta');
    const allowed = new Set<string>();
    for (const raw of options.allowedNumbers) {
      const number = normalizeWhatsappNumber(raw);
      if (number === undefined || !raw.trim().startsWith('+')) throw new Error('"' + raw + '" is not an E.164 number (+ and 8 to 15 digits)');
      allowed.add(number);
    }
    this.allowed = allowed;
    this.now = options.now ?? Date.now;
    this.fetcher = options.fetch ?? defaultFetch;
    this.graphBase = options.graphBase ?? WHATSAPP_GRAPH_BASE;
  }

  async start(): Promise<void> {
    this.running = true;
    logger.info('WhatsApp channel started', { allowedNumbers: this.allowed.size });
  }

  /** Stop answering; every approval shown here resolves false (the daemon's own expiry still applies). */
  async stop(): Promise<void> {
    this.running = false;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    this.pending.clear();
    await Promise.allSettled([...this.inflight]);
  }

  /** Take incoming commands instead of running them here (the channel registry). */
  onCommand(callback: (command: WhatsappIncomingCommand) => void): void {
    this.commandHandler = callback;
  }

  /** The listener route: GET and POST on /whatsapp/webhook. */
  route(): RawWebhookRoute {
    return {
      matches: (pathname) => pathname === WHATSAPP_PATH,
      handle: async (req, res) => {
        const method = req.method ?? 'GET';
        let body: Buffer = Buffer.alloc(0);
        if (method === 'POST') {
          const read = await readWebhookBody(req, MAX_WHATSAPP_BODY_BYTES);
          if (!read.ok) {
            writeResponse(res, { status: read.status, contentType: 'application/json', body: JSON.stringify({ error: 'body', message: read.message }) });
            return;
          }
          body = read.body;
        } else {
          req.resume();
        }
        writeResponse(res, await this.handleHttp({ method, url: req.url ?? '/', headers: req.headers, body }));
      },
    };
  }

  /** One request to /whatsapp/webhook. Answers at once; commands run after. */
  async handleHttp(request: WhatsappHttpRequest): Promise<WhatsappHttpResponse> {
    if (request.method === 'GET') {
      let query: URLSearchParams;
      try {
        query = new URL(request.url, 'http://whatsapp.invalid').searchParams;
      } catch {
        return { status: 400, contentType: 'text/plain', body: 'Bad request' };
      }
      const answer = verifyWhatsappHandshake(query, this.options.verifyToken);
      logger.info(answer.status === 200 ? 'WhatsApp webhook verified by Meta' : 'WhatsApp webhook handshake refused');
      return { status: answer.status, contentType: 'text/plain', body: answer.body };
    }
    if (request.method !== 'POST') {
      return { status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method' }) };
    }
    if (!verifyWhatsappSignature(this.options.appSecret, request.body, headerValue(request.headers[WHATSAPP_SIGNATURE_HEADER]))) {
      logger.warn('WhatsApp webhook refused: signature missing or wrong');
      return { status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized' }) };
    }
    if (!this.running) return { status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'not_running' }) };
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body.toString('utf8'));
    } catch {
      return { status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'json' }) };
    }
    for (const message of parseWhatsappWebhook(parsed, this.options.phoneNumberId)) this.accept(message);
    return { status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok' }) };
  }

  /** Wait for the commands and replies already started (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((err: unknown) => {
      logger.warn('WhatsApp message handling failed', { reason: err instanceof Error ? err.message : String(err) });
    });
    this.inflight.add(tracked);
    void tracked.finally(() => this.inflight.delete(tracked));
  }

  private accept(message: WhatsappInbound): void {
    const now = this.now();
    for (const [id, until] of this.seen) if (until < now) this.seen.delete(id);
    if (this.seen.has(message.id)) return;
    if (this.seen.size >= MAX_SEEN_MESSAGES) {
      logger.warn('WhatsApp message id cache is full; dropping a message rather than risk running it twice');
      return;
    }
    this.seen.set(message.id, now + MESSAGE_ID_TTL_MS);
    if (!this.allowed.has(message.from)) {
      // No reply, and the number is not logged: silence says nothing about this bot.
      logger.info('WhatsApp message from a number not on the allow-list ignored');
      return;
    }
    const sentAt = Math.min(now, message.timestamp * 1000);
    this.lastInbound.set(message.from, Math.max(this.lastInbound.get(message.from) ?? 0, sentAt));
    if (now / 1000 - message.timestamp > MAX_INBOUND_AGE_SECONDS) {
      logger.info('WhatsApp message too old to act on ignored', { ageSeconds: Math.round(now / 1000 - message.timestamp) });
      return;
    }
    if (message.kind === 'text') this.track(this.onText(message.from, message.text));
    else this.track(this.onButton(message.from, message.buttonId));
  }

  private async onText(number: string, raw: string): Promise<void> {
    const text = raw.split(NL).join(' ').trim();
    if (text === '' || text.length > MAX_WHATSAPP_COMMAND_CHARS) {
      await this.sendText(number, 'Send one request, up to ' + MAX_WHATSAPP_COMMAND_CHARS + ' characters.');
      return;
    }
    const owner = whatsappOwner(number);
    if (this.commandHandler !== undefined) {
      this.commandHandler({ channel: 'whatsapp', owner, from: number, text });
      return;
    }
    const result = await this.options.daemon.handleCommand(text, () => undefined, { owner });
    await this.sendResult({ number }, result);
  }

  /** Show a result. An approval is shown with buttons and settles on its own. */
  async sendResult(target: WhatsappTarget, result: CommandResult): Promise<void> {
    if (result.status === 'approval_required') {
      void this.requestApproval(target, result);
      return;
    }
    await this.sendText(target.number, formatWhatsappResult(result));
  }

  private riskOf(result: Pick<ApprovalRequiredResult, 'approvalId' | 'command' | 'isDestructive'>): ApprovalRisk {
    const fromDaemon = this.options.approvalRisk?.(result.approvalId);
    if (fromDaemon === 'destructive' || fallbackRisk(result) === 'destructive') return 'destructive';
    return 'write';
  }

  /**
   * Ask for approval with reply buttons. Resolves true when it is approved
   * here and ran, false when it is denied, expires or this channel stops.
   */
  requestApproval(target: WhatsappTarget, result: ApprovalRequiredResult): Promise<boolean> {
    const number = normalizeWhatsappNumber(target.number);
    if (number === undefined || !this.allowed.has(number) || !APPROVAL_ID.test(result.approvalId)) return Promise.resolve(false);
    const risk = this.riskOf(result);
    const prompt = whatsappApprovalPrompt(result, risk, this.options.chatDestructiveApproval === true);
    const previous = this.pending.get(result.approvalId);
    if (previous !== undefined) this.settle(result.approvalId, false);
    return new Promise<boolean>((resolve) => {
      // Not unref'd: this promise settles through it when nobody answers.
      const timer = setTimeout(() => this.settle(result.approvalId, false), Math.min(MAX_TIMER_MS, Math.max(0, result.expiresAt - this.now())));
      this.pending.set(result.approvalId, {
        approvalId: result.approvalId,
        number,
        risk,
        command: result.command,
        isDestructive: result.isDestructive,
        resolve,
        timer,
      });
      this.track(
        this.sendButtons(number, prompt.text, prompt.buttons).then((sent) => {
          if (!sent) logger.warn('WhatsApp approval could not be shown; it stays pending until it expires', { approvalId: result.approvalId });
        }),
      );
    });
  }

  private settle(approvalId: string, approved: boolean): void {
    const entry = this.pending.get(approvalId);
    if (entry === undefined) return;
    this.pending.delete(approvalId);
    clearTimeout(entry.timer);
    entry.resolve(approved);
  }

  private async onButton(number: string, buttonId: string): Promise<void> {
    const parsed = parseApprovalButton(buttonId);
    if (parsed === undefined) return;
    const owner = whatsappOwner(number);
    const entry = this.pending.get(parsed.approvalId);
    if (parsed.action === 'deny') {
      // Denying is always safe; the daemon checks the owner.
      const denied = this.options.daemon.deny(parsed.approvalId, { owner });
      if (entry !== undefined && entry.number === number) this.settle(parsed.approvalId, false);
      await this.sendText(number, denied ? 'Denied. Nothing ran.' : STALE_APPROVAL_NOTICE);
      return;
    }
    // Approve: only an approval shown to this number by this process, so its risk is known.
    if (entry === undefined || entry.number !== number) {
      logger.warn('WhatsApp approve refused: not an approval shown to this number', { approvalId: parsed.approvalId });
      await this.sendText(number, STALE_APPROVAL_NOTICE);
      return;
    }
    const risk: ApprovalRisk = entry.risk === 'destructive' ? 'destructive' : this.riskOf(entry);
    if (!whatsappMayApprove(risk, this.options.chatDestructiveApproval === true)) {
      // Not consumed: it can still be denied, or approved in the app.
      logger.warn('WhatsApp approval of a destructive request refused', { approvalId: parsed.approvalId });
      await this.sendText(number, DESTRUCTIVE_WHATSAPP_NOTICE);
      return;
    }
    const result = await this.options.daemon.approve(parsed.approvalId, () => undefined, { owner });
    this.settle(parsed.approvalId, result.status !== 'rejected');
    await this.sendResult({ number }, result);
  }

  /** Whether a free-form message may go to this number now (Meta's 24-hour window). */
  inServiceWindow(number: string): boolean {
    const last = this.lastInbound.get(number);
    return last !== undefined && this.now() - last < WHATSAPP_SERVICE_WINDOW_MS;
  }

  /**
   * An alert to every allowed number: free-form inside the 24-hour window,
   * the configured template outside it, nothing when there is no template.
   * At most maxAlertsPerHour per number. Returns how many were sent.
   */
  async sendAlert(text: string): Promise<number> {
    if (!this.running) return 0;
    const now = this.now();
    const limit = this.options.maxAlertsPerHour ?? DEFAULT_ALERTS_PER_HOUR;
    const template = this.options.alertTemplate ?? '';
    let sent = 0;
    for (const number of this.allowed) {
      const recent = (this.alertTimes.get(number) ?? []).filter((at) => now - at < ALERT_WINDOW_MS);
      if (recent.length >= limit) {
        this.alertTimes.set(number, recent);
        continue;
      }
      let ok: boolean;
      if (this.inServiceWindow(number)) ok = await this.sendText(number, 'Vigyl alert: ' + text);
      else if (template !== '') ok = await this.sendTemplate(number, template, oneLine(text, MAX_TEMPLATE_PARAMETER));
      else {
        logger.info('WhatsApp alert not sent: outside the 24-hour window and no whatsapp.alert_template');
        continue;
      }
      if (ok) {
        recent.push(now);
        sent += 1;
      }
      this.alertTimes.set(number, recent);
    }
    return sent;
  }

  async sendText(number: string, text: string): Promise<boolean> {
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: number.slice(1),
      type: 'text',
      text: { preview_url: false, body: whatsappText(text) },
    });
  }

  private async sendButtons(number: string, text: string, buttons: readonly WhatsappButton[]): Promise<boolean> {
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: number.slice(1),
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: whatsappText(text, MAX_INTERACTIVE_BODY) },
        action: { buttons: buttons.slice(0, 3).map((button) => ({ type: 'reply', reply: { id: button.id, title: button.title.slice(0, 20) } })) },
      },
    });
  }

  private async sendTemplate(number: string, name: string, parameter: string): Promise<boolean> {
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: number.slice(1),
      type: 'template',
      template: {
        name,
        language: { code: this.options.alertTemplateLanguage ?? 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: parameter === '' ? 'alert' : parameter }] }],
      },
    });
  }

  /** POST to the Graph API. Failures are logged with the status only: never the token or the text. */
  private async post(payload: Record<string, unknown>): Promise<boolean> {
    if (this.options.token === '') {
      logger.warn('WhatsApp message not sent: WHATSAPP_TOKEN is not set');
      return false;
    }
    const controller = new AbortController();
    // Cleared below; not unref'd, since the request waits on it.
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const response = await this.fetcher(this.graphBase + '/' + this.options.phoneNumberId + '/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.options.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) logger.warn('WhatsApp send failed', { status: response.status, type: String(payload['type']) });
      return response.ok;
    } catch (err) {
      logger.warn('WhatsApp send failed', { reason: err instanceof Error ? err.name : 'error', type: String(payload['type']) });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

function writeResponse(res: http.ServerResponse, response: WhatsappHttpResponse): void {
  if (res.headersSent) return;
  res.writeHead(response.status, {
    'Content-Type': response.contentType + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(response.body);
}

/** What run.ts passes: the `whatsapp` and `channels` config blocks, mapped. */
export interface WhatsappConfigInput {
  enabled: boolean;
  phone_number_id: string;
  allowed_numbers: readonly string[];
  alert_template: string;
  alert_template_language: string;
  max_alerts_per_hour: number;
  token: string;
  app_secret: string;
  verify_token: string;
}

export function whatsappOptionsFromConfig(
  whatsapp: WhatsappConfigInput,
  daemon: WhatsappCommands,
  channels: { chat_destructive_approval: boolean } | undefined,
): WhatsappChannelOptions {
  return {
    daemon,
    phoneNumberId: whatsapp.phone_number_id,
    allowedNumbers: whatsapp.allowed_numbers,
    token: whatsapp.token,
    appSecret: whatsapp.app_secret,
    verifyToken: whatsapp.verify_token,
    alertTemplate: whatsapp.alert_template,
    alertTemplateLanguage: whatsapp.alert_template_language,
    maxAlertsPerHour: whatsapp.max_alerts_per_hour,
    chatDestructiveApproval: channels?.chat_destructive_approval === true,
  };
}
