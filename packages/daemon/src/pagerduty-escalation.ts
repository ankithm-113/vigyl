/**
 * PagerDuty escalation (Month 7 Day 2): page a person when self-heal gives up.
 *
 * Not the guide's version. That one called the REST incidents API with a user
 * API token and a From email, and put the raw command and the raw error in the
 * incident body. Here:
 *
 *   - Events API v2 with an integration routing key, the credential PagerDuty
 *     made for sending alerts. It can raise events on one service and nothing
 *     else, unlike a user token that can read and change the account.
 *   - The host is fixed. Nothing in config or a message can point it at
 *     another server; the only override is for tests and only accepts a
 *     loopback http URL.
 *   - dedup_key per server and command, so the same command failing again
 *     updates one incident instead of paging once per attempt.
 *   - The command and the error tail go through the logger's redaction before
 *     they leave, and are capped.
 *   - At most max_per_hour events an hour, a 10 s timeout, and every failure
 *     logged and swallowed: an unreachable PagerDuty must never break a command.
 *   - The routing key is never logged.
 */
import { createHash } from 'node:crypto';
import * as os from 'node:os';

import { logger, redactSecrets } from './logger';
import { isLoopbackHost } from './ws-server';

export const PAGERDUTY_EVENTS_URL = 'https://events.pagerduty.com/v2/enqueue';
export const PAGERDUTY_TIMEOUT_MS = 10_000;
export const SUMMARY_PREFIX = 'Vigyl could not fix: ';
export const MAX_SUMMARY_CHARS = 1024;
export const MAX_ERROR_TAIL_BYTES = 2048;
export const MAX_COMMAND_CHARS = 2048;

const HOUR_MS = 60 * 60 * 1000;

export interface GiveUpEvent {
  command: string;
  /** The output of the last run; its tail is sent. */
  lastError: string;
  attempts: number;
}

export type EscalationOutcome = 'sent' | 'rate_limited' | 'failed';

export interface PagerDutyEscalationOptions {
  routingKey: string;
  maxPerHour: number;
  serverId: () => string;
  hostname?: () => string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Tests only: a loopback http URL to post to instead. Anything else is ignored. */
  testEndpoint?: string;
}

/** 'vigyl-' + server id + '-' + the first 16 hex of sha256(command). */
export function dedupKey(serverId: string, command: string): string {
  return 'vigyl-' + serverId + '-' + createHash('sha256').update(command).digest('hex').slice(0, 16);
}

function redact(text: string): string {
  const out = redactSecrets(text);
  return typeof out === 'string' ? out : '';
}

/** The last bytes of `text`, at most `limit` bytes of UTF-8, without splitting a character. */
export function tailBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const chars = [...text];
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const size = Buffer.byteLength(chars[start - 1]!, 'utf8');
    if (bytes + size > limit) break;
    bytes += size;
    start--;
  }
  return chars.slice(start).join('');
}

function headChars(text: string, limit: number): string {
  const chars = [...text];
  return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

/** The one-line summary, also used for the Telegram and Slack alert lines. */
export function escalationSummary(command: string): string {
  const oneLine = redact(command).split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ');
  return headChars(SUMMARY_PREFIX + oneLine, MAX_SUMMARY_CHARS);
}

/** The Events API v2 trigger body. The routing key is the only secret in it. */
export function buildTrigger(
  event: GiveUpEvent,
  facts: { routingKey: string; serverId: string; hostname: string },
): Record<string, unknown> {
  return {
    routing_key: facts.routingKey,
    event_action: 'trigger',
    dedup_key: dedupKey(facts.serverId, event.command),
    payload: {
      summary: escalationSummary(event.command),
      source: headChars(facts.hostname, 255),
      severity: 'error',
      custom_details: {
        command: headChars(redact(event.command), MAX_COMMAND_CHARS),
        last_error_tail: tailBytes(redact(event.lastError), MAX_ERROR_TAIL_BYTES),
        attempts: event.attempts,
        server_id: facts.serverId,
      },
    },
  };
}

function endpointFor(testEndpoint: string | undefined): string {
  if (testEndpoint === undefined) return PAGERDUTY_EVENTS_URL;
  try {
    const url = new URL(testEndpoint);
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.toString();
  } catch {
    // Not a URL: fall through to the fixed host.
  }
  logger.warn('Ignoring a PagerDuty test endpoint that is not a loopback http URL');
  return PAGERDUTY_EVENTS_URL;
}

export class PagerDutyEscalation {
  private readonly sent: number[] = [];
  private readonly url: string;
  private readonly now: () => number;

  constructor(private readonly options: PagerDutyEscalationOptions) {
    this.url = endpointFor(options.testEndpoint);
    this.now = options.now ?? Date.now;
  }

  /** Where events go. Fixed in production. */
  get endpoint(): string {
    return this.url;
  }

  /** Send one trigger. Never throws. */
  async escalate(event: GiveUpEvent): Promise<EscalationOutcome> {
    const now = this.now();
    while (this.sent.length > 0 && now - this.sent[0]! >= HOUR_MS) this.sent.shift();
    if (this.sent.length >= this.options.maxPerHour) {
      logger.warn('PagerDuty escalation skipped: hourly limit reached', { maxPerHour: this.options.maxPerHour });
      return 'rate_limited';
    }
    this.sent.push(now);

    let key = '';
    try {
      const serverId = this.options.serverId();
      const body = buildTrigger(event, {
        routingKey: this.options.routingKey,
        serverId,
        hostname: (this.options.hostname ?? os.hostname)(),
      });
      key = String(body['dedup_key']);
      const response = await (this.options.fetch ?? fetch)(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? PAGERDUTY_TIMEOUT_MS),
        redirect: 'error',
      });
      // The body is not read into the log: an error reply can echo the request.
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 202 || (response.status >= 200 && response.status < 300)) {
        logger.info('PagerDuty escalation sent', { dedupKey: key, status: response.status });
        return 'sent';
      }
      logger.warn('PagerDuty refused the escalation', { dedupKey: key, status: response.status });
      return 'failed';
    } catch (err) {
      const reason = err instanceof Error ? err.name + ': ' + err.message : 'unknown';
      logger.warn('PagerDuty escalation failed', { dedupKey: key, reason: this.scrub(reason) });
      return 'failed';
    }
  }

  /** Belt and braces: the key is not in any message we log, but if it ever were, it goes. */
  private scrub(text: string): string {
    const routingKey = this.options.routingKey;
    return routingKey === '' ? text : text.split(routingKey).join('[REDACTED]');
  }
}
