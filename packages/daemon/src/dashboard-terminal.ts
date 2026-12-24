/**
 * The local dashboard's terminal: type a request, watch it run, approve it.
 *
 * The Month 6 guide put this on https://vigyl.dev talking to the daemon over a
 * LAN WebSocket. That version authenticated with a licence-key FORMAT check,
 * let the page send `approved: true` after window.confirm (skipping the gate),
 * matched Origin with startsWith (https://vigyl.dev.evil.com passed), and
 * pointed an https page at ws:// on the LAN, which browsers block anyway.
 * This is the local dashboard instead, and keeps every rule the rest of it has:
 *
 *   - loopback only, the Host check, the token-to-cookie login (dashboard.ts).
 *   - every POST also needs: Content-Type application/json, an Origin that is
 *     EXACTLY http://127.0.0.1:<port> or http://localhost:<port> (missing is a
 *     refusal), and the session's own CSRF token in X-Vigyl-CSRF, compared in
 *     constant time. Bodies over 8 KB are refused before they are parsed.
 *   - the browser never says "approved". An approval exists only as an id the
 *     daemon's ApprovalStore issued, and claiming it goes through
 *     daemon.approve with the session's owner, so the store's owner, expiry
 *     and single-use checks decide, and its wording is what the page shows.
 *   - commands go through daemon.handleCommand: the free tier, history, the
 *     command policy and the self-heal loop are the same as from Telegram.
 *   - output reaches the page redacted and stripped of terminal escapes, and
 *     the page writes it with textContent only.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import type * as http from 'http';
import type { CommandResult } from './daemon';
import { logger } from './logger';
import type { ProgressReporter } from './self-heal';
import {
  TERMINAL_SECURITY_HEADERS,
  TERMINAL_SIGNED_IN_SECURITY_HEADERS,
  escapeHtml,
  renderableOutput,
  signedInBar,
  type SignedInViewer,
} from './dashboard-shared';

/** The three daemon calls the terminal needs. VigylDaemon has them; tests fake them. */
export interface TerminalCommands {
  handleCommand(text: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  approve(approvalId: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  deny(approvalId: string, options: { owner: string }): boolean;
}

/** What the server has already established about this request. */
export interface TerminalRequestContext {
  sessionId: string;
  csrfToken: string;
  /** The exact Origin values accepted on a POST. */
  origins: readonly string[];
  /**
   * Whose commands, approvals and history these are: `dashboard:local` for
   * the token-file login, `saml:<email>` for a SAML sign-in. The approval
   * store checks it, so one user cannot approve or deny another's request.
   */
  owner: string;
  /** Set for a SAML sign-in: the page shows who and a Sign out form. */
  viewer?: SignedInViewer;
}

/**
 * Month 16: records what one browser session's terminal showed (recordings.ts
 * RecordingStore.beginTerminal). Everything written is already cleaned; the
 * recorder redacts again before the disk.
 */
export interface TerminalSessionRecorder {
  open(owner: string): TerminalSessionRecording | undefined;
}

export interface TerminalSessionRecording {
  readonly id: string;
  write(text: string): void;
  finish(): void;
}

export interface TerminalOptions {
  /** Commands and approvals per session per minute. */
  commandsPerMinute?: number;
  /** Month 16: record each browser session's terminal (recordings.terminal). */
  recorder?: TerminalSessionRecorder;
  /** Clock, for tests. */
  now?: () => number;
}

export const TERMINAL_PATHS = {
  page: '/terminal',
  script: '/terminal.js',
  command: '/api/terminal/command',
  approve: '/api/terminal/approve',
  deny: '/api/terminal/deny',
  events: '/api/terminal/events',
} as const;

export const CSRF_HEADER = 'x-vigyl-csrf';
export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_COMMAND_CHARS = 2000;
/** A finished stream is kept this long, so a late subscriber still gets the result. */
export const STREAM_RETENTION_MS = 2 * 60 * 1000;
const DEFAULT_COMMANDS_PER_MINUTE = 20;
const RATE_WINDOW_MS = 60_000;
const MAX_STREAMS = 20;
const MAX_SUBSCRIBERS = 8;
const MAX_EVENTS_PER_STREAM = 2000;
const PROGRESS_LINE_BYTES = 4 * 1024;
const RESULT_OUTPUT_BYTES = 32 * 1024;
const TEXT_FIELD_BYTES = 4 * 1024;
const APPROVAL_ID_PATTERN = new RegExp('^[A-Za-z0-9-]{1,64}$');
const STREAM_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]{16,64}$');

const NL = String.fromCharCode(10);

/** What one `result` event carries. Every string in it is redacted and stripped. */
export interface TerminalResult {
  status: CommandResult['status'];
  command?: string;
  description?: string;
  exitCode?: number;
  attempts?: number;
  commandId?: string;
  /** Month 16: the session recording of the run, when recordings are on. */
  recordingId?: string;
  output?: string;
  outputTruncated?: boolean;
  reason?: string;
  message?: string;
  tool?: string;
  isError?: boolean;
  upgradeUrl?: string;
  approval?: {
    id: string;
    command: string;
    description: string;
    reasons: string[];
    expiresAt: number;
    isDestructive: boolean;
  };
}

function clean(text: unknown, maxBytes = TEXT_FIELD_BYTES): string {
  return renderableOutput(String(text ?? ''), maxBytes).text;
}

/** The result as the page may see it: nothing raw, output capped to its tail. */
export function summarizeResult(result: CommandResult): TerminalResult {
  switch (result.status) {
    case 'completed':
    case 'failed': {
      const output = renderableOutput(result.output, RESULT_OUTPUT_BYTES);
      return {
        status: result.status,
        command: clean(result.command),
        description: clean(result.description),
        exitCode: result.exitCode,
        attempts: result.attempts,
        ...(result.commandId === undefined ? {} : { commandId: result.commandId }),
        ...(result.recordingId === undefined ? {} : { recordingId: result.recordingId }),
        ...(result.status === 'failed' && result.message !== undefined ? { message: clean(result.message) } : {}),
        ...(result.status === 'failed' ? { reason: clean(result.reason) } : {}),
        output: output.text,
        outputTruncated: output.truncated,
      };
    }
    case 'approval_required':
      return {
        status: 'approval_required',
        command: clean(result.command),
        description: clean(result.description),
        approval: {
          id: result.approvalId,
          command: clean(result.command),
          description: clean(result.description),
          reasons: result.reasons.map((reason) => clean(reason)),
          expiresAt: result.expiresAt,
          isDestructive: result.isDestructive,
        },
      };
    case 'tool_result': {
      const output = renderableOutput(result.text, RESULT_OUTPUT_BYTES);
      return {
        status: 'tool_result',
        tool: clean(result.tool),
        description: clean(result.description),
        output: output.text,
        outputTruncated: output.truncated,
        isError: result.isError,
      };
    }
    case 'limit_reached':
      return {
        status: 'limit_reached',
        message: clean(result.message),
        ...(result.billing === undefined ? {} : { upgradeUrl: clean(result.billing.upgradeUrl) }),
      };
    case 'rejected':
      return {
        status: 'rejected',
        reason: clean(result.reason),
        ...(result.command === undefined ? {} : { command: clean(result.command) }),
      };
    case 'busy':
    case 'error':
      return { status: result.status, reason: clean(result.reason) };
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  // timingSafeEqual needs equal lengths; the token's length is not a secret.
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Exact match against the server's own origins. Never a prefix test: with
 * startsWith, http://127.0.0.1:8473.evil.example would pass.
 */
export function originAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  if (origin === undefined) return false;
  return allowed.includes(origin);
}

function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  return (header.split(';')[0] ?? '').trim().toLowerCase() === 'application/json';
}

/** 1-2000 characters, none of them control characters (newlines included). */
export function validCommandText(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_CHARS) return false;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

interface Stream {
  id: string;
  sessionId: string;
  frames: string[];
  progressCount: number;
  done: boolean;
  finishedAt: number;
  subscribers: Set<http.ServerResponse>;
}

function frame(event: string, data: unknown): string {
  // JSON.stringify escapes CR and LF, so the data is always one SSE line.
  return 'event: ' + event + NL + 'data: ' + JSON.stringify(data) + NL + NL;
}

type BodyResult = { ok: true; body: string } | { ok: false; status: number; message: string };

function readBody(req: http.IncomingMessage): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      resolve({ ok: false, status: 413, message: 'Request body too large.' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        resolve({ ok: false, status: 413, message: 'Request body too large.' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, body: Buffer.concat(chunks).toString('utf-8') });
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, message: 'Could not read the request.' });
    });
  });
}

const STYLE = [
  'html,body{background:#000;color:#fff;margin:0}',
  'body{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.45;padding:16px;max-width:960px;box-sizing:border-box}',
  'header,.controls{display:flex;align-items:center;justify-content:space-between;gap:12px}',
  'h1{font-size:18px;margin:0}',
  'p.note{color:#bbb;margin:8px 0 16px}',
  'a{color:#fff}',
  ':focus-visible{outline:2px solid #fff;outline-offset:3px}',
  '#out{border:1px solid #666;padding:12px;height:clamp(180px,50vh,560px);overflow:auto;overflow-anchor:none}',
  '#out div{white-space:pre-wrap;min-height:1.45em}',
  '#out,#status,#card,pre{overflow-wrap:anywhere}',
  'pre{white-space:pre-wrap;font:inherit}',
  '.cmd{font-weight:bold}',
  '.meta{color:#bbb}',
  '.err{text-decoration:underline}',
  '.controls{margin:8px 0}',
  '#card{border:2px solid #fff;padding:12px;margin:12px 0}',
  '#card ul{margin:4px 0;padding-left:20px}',
  '#card .actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}',
  'form{display:flex;gap:8px}',
  'input{flex:1;min-width:0;background:#000;color:#fff;border:1px solid #fff;padding:8px;font:inherit;font-size:16px}',
  'input::placeholder{color:#bbb}',
  'button{background:#fff;color:#000;border:1px solid #fff;padding:8px 12px;font:inherit;cursor:pointer}',
  'button.secondary{background:#000;color:#fff}',
  'button:disabled,input:disabled{opacity:.55;cursor:default}',
  '.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}',
].join('');

export function renderTerminalPage(csrfToken: string, viewer?: SignedInViewer): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="vigyl-csrf" content="' + escapeHtml(csrfToken) + '">',
    '<title>Vigyl terminal</title>',
    '<style>' + STYLE + '</style>',
    '<script src="' + TERMINAL_PATHS.script + '" defer></script>',
    '</head><body>',
    '<header><h1>Vigyl terminal</h1><a href="/">History &rarr;</a></header>',
    viewer === undefined ? '' : signedInBar(viewer),
    '<p class="note">Requests run on this computer with the same approvals, history and free-tier limit as Telegram.</p>',
    '<div id="out" role="log" aria-label="Terminal output" aria-live="polite" tabindex="0"></div>',
    '<div class="controls">',
    '<div id="status" role="status">Ready</div>',
    '<button id="clear" type="button" class="secondary" aria-controls="out" aria-keyshortcuts="Control+l">Clear</button>',
    '</div>',
    '<div id="card" role="group" aria-label="Review request" tabindex="-1" hidden></div>',
    '<form id="run" autocomplete="off">',
    '<label for="cmd" class="sr">Request</label>',
    '<input id="cmd" name="cmd" maxlength="' + MAX_COMMAND_CHARS + '" placeholder="What should Vigyl do?" required',
    ' aria-describedby="keys" autocapitalize="off" spellcheck="false">',
    '<button id="go" type="submit">Run</button>',
    '</form>',
    '<p class="note" id="keys">&uarr; &darr; Recall requests &middot; Ctrl+L Clear output</p>',
    '<noscript><p>The terminal needs JavaScript. The history page does not.</p></noscript>',
    '</body></html>',
    '',
  ].join(NL);
}

/**
 * The page script. Everything it shows goes through textContent; it never
 * builds HTML from data. It has no way to approve except posting an id the
 * daemon sent it.
 */
export const TERMINAL_SCRIPT = `(function () {
  'use strict';
  var meta = document.querySelector('meta[name="vigyl-csrf"]');
  var csrf = meta ? meta.getAttribute('content') : '';
  var form = document.getElementById('run');
  var input = document.getElementById('cmd');
  var go = document.getElementById('go');
  var out = document.getElementById('out');
  var card = document.getElementById('card');
  var status = document.getElementById('status');
  var clear = document.getElementById('clear');
  var requests = [];
  var cursor = 0;
  var draft = '';
  var maxLines = 5000;
  var newline = String.fromCharCode(10);

  function clearOutput() {
    out.textContent = '';
    if (!input.disabled) input.focus();
  }

  clear.addEventListener('click', clearOutput);
  input.addEventListener('input', function () {
    cursor = requests.length;
  });
  input.addEventListener('keydown', function (event) {
    if (event.isComposing || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.ctrlKey) {
      if (event.key === 'l' || event.key === 'L') {
        event.preventDefault();
        clearOutput();
      }
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (cursor === requests.length) draft = input.value;
    var next = cursor + (event.key === 'ArrowUp' ? -1 : 1);
    if (next < 0 || next > requests.length) return;
    cursor = next;
    input.value = cursor === requests.length ? draft : requests[cursor];
    input.setSelectionRange(input.value.length, input.value.length);
  });

  function add(text, kind) {
    var lines = String(text).split(newline);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    var batch = document.createDocumentFragment();
    for (var i = Math.max(0, lines.length - maxLines); i < lines.length; i++) {
      batch.appendChild(el('div', lines[i], kind || 'line'));
    }

    var top = out.scrollTop;
    var atBottom = out.scrollHeight - out.clientHeight - top <= 2;
    var drop = out.childElementCount + batch.childElementCount - maxLines;
    if (drop > 0) {
      // Keep the same line in view even when older, wrapped lines disappear.
      var kept = out.children[drop];
      if (!atBottom) top = kept ? Math.max(0, top - (kept.offsetTop - out.firstChild.offsetTop)) : 0;
      while (drop-- > 0) out.removeChild(out.firstChild);
    }
    out.appendChild(batch);
    out.scrollTop = atBottom ? out.scrollHeight : top;
  }

  function setState(running, error) {
    go.disabled = input.disabled = running || !card.hidden;
    if (error) status.textContent = 'Error: ' + error;
    else if (running) status.textContent = 'Running...';
    else status.textContent = card.hidden ? 'Ready' : 'Waiting for your approval';
    if (!card.hidden) card.focus();
    else if (!running && document.activeElement !== out) input.focus();
  }

  function fail(message) {
    add(message, 'err');
    setState(false, message);
  }

  function follow(id) {
    var source = new EventSource('/api/terminal/events?id=' + encodeURIComponent(id));
    var finished = false;
    source.addEventListener('progress', function (event) { add(JSON.parse(event.data), 'line'); });
    source.addEventListener('result', function (event) {
      finished = true;
      source.close();
      show(JSON.parse(event.data));
    });
    source.onerror = function () {
      if (finished) return;
      finished = true;
      source.close();
      fail('Lost the connection to Vigyl. The command may still be running; see history.');
    };
  }

  async function start(path, body) {
    clearCard();
    setState(true);
    try {
      var response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Vigyl-CSRF': csrf },
        body: JSON.stringify(body)
      });
      var json = await response.json().catch(function () { return {}; });
      if (response.status === 202 && typeof json.id === 'string') {
        follow(json.id);
        return;
      }
      if (response.status === 200 && json.denied) {
        add(json.message || 'Denied.', 'meta');
        setState(false);
        return;
      }
      var message = json.message || ('Request refused (HTTP ' + response.status + ').');
      if (response.status === 403 && !message.toLowerCase().includes('reload the page')) {
        message += ' Reload the page.';
      }
      fail(message);
    } catch {
      fail('Could not reach the daemon.');
    }
  }

  function clearCard() {
    card.textContent = '';
    card.hidden = true;
  }

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function approvalCard(approval) {
    clearCard();
    card.appendChild(el('div', 'Approval needed' + (approval.isDestructive ? ' (destructive)' : ''), 'cmd'));
    card.appendChild(el('div', approval.description));
    card.appendChild(el('pre', '$ ' + approval.command));
    var list = el('ul');
    for (var i = 0; i < approval.reasons.length; i++) list.appendChild(el('li', approval.reasons[i]));
    card.appendChild(list);
    card.appendChild(el('div', 'Expires at ' + new Date(approval.expiresAt).toLocaleTimeString() + '.', 'meta'));
    var actions = el('div', undefined, 'actions');
    var yes = el('button', 'Approve');
    yes.type = 'button';
    var no = el('button', 'Deny', 'secondary');
    no.type = 'button';
    yes.onclick = function () {
      start('/api/terminal/approve', { id: approval.id });
    };
    no.onclick = function () {
      start('/api/terminal/deny', { id: approval.id });
    };
    actions.appendChild(yes);
    actions.appendChild(no);
    card.appendChild(actions);
    card.hidden = false;
    setState(false);
  }

  function show(result) {
    if (result.status === 'completed' || result.status === 'failed') {
      if (result.command) add('$ ' + result.command, 'cmd');
      if (result.outputTruncated) add('(the last part of the output)', 'meta');
      if (result.output) add(result.output, 'output');
      var facts = 'exit ' + result.exitCode + ', ' + result.attempts + ' attempt(s)';
      if (result.status === 'completed') {
        add('Done: ' + facts + '.', 'meta');
        setState(false);
      } else {
        var reason = result.message || result.reason;
        fail('Failed: ' + facts + '.' + (reason ? ' ' + reason : ''));
      }
      return;
    }
    if (result.status === 'approval_required' && result.approval) {
      approvalCard(result.approval);
      return;
    }
    if (result.status === 'tool_result') {
      if (result.description) add(result.description, 'meta');
      if (result.output) add(result.output, 'output');
      setState(false, result.isError ? 'Tool failed.' : '');
      return;
    }
    if (result.status === 'limit_reached') {
      fail(result.message || 'The free-tier limit is reached.');
      if (result.upgradeUrl) add('Plans: ' + result.upgradeUrl, 'meta');
      return;
    }
    fail(result.reason || result.message || result.status);
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (go.disabled) return;
    var text = input.value.trim();
    if (!text) return;
    requests.push(text);
    if (requests.length > 50) requests.shift();
    cursor = requests.length;
    draft = '';
    add('> ' + text, 'cmd');
    input.value = '';
    start('/api/terminal/command', { text: text });
  });
  input.focus();
})();
`;

/**
 * Owns the terminal routes. The dashboard server checks Host and the session
 * first and hands over only requests for TERMINAL_PATHS.
 */
export class TerminalController {
  private readonly commands: TerminalCommands;
  private readonly limit: number;
  private readonly now: () => number;
  private readonly streams = new Map<string, Stream>();
  private readonly attempts = new Map<string, number[]>();
  private active: string | undefined;
  private subscriberCount = 0;
  private readonly recorder: TerminalSessionRecorder | undefined;
  /** One recording per browser session, oldest first. */
  private readonly recordings = new Map<string, TerminalSessionRecording>();

  constructor(commands: TerminalCommands, options: TerminalOptions = {}) {
    this.commands = commands;
    this.recorder = options.recorder;
    this.limit = options.commandsPerMinute ?? DEFAULT_COMMANDS_PER_MINUTE;
    this.now = options.now ?? Date.now;
  }

  static handles(pathname: string): boolean {
    return (
      pathname === TERMINAL_PATHS.page || pathname === TERMINAL_PATHS.script || pathname.startsWith('/api/terminal/')
    );
  }

  /** End every open stream. Runs still in the daemon finish there, unseen. */
  close(): void {
    for (const stream of this.streams.values()) {
      for (const res of stream.subscribers) res.end();
      stream.subscribers.clear();
    }
    this.streams.clear();
    this.attempts.clear();
    this.subscriberCount = 0;
    this.active = undefined;
    for (const recording of this.recordings.values()) this.safely(() => recording.finish());
    this.recordings.clear();
  }

  /** The session's recording, opened at its first request. Never throws. */
  private sessionRecording(sessionId: string, owner: string): TerminalSessionRecording | undefined {
    if (this.recorder === undefined) return undefined;
    const open = this.recordings.get(sessionId);
    if (open !== undefined) return open;
    let recording: TerminalSessionRecording | undefined;
    try {
      recording = this.recorder.open(owner);
    } catch (err) {
      logger.warn('Terminal recording did not start', { reason: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
    if (recording === undefined) return undefined;
    // Sessions come and go; close the oldest past the cap so file handles stay bounded.
    for (const [key, oldest] of this.recordings) {
      if (this.recordings.size < MAX_STREAMS) break;
      this.safely(() => oldest.finish());
      this.recordings.delete(key);
    }
    this.recordings.set(sessionId, recording);
    return recording;
  }

  private safely(work: () => void): void {
    try {
      work();
    } catch {
      // a recording never breaks the terminal
    }
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, context: TerminalRequestContext): void {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    if (pathname === TERMINAL_PATHS.page || pathname === TERMINAL_PATHS.script) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.sendText(res, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
        return;
      }
      if (pathname === TERMINAL_PATHS.page) {
        this.send(res, 200, renderTerminalPage(context.csrfToken, context.viewer), 'text/html; charset=utf-8', {
          ...(context.viewer === undefined ? {} : TERMINAL_SIGNED_IN_SECURITY_HEADERS),
        });
      } else {
        this.send(res, 200, TERMINAL_SCRIPT, 'application/javascript; charset=utf-8');
      }
      return;
    }

    if (pathname === TERMINAL_PATHS.events) {
      if (method !== 'GET') {
        this.sendJson(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: 'GET' });
        return;
      }
      this.events(req, res, url, context);
      return;
    }

    if (pathname === TERMINAL_PATHS.command || pathname === TERMINAL_PATHS.approve || pathname === TERMINAL_PATHS.deny) {
      if (method !== 'POST') {
        this.sendJson(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: 'POST' });
        return;
      }
      void this.post(req, res, pathname, context).catch((err: unknown) => {
        logger.warn('Dashboard terminal request failed', { reason: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) this.sendJson(res, 500, { error: 'internal', message: 'Internal error.' });
        else res.end();
      });
      return;
    }

    this.sendJson(res, 404, { error: 'not_found', message: 'Not found.' });
  }

  /**
   * The checks every POST passes, in this order: exact Origin, the session's
   * CSRF token, a JSON content type, the size cap, then the JSON itself.
   */
  private async post(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    context: TerminalRequestContext,
  ): Promise<void> {
    if (!originAllowed(req.headers.origin, context.origins)) {
      req.resume();
      this.sendJson(res, 403, { error: 'origin', message: 'Refused: the request did not come from this dashboard.' });
      return;
    }
    const csrf = req.headers[CSRF_HEADER];
    if (typeof csrf !== 'string' || !sameSecret(csrf, context.csrfToken)) {
      req.resume();
      this.sendJson(res, 403, { error: 'csrf', message: 'Refused: missing or wrong CSRF token. Reload the page.' });
      return;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      req.resume();
      this.sendJson(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.sendJson(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.body);
    } catch {
      this.sendJson(res, 400, { error: 'json', message: 'The body is not valid JSON.' });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.sendJson(res, 400, { error: 'json', message: 'The body must be a JSON object.' });
      return;
    }
    const fields = parsed as Record<string, unknown>;

    if (pathname === TERMINAL_PATHS.command) {
      const text = fields['text'];
      if (!validCommandText(text)) {
        this.sendJson(res, 400, {
          error: 'text',
          message: 'A request is 1 to ' + MAX_COMMAND_CHARS + ' characters on one line.',
        });
        return;
      }
      if (!this.startAllowed(res, context.sessionId)) return;
      const request = text.trim();
      const id = this.run(
        context.sessionId,
        (onProgress) => this.commands.handleCommand(request, onProgress, { owner: context.owner }),
        { owner: context.owner, label: '> ' + request },
      );
      this.sendJson(res, 202, { id });
      return;
    }

    const approvalId = fields['id'];
    if (typeof approvalId !== 'string' || !APPROVAL_ID_PATTERN.test(approvalId)) {
      this.sendJson(res, 400, { error: 'id', message: 'That is not an approval id.' });
      return;
    }

    if (pathname === TERMINAL_PATHS.approve) {
      if (!this.startAllowed(res, context.sessionId)) return;
      const id = this.run(
        context.sessionId,
        (onProgress) => this.commands.approve(approvalId, onProgress, { owner: context.owner }),
        { owner: context.owner, label: '> (approved)' },
      );
      this.sendJson(res, 202, { id });
      return;
    }

    const denied = this.commands.deny(approvalId, { owner: context.owner });
    this.sendJson(res, 200, {
      denied,
      message: denied
        ? 'Denied. Nothing was run.'
        : 'That approval is no longer valid. It expired or was already handled.',
    });
  }

  /** One run at a time from the terminal, and the per-session rate limit. */
  private startAllowed(res: http.ServerResponse, sessionId: string): boolean {
    if (this.active !== undefined) {
      this.sendJson(res, 409, {
        error: 'busy',
        message: 'A command is already running. Wait for it to finish.',
      });
      return false;
    }
    const now = this.now();
    const recent = (this.attempts.get(sessionId) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (recent.length >= this.limit) {
      this.attempts.set(sessionId, recent);
      const retry = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - (recent[0] ?? now))) / 1000));
      this.sendJson(
        res,
        429,
        { error: 'rate_limited', message: 'Too many commands. Try again in ' + retry + ' s.' },
        { 'Retry-After': String(retry) },
      );
      return false;
    }
    recent.push(now);
    this.attempts.set(sessionId, recent);
    // Sessions come and go; drop the counters of ones that have gone quiet.
    for (const [key, times] of this.attempts) {
      if (key !== sessionId && times.every((at) => now - at >= RATE_WINDOW_MS)) this.attempts.delete(key);
    }
    return true;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, stream] of this.streams) {
      if (stream.done && now - stream.finishedAt >= STREAM_RETENTION_MS) this.dropStream(id, stream);
    }
    // Still full: drop the oldest finished streams. Insertion order is age.
    for (const [id, stream] of this.streams) {
      if (this.streams.size < MAX_STREAMS) break;
      if (stream.done) this.dropStream(id, stream);
    }
  }

  private dropStream(id: string, stream: Stream): void {
    for (const res of stream.subscribers) res.end();
    this.subscriberCount -= stream.subscribers.size;
    stream.subscribers.clear();
    this.streams.delete(id);
  }

  private run(
    sessionId: string,
    work: (onProgress: ProgressReporter) => Promise<CommandResult>,
    record?: { owner: string; label: string },
  ): string {
    this.prune();
    const recording = record === undefined ? undefined : this.sessionRecording(sessionId, record.owner);
    const CRLF = String.fromCharCode(13, 10);
    const note = (text: string): void => {
      if (recording !== undefined) this.safely(() => recording.write(text.split(NL).join(CRLF) + CRLF));
    };
    if (record !== undefined) note(clean(record.label));
    const stream: Stream = {
      id: randomBytes(18).toString('base64url'),
      sessionId,
      frames: [],
      progressCount: 0,
      done: false,
      finishedAt: 0,
      subscribers: new Set(),
    };
    this.streams.set(stream.id, stream);
    this.active = stream.id;

    const onProgress: ProgressReporter = (line) => {
      if (stream.done) return;
      stream.progressCount += 1;
      if (stream.progressCount > MAX_EVENTS_PER_STREAM) {
        if (stream.progressCount === MAX_EVENTS_PER_STREAM + 1) {
          this.push(stream, frame('progress', '[further progress lines omitted]'));
        }
        return;
      }
      const shown = clean(line, PROGRESS_LINE_BYTES);
      note(shown);
      this.push(stream, frame('progress', shown));
    };

    let pending: Promise<CommandResult>;
    try {
      pending = work(onProgress);
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending
      .then(
        (result) => summarizeResult(result),
        (err: unknown): TerminalResult => {
          logger.warn('Dashboard terminal command failed', {
            reason: err instanceof Error ? err.message : String(err),
          });
          return { status: 'error', reason: clean(err instanceof Error ? err.message : String(err)) };
        },
      )
      .then((summary) => {
        if (summary.output !== undefined && summary.output !== '') note(summary.output);
        note('[' + summary.status + (summary.exitCode === undefined ? '' : ', exit ' + summary.exitCode) + ']' +
          (summary.reason !== undefined ? ' ' + summary.reason : summary.message !== undefined ? ' ' + summary.message : ''));
        this.push(stream, frame('result', summary));
        stream.done = true;
        stream.finishedAt = this.now();
        for (const res of stream.subscribers) res.end();
        this.subscriberCount -= stream.subscribers.size;
        stream.subscribers.clear();
        if (this.active === stream.id) this.active = undefined;
      })
      .catch((err: unknown) => {
        logger.warn('Dashboard terminal stream failed', { reason: String(err) });
        if (this.active === stream.id) this.active = undefined;
      });
    return stream.id;
  }

  private push(stream: Stream, data: string): void {
    stream.frames.push(data);
    for (const res of stream.subscribers) res.write(data);
  }

  private events(req: http.IncomingMessage, res: http.ServerResponse, url: URL, context: TerminalRequestContext): void {
    this.prune();
    const id = url.searchParams.get('id') ?? '';
    const stream = STREAM_ID_PATTERN.test(id) ? this.streams.get(id) : undefined;
    // Another session's stream is answered exactly like a missing one.
    if (stream === undefined || stream.sessionId !== context.sessionId) {
      this.sendJson(res, 404, { error: 'not_found', message: 'No such stream. It may have expired.' });
      return;
    }
    if (!stream.done && this.subscriberCount >= MAX_SUBSCRIBERS) {
      this.sendJson(res, 429, { error: 'streams', message: 'Too many open streams.' });
      return;
    }
    res.writeHead(200, {
      ...TERMINAL_SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
    });
    for (const data of stream.frames) res.write(data);
    if (stream.done) {
      res.end();
      return;
    }
    stream.subscribers.add(res);
    this.subscriberCount += 1;
    req.on('close', () => {
      if (stream.subscribers.delete(res)) this.subscriberCount -= 1;
    });
  }

  private send(
    res: http.ServerResponse,
    status: number,
    body: string,
    contentType: string,
    extra: Record<string, string> = {},
  ): void {
    res.writeHead(status, { ...TERMINAL_SECURITY_HEADERS, 'Content-Type': contentType, ...extra });
    res.end(body);
  }

  private sendText(res: http.ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
    this.send(res, status, body, 'text/plain; charset=utf-8', extra);
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    this.send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', extra);
  }
}
