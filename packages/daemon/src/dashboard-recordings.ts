/**
 * The dashboard's recordings pages (Month 16, feature 55): a list of session
 * recordings and a minimal player.
 *
 * The dashboard has no terminal emulator to reuse: its terminal page writes
 * lines with textContent. So the player is a pre element that the page
 * script fills with text nodes, event by event, at the recorded pace. It
 * keeps every rule the dashboard has:
 *
 *   - 127.0.0.1 only, the Host check and the token-to-cookie login
 *     (dashboard.ts) run before anything here. A SAML sign-in sees only its
 *     own recordings; another owner's recording answers like a missing one.
 *   - GET and HEAD only. The events API also needs the session's CSRF token
 *     in X-Vigyl-CSRF (constant-time compare), so only this dashboard's own
 *     page can read it.
 *   - the server removes every escape sequence before the page sees a byte
 *     (TerminalTextFilter in recordings.ts) and redacts once more; the page
 *     adds text nodes only. An OSC 52 clipboard write or a title change in a
 *     recording reaches nobody.
 *   - the list page carries no script; the player page one same-origin file.
 */
import { timingSafeEqual } from 'crypto';
import type * as http from 'http';
import { logger } from './logger';
import {
  SECURITY_HEADERS,
  SIGNED_IN_SECURITY_HEADERS,
  TERMINAL_SECURITY_HEADERS,
  TERMINAL_SIGNED_IN_SECURITY_HEADERS,
  escapeHtml,
  signedInBar,
  type SignedInViewer,
} from './dashboard-shared';
import { isRecordingId, replayEvents, type CastData, type RecordingMeta } from './recordings';

const NL = String.fromCharCode(10);

/** What the pages read. RecordingStore has all three; tests fake them. */
export interface DashboardRecordingsSource {
  list(): RecordingMeta[];
  get(id: string): RecordingMeta | undefined;
  read(id: string): CastData | undefined;
}

export interface RecordingsRequestContext {
  csrfToken: string;
  /** The session's owner: dashboard:local, or saml:<email>. */
  owner: string;
  /** Set for a SAML sign-in: only its own recordings, and the Sign out bar. */
  viewer?: SignedInViewer;
}

export const RECORDING_PATHS = {
  list: '/recordings',
  script: '/recordings.js',
  pagePrefix: '/recordings/',
  apiPrefix: '/api/recordings/',
} as const;

export const RECORDINGS_CSRF_HEADER = 'x-vigyl-csrf';
/** The most text one replay sends to the page. */
export const MAX_REPLAY_CHARS = 2 * 1024 * 1024;

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

const STYLE = [
  'html,body{background:#000;color:#fff;margin:0}',
  'body{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.45;padding:16px;max-width:960px}',
  'h1{font-size:18px;margin:0 0 4px}',
  'p.note{color:#aaa;margin:0 0 16px}',
  'a{color:#fff}',
  'table{border-collapse:collapse;margin:0 0 16px;display:block;overflow-x:auto}',
  'th,td{border-top:1px solid #444;padding:6px 12px 6px 0;text-align:left;vertical-align:top;overflow-wrap:anywhere}',
  '.who{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 12px;color:#aaa}',
  'button,select{background:#fff;color:#000;border:1px solid #fff;padding:4px 10px;font:inherit;cursor:pointer}',
  'button[disabled]{opacity:.5;cursor:default}',
  '.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 8px}',
  '#status{color:#aaa;margin:0 0 8px}',
  '#screen{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;border:1px solid #444;padding:8px;min-height:240px;max-height:70vh;overflow:auto}',
].join('');

function page(title: string, body: string, head = ''): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    head,
    '<title>' + escapeHtml(title) + '</title>',
    '<style>' + STYLE + '</style>',
    '</head><body>',
    body,
    '</body></html>',
    '',
  ].join(NL);
}

function formatTime(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '-';
  const text = new Date(at).toISOString();
  return text.slice(0, 10) + ' ' + text.slice(11, 19) + ' UTC';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** Whether a session may see a recording: the token login sees all, a SAML user only its own. */
export function recordingVisible(meta: RecordingMeta, context: RecordingsRequestContext): boolean {
  if (context.viewer === undefined) return true;
  return meta.owner === context.owner;
}

export function renderRecordingsList(recordings: readonly RecordingMeta[], viewer?: SignedInViewer): string {
  const rows = recordings.map(
    (meta) =>
      '<tr><td><a href="' + RECORDING_PATHS.pagePrefix + escapeHtml(meta.id) + '">' + escapeHtml(meta.id) + '</a></td>' +
      '<td>' + escapeHtml(formatTime(meta.startedAt)) + '</td>' +
      '<td>' + escapeHtml(meta.kind) + '</td>' +
      '<td>' + (meta.durationSec === undefined ? 'running or unknown' : escapeHtml(meta.durationSec.toFixed(1) + ' s')) + '</td>' +
      '<td>' + (meta.exitCode === undefined ? '-' : escapeHtml(meta.exitCode)) + '</td>' +
      '<td>' + escapeHtml(formatBytes(meta.bytes)) + (meta.truncated ? ' (cut)' : '') + '</td>' +
      '<td>' + escapeHtml(meta.title) + '</td></tr>',
  );
  const body = [
    viewer === undefined ? '' : signedInBar(viewer),
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Recordings</h1>',
    '<p class="note">Session recordings on this server (asciinema v2 .cast files in .vigyl/recordings), newest first. ' +
      'Output was redacted before it was written.</p>',
    recordings.length === 0
      ? '<p>No recordings. They are off unless recordings.enabled is true in vigyl.config.json.</p>'
      : '<table><thead><tr><th>Recording</th><th>Started</th><th>Kind</th><th>Length</th><th>Exit</th><th>Size</th><th>Title</th></tr></thead><tbody>' +
        rows.join('') + '</tbody></table>',
  ].join(NL);
  return page('Vigyl recordings', body);
}

export function renderPlayerPage(meta: RecordingMeta, csrfToken: string, viewer?: SignedInViewer): string {
  const body = [
    viewer === undefined ? '' : signedInBar(viewer),
    '<p><a href="' + RECORDING_PATHS.list + '">&larr; recordings</a></p>',
    '<h1>Recording ' + escapeHtml(meta.id) + '</h1>',
    '<p class="note">' + escapeHtml(meta.title) + ' &middot; ' + escapeHtml(formatTime(meta.startedAt)) +
      (meta.exitCode === undefined ? '' : ' &middot; exit ' + escapeHtml(meta.exitCode)) + '</p>',
    '<div id="player" data-id="' + escapeHtml(meta.id) + '">',
    '<div class="controls">',
    '<button id="play" type="button" disabled>Play</button>',
    '<button id="restart" type="button" disabled>Restart</button>',
    '<button id="all" type="button" disabled>Show all</button>',
    '<label for="speed">Speed</label>',
    '<select id="speed"><option value="1">1x</option><option value="2">2x</option><option value="4">4x</option><option value="8">8x</option></select>',
    '</div>',
    '<div id="status" role="status">Loading...</div>',
    '<pre id="screen" tabindex="0" aria-label="Recording output" aria-live="off"></pre>',
    '</div>',
    '<p class="note">Escape sequences (colours, cursor moves, title and clipboard writes) are removed before replay. ' +
      'Pauses longer than 2 s are shortened. The full file: vigyl recordings export ' + escapeHtml(meta.id) + '</p>',
    '<noscript><p>The player needs JavaScript. vigyl recordings show ' + escapeHtml(meta.id) + ' prints the text.</p></noscript>',
  ].join(NL);
  const head =
    '<meta name="vigyl-csrf" content="' + escapeHtml(csrfToken) + '">' + NL +
    '<script src="' + RECORDING_PATHS.script + '" defer></script>';
  return page('Vigyl recording ' + meta.id, body, head);
}

/**
 * The player. It only ever adds text nodes; it never builds HTML from data.
 * Pauses are capped at 2 s, then divided by the chosen speed.
 */
export const RECORDINGS_SCRIPT = [
  '(function () {',
  "  'use strict';",
  "  var meta = document.querySelector('meta[name=vigyl-csrf]');",
  "  var csrf = meta ? meta.getAttribute('content') : '';",
  "  var root = document.getElementById('player');",
  '  if (!root) return;',
  "  var id = root.getAttribute('data-id') || '';",
  "  var screen = document.getElementById('screen');",
  "  var status = document.getElementById('status');",
  "  var playButton = document.getElementById('play');",
  "  var restartButton = document.getElementById('restart');",
  "  var allButton = document.getElementById('all');",
  "  var speedSelect = document.getElementById('speed');",
  '  var events = [];',
  '  var index = 0;',
  '  var timer = null;',
  '  var playing = false;',
  '  var IDLE_CAP_SECONDS = 2;',
  '  function setStatus(text) { status.textContent = text; }',
  '  function speed() { var value = Number(speedSelect.value); return value > 0 ? value : 1; }',
  '  function append(text) {',
  '    screen.appendChild(document.createTextNode(text));',
  '    screen.scrollTop = screen.scrollHeight;',
  '  }',
  '  function stop() {',
  '    if (timer !== null) { clearTimeout(timer); timer = null; }',
  '    playing = false;',
  "    playButton.textContent = 'Play';",
  '  }',
  "  function finished() { stop(); setStatus('Finished (' + events.length + ' events).'); }",
  '  function step() {',
  '    timer = null;',
  '    if (index >= events.length) { finished(); return; }',
  '    var event = events[index];',
  '    append(event[1]);',
  '    index += 1;',
  '    if (index >= events.length) { finished(); return; }',
  '    var gap = Math.min(Math.max(events[index][0] - event[0], 0), IDLE_CAP_SECONDS) / speed();',
  '    timer = setTimeout(step, gap * 1000);',
  '  }',
  '  function restart() {',
  '    stop();',
  "    screen.textContent = '';",
  '    index = 0;',
  "    setStatus('Ready');",
  '  }',
  '  function play() {',
  '    if (index >= events.length) restart();',
  '    playing = true;',
  "    playButton.textContent = 'Pause';",
  "    setStatus('Playing...');",
  '    step();',
  '  }',
  "  playButton.addEventListener('click', function () {",
  "    if (playing) { stop(); setStatus('Paused'); } else { play(); }",
  '  });',
  "  restartButton.addEventListener('click', function () { restart(); });",
  "  allButton.addEventListener('click', function () {",
  '    stop();',
  "    var rest = '';",
  '    while (index < events.length) { rest += events[index][1]; index += 1; }',
  '    append(rest);',
  '    finished();',
  '  });',
  "  fetch('" + RECORDING_PATHS.apiPrefix + "' + encodeURIComponent(id), { credentials: 'same-origin', headers: { 'X-Vigyl-CSRF': csrf } })",
  '    .then(function (response) {',
  "      if (!response.ok) throw new Error('HTTP ' + response.status);",
  '      return response.json();',
  '    })',
  '    .then(function (data) {',
  '      var list = Array.isArray(data.events) ? data.events : [];',
  "      events = list.filter(function (item) { return Array.isArray(item) && typeof item[0] === 'number' && typeof item[1] === 'string'; });",
  '      playButton.disabled = false;',
  '      restartButton.disabled = false;',
  '      allButton.disabled = false;',
  "      setStatus(events.length === 0 ? 'This recording has no output.' : 'Ready: ' + events.length + ' events' + (data.truncated ? ' (cut at the display limit)' : '') + '.');",
  '    })',
  "    .catch(function (error) { setStatus('Could not load the recording: ' + error.message); });",
  '})();',
  '',
].join(NL);

/** The JSON the player reads: escape-free, redacted text with its times. */
export function replayPayload(meta: RecordingMeta, data: CastData): Record<string, unknown> {
  const replay = replayEvents(data, MAX_REPLAY_CHARS);
  return {
    id: meta.id,
    title: meta.title,
    width: data.header.width,
    height: data.header.height,
    truncated: replay.truncated,
    events: replay.events.map((event) => [event.time, event.text]),
  };
}

export class RecordingsController {
  constructor(private readonly source: DashboardRecordingsSource) {}

  static handles(pathname: string): boolean {
    return (
      pathname === RECORDING_PATHS.list ||
      pathname === RECORDING_PATHS.script ||
      pathname.startsWith(RECORDING_PATHS.pagePrefix) ||
      pathname.startsWith(RECORDING_PATHS.apiPrefix)
    );
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, context: RecordingsRequestContext): void {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      req.resume();
      this.send(res, 405, 'Method not allowed.', 'text/plain; charset=utf-8', SECURITY_HEADERS, { Allow: 'GET, HEAD' });
      return;
    }
    const pathname = url.pathname;
    const pageHeaders = context.viewer === undefined ? SECURITY_HEADERS : SIGNED_IN_SECURITY_HEADERS;
    const scriptHeaders = context.viewer === undefined ? TERMINAL_SECURITY_HEADERS : TERMINAL_SIGNED_IN_SECURITY_HEADERS;
    try {
      if (pathname === RECORDING_PATHS.list) {
        const visible = this.source.list().filter((meta) => recordingVisible(meta, context));
        this.send(res, 200, renderRecordingsList(visible, context.viewer), 'text/html; charset=utf-8', pageHeaders);
        return;
      }
      if (pathname === RECORDING_PATHS.script) {
        this.send(res, 200, RECORDINGS_SCRIPT, 'application/javascript; charset=utf-8', TERMINAL_SECURITY_HEADERS);
        return;
      }
      if (pathname.startsWith(RECORDING_PATHS.apiPrefix)) {
        const csrf = req.headers[RECORDINGS_CSRF_HEADER];
        if (typeof csrf !== 'string' || !sameSecret(csrf, context.csrfToken)) {
          this.sendJson(res, 403, { error: 'csrf', message: 'Refused: missing or wrong CSRF token. Reload the page.' });
          return;
        }
        const meta = this.visible(pathname.slice(RECORDING_PATHS.apiPrefix.length), context);
        const data = meta === undefined ? undefined : this.source.read(meta.id);
        if (meta === undefined || data === undefined) {
          this.sendJson(res, 404, { error: 'not_found', message: 'No such recording.' });
          return;
        }
        this.sendJson(res, 200, replayPayload(meta, data));
        return;
      }
      const meta = this.visible(pathname.slice(RECORDING_PATHS.pagePrefix.length), context);
      if (meta === undefined) {
        this.send(res, 404, 'No such recording.', 'text/plain; charset=utf-8', SECURITY_HEADERS);
        return;
      }
      this.send(res, 200, renderPlayerPage(meta, context.csrfToken, context.viewer), 'text/html; charset=utf-8', scriptHeaders);
    } catch (err) {
      logger.warn('Dashboard recordings request failed', { reason: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) this.send(res, 500, 'Internal error.', 'text/plain; charset=utf-8', SECURITY_HEADERS);
      else res.end();
    }
  }

  /** The recording, when the id is valid, it exists and this session may see it. */
  private visible(id: string, context: RecordingsRequestContext): RecordingMeta | undefined {
    if (!isRecordingId(id)) return undefined;
    const meta = this.source.get(id);
    if (meta === undefined || !recordingVisible(meta, context)) return undefined;
    return meta;
  }

  private send(
    res: http.ServerResponse,
    status: number,
    body: string,
    contentType: string,
    headers: Readonly<Record<string, string>>,
    extra: Record<string, string> = {},
  ): void {
    res.writeHead(status, { ...headers, 'Content-Type': contentType, ...extra });
    res.end(body);
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    this.send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', TERMINAL_SECURITY_HEADERS);
  }
}
