/**
 * The dashboard's workflow editor (Month 16, feature 52): list the
 * workflows, edit one as JSON with live validation and a step-by-step risk
 * preview, save it, and dry-run it.
 *
 * The guide asks for a visual editor. This is a validated JSON editor with a
 * step list preview; a drag-and-drop builder is a follow-up. It changes no
 * rule:
 *
 *   - it is part of the local dashboard: 127.0.0.1 only, the Host check and
 *     the token-to-cookie login (dashboard.ts). Only the token-file session
 *     (the machine's operator) gets it; a SAML sign-in gets 404, because a
 *     saved workflow runs on this machine.
 *   - every POST needs an Origin that is exactly this dashboard, the
 *     session's CSRF token in X-Vigyl-CSRF (constant-time compare), JSON, and
 *     at most 64 KB, the same checks as the terminal.
 *   - Save writes the file only when it validates, and validation refuses any
 *     destructive step (workflows.ts). There is no "run" button that runs
 *     anything: the page has dry run only, which runs nothing. Real runs are
 *     /workflow run or a trigger.
 *   - everything the page shows goes through textContent.
 */
import { timingSafeEqual } from 'crypto';
import type * as http from 'http';
import { logger } from './logger';
import { TERMINAL_SECURITY_HEADERS, escapeHtml } from './dashboard-shared';

const NL = String.fromCharCode(10);

/** What the editor needs. VigylDaemon.workflowEditor() provides it; tests fake it. */
export interface WorkflowEditorSource {
  list(): Array<{ name: string; source: string; ok: boolean; errors: string[] }>;
  validate(source: string): {
    ok: boolean;
    errors: string[];
    name?: string;
    steps: Array<{ index: number; run: string; risk: string; verdict: string; reasons: string[] }>;
    plan: string;
  };
  save(name: string, source: string): { ok: boolean; errors: string[] };
  /** The dry-run text for a saved workflow, or undefined when there is none by that name. */
  dryRun(name: string): string | undefined;
}

export interface WorkflowEditorContext {
  csrfToken: string;
  origins: readonly string[];
}

export const WORKFLOW_PATHS = {
  page: '/workflows',
  script: '/workflows.js',
  list: '/api/workflows',
  validate: '/api/workflows/validate',
  save: '/api/workflows/save',
  dryRun: '/api/workflows/dry-run',
} as const;

export const WORKFLOW_CSRF_HEADER = 'x-vigyl-csrf';
export const MAX_WORKFLOW_BODY_BYTES = 64 * 1024;
const NAME_PATTERN = new RegExp('^[a-z0-9][a-z0-9-]{0,47}$');

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

const STYLE = [
  'body{font:14px/1.45 system-ui,sans-serif;margin:0 auto;max-width:1100px;padding:16px;background:#111;color:#eee}',
  'a{color:#9cf}',
  'h1{font-size:20px;margin:0 0 8px}',
  'h2{font-size:15px;margin:16px 0 6px}',
  '.note{color:#aaa;margin:0 0 12px}',
  '.cols{display:grid;grid-template-columns:220px 1fr;gap:16px}',
  '@media (max-width:720px){.cols{grid-template-columns:1fr}}',
  'textarea{width:100%;box-sizing:border-box;min-height:360px;background:#000;color:#eee;border:1px solid #555;font:13px/1.4 ui-monospace,monospace;padding:8px}',
  'input{background:#000;color:#eee;border:1px solid #555;font:inherit;padding:4px 6px}',
  'button{background:#fff;color:#000;border:1px solid #fff;padding:4px 10px;font:inherit;cursor:pointer;margin:0 6px 6px 0}',
  'button.secondary{background:transparent;color:#eee;border-color:#777}',
  'ul,ol{padding-left:20px;margin:0 0 8px}',
  '.bad{color:#f99}',
  '.good{color:#9f9}',
  '.risk-read{color:#9f9}',
  '.risk-write{color:#fc6}',
  '.risk-destructive{color:#f99}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#000;border:1px solid #333;padding:8px}',
].join('');

export function renderWorkflowPage(csrfToken: string): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="vigyl-csrf" content="' + escapeHtml(csrfToken) + '">',
    '<title>Vigyl workflows</title>',
    '<style>' + STYLE + '</style>',
    '<script src="' + WORKFLOW_PATHS.script + '" defer></script>',
    '</head><body>',
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Workflows</h1>',
    '<p class="note">JSON files in .vigyl/workflows. Checked as you type. A destructive step makes a workflow invalid, so it cannot be saved. ' +
      'Dry run shows what each step would do and runs nothing; real runs start from /workflow run or the trigger.</p>',
    '<div class="cols">',
    '<nav aria-label="Workflows"><h2>Saved</h2><ul id="list"><li>Loading...</li></ul>',
    '<button id="new" type="button" class="secondary">New workflow</button></nav>',
    '<main>',
    '<label for="name">Name</label> <input id="name" maxlength="48" autocomplete="off" spellcheck="false" placeholder="nightly-ops">',
    '<div><label for="src" class="note">Workflow JSON</label></div>',
    '<textarea id="src" spellcheck="false" aria-describedby="status"></textarea>',
    '<div><button id="save" type="button">Save</button><button id="dry" type="button" class="secondary">Dry run</button></div>',
    '<div id="status" role="status" aria-live="polite"></div>',
    '<h2>Problems</h2><ul id="errors"></ul>',
    '<h2>Steps</h2><ol id="steps" start="0"></ol>',
    '<h2>Dry run</h2><pre id="plan"></pre>',
    '</main></div>',
    '<noscript><p>The editor needs JavaScript. The files are in .vigyl/workflows; check them with vigyl workflow validate.</p></noscript>',
    '</body></html>',
    '',
  ].join(NL);
}

/** The page script. It builds nothing from HTML: every value goes through textContent. */
export const WORKFLOW_SCRIPT = [
  '(function () {',
  "  'use strict';",
  "  var meta = document.querySelector('meta[name=vigyl-csrf]');",
  "  var csrf = meta ? meta.getAttribute('content') : '';",
  "  function byId(id) { return document.getElementById(id); }",
  "  var src = byId('src'), nameBox = byId('name'), list = byId('list'), errors = byId('errors');",
  "  var steps = byId('steps'), status = byId('status'), plan = byId('plan');",
  '  var timer = null;',
  '  function el(tag, text, cls) { var e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }',
  '  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }',
  '  function say(text, cls) { status.textContent = text; status.className = cls || ""; }',
  '  function post(path, body) {',
  "    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Vigyl-CSRF': csrf }, body: JSON.stringify(body) })",
  '      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); });',
  '  }',
  '  function show(v) {',
  '    clear(errors); clear(steps);',
  "    (v.errors || []).forEach(function (e) { errors.appendChild(el('li', e, 'bad')); });",
  "    if (v.ok) errors.appendChild(el('li', 'None: this workflow is valid.', 'good'));",
  '    (v.steps || []).forEach(function (s) {',
  "      var li = el('li');",
  "      li.appendChild(el('span', s.run + ' '));",
  "      li.appendChild(el('span', '[' + s.risk + '] ' + s.verdict, 'risk-' + s.risk));",
  "      if (s.reasons && s.reasons.length) { var ul = el('ul'); s.reasons.forEach(function (r) { ul.appendChild(el('li', r)); }); li.appendChild(ul); }",
  '      steps.appendChild(li);',
  '    });',
  "    if (v.name && !nameBox.value) nameBox.value = v.name;",
  '  }',
  '  function validate() {',
  "    post('/api/workflows/validate', { source: src.value }).then(function (r) { show(r.body); })",
  "      .catch(function () { say('Could not check it: is the daemon running?', 'bad'); });",
  '  }',
  '  function loadList() {',
  "    fetch('/api/workflows', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {",
  '      clear(list);',
  "      if (!j.workflows || j.workflows.length === 0) { list.appendChild(el('li', 'None yet.')); return; }",
  '      j.workflows.forEach(function (w) {',
  "        var li = el('li'); var b = el('button', w.name, w.ok ? 'secondary' : 'secondary bad'); b.type = 'button';",
  "        if (!w.ok) b.setAttribute('aria-label', w.name + ' (invalid)');",
  '        b.addEventListener("click", function () { src.value = w.source; nameBox.value = w.name; plan.textContent = ""; say(""); validate(); });',
  '        li.appendChild(b); list.appendChild(li);',
  '      });',
  "    }).catch(function () { clear(list); list.appendChild(el('li', 'Could not load the list.', 'bad')); });",
  '  }',
  "  src.addEventListener('input', function () { if (timer) clearTimeout(timer); timer = setTimeout(validate, 400); });",
  "  byId('new').addEventListener('click', function () {",
  "    var example = { name: 'nightly-ops', trigger: { cron: '0 2 * * *' }, steps: [",
  "      { run: 'request', with: { text: 'summarize errors in the app log from the last 24 hours' } },",
  "      { if: 'steps.0.failed', run: 'notify.app', with: { title: 'nightly-ops', text: 'The nightly summary failed', level: 'warning' } }",
  '    ] };',
  "    src.value = JSON.stringify(example, null, 2); nameBox.value = ''; plan.textContent = ''; say(''); validate();",
  '  });',
  "  byId('save').addEventListener('click', function () {",
  "    var name = nameBox.value.trim(); if (!name) { say('Give it a name first (a-z, 0-9 and -).', 'bad'); nameBox.focus(); return; }",
  "    post('/api/workflows/save', { name: name, source: src.value }).then(function (r) {",
  "      if (r.body.ok) { say('Saved ' + name + '.json.', 'good'); loadList(); } else { say('Not saved: ' + (r.body.errors || [r.body.message]).join('; '), 'bad'); }",
  "    }).catch(function () { say('Could not save it.', 'bad'); });",
  '  });',
  "  byId('dry').addEventListener('click', function () {",
  "    var name = nameBox.value.trim(); if (!name) { say('Dry run works on a saved workflow: save it first.', 'bad'); return; }",
  "    post('/api/workflows/dry-run', { name: name }).then(function (r) {",
  "      if (r.status === 200) { plan.textContent = r.body.text; say('Dry run: nothing was run.'); } else { say(r.body.message || 'Dry run failed.', 'bad'); }",
  "    }).catch(function () { say('Dry run failed.', 'bad'); });",
  '  });',
  '  loadList();',
  '})();',
  '',
].join(NL);

type BodyResult = { ok: true; body: string } | { ok: false; status: number; message: string };

function readBody(req: http.IncomingMessage): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (result: BodyResult): void => {
      if (done) return;
      done = true;
      resolve(result);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_WORKFLOW_BODY_BYTES) {
        finish({ ok: false, status: 413, message: 'The body is larger than ' + MAX_WORKFLOW_BODY_BYTES / 1024 + ' KB.' });
        req.resume();
        return;
      }
      if (!done) chunks.push(chunk);
    });
    req.on('end', () => finish({ ok: true, body: Buffer.concat(chunks).toString('utf-8') }));
    req.on('error', () => finish({ ok: false, status: 400, message: 'The body could not be read.' }));
  });
}

function isJson(header: string | undefined): boolean {
  return header !== undefined && (header.split(';')[0] ?? '').trim().toLowerCase() === 'application/json';
}

export class WorkflowEditorController {
  constructor(private readonly source: WorkflowEditorSource) {}

  static handles(pathname: string): boolean {
    return pathname === WORKFLOW_PATHS.page || pathname === WORKFLOW_PATHS.script || pathname === WORKFLOW_PATHS.list || pathname.startsWith(WORKFLOW_PATHS.list + '/');
  }

  /** Called by the dashboard only for a signed-in token-file session. */
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, context: WorkflowEditorContext): void {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    if (pathname === WORKFLOW_PATHS.page || pathname === WORKFLOW_PATHS.script || pathname === WORKFLOW_PATHS.list) {
      if (method !== 'GET' && method !== 'HEAD') {
        req.resume();
        this.send(res, 405, 'Method not allowed.', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' });
        return;
      }
      if (pathname === WORKFLOW_PATHS.page) this.send(res, 200, renderWorkflowPage(context.csrfToken), 'text/html; charset=utf-8');
      else if (pathname === WORKFLOW_PATHS.script) this.send(res, 200, WORKFLOW_SCRIPT, 'application/javascript; charset=utf-8');
      else this.sendJson(res, 200, { workflows: this.source.list() });
      return;
    }
    if (pathname === WORKFLOW_PATHS.validate || pathname === WORKFLOW_PATHS.save || pathname === WORKFLOW_PATHS.dryRun) {
      if (method !== 'POST') {
        req.resume();
        this.sendJson(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: 'POST' });
        return;
      }
      void this.post(req, res, pathname, context).catch((err: unknown) => {
        logger.warn('Workflow editor request failed', { reason: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) this.sendJson(res, 500, { error: 'internal', message: 'Internal error.' });
        else res.end();
      });
      return;
    }
    req.resume();
    this.sendJson(res, 404, { error: 'not_found', message: 'Not found.' });
  }

  /** Exact Origin, the session's CSRF token, JSON, the size cap, then the JSON itself. */
  private async post(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, context: WorkflowEditorContext): Promise<void> {
    const origin = req.headers.origin;
    if (origin === undefined || !context.origins.includes(origin)) {
      req.resume();
      this.sendJson(res, 403, { error: 'origin', message: 'Refused: the request did not come from this dashboard.' });
      return;
    }
    const csrf = req.headers[WORKFLOW_CSRF_HEADER];
    if (typeof csrf !== 'string' || !sameSecret(csrf, context.csrfToken)) {
      req.resume();
      this.sendJson(res, 403, { error: 'csrf', message: 'Refused: missing or wrong CSRF token. Reload the page.' });
      return;
    }
    if (!isJson(req.headers['content-type'])) {
      req.resume();
      this.sendJson(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.sendJson(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let fields: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body.body) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      fields = parsed as Record<string, unknown>;
    } catch {
      this.sendJson(res, 400, { error: 'json', message: 'The body must be a JSON object.' });
      return;
    }
    if (pathname === WORKFLOW_PATHS.validate) {
      const source = fields['source'];
      if (typeof source !== 'string') {
        this.sendJson(res, 400, { error: 'source', message: 'Send { "source": "<workflow JSON>" }.' });
        return;
      }
      this.sendJson(res, 200, this.source.validate(source));
      return;
    }
    const name = fields['name'];
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      this.sendJson(res, 400, { error: 'name', message: 'A workflow name is a-z, 0-9 and -, up to 48 characters.' });
      return;
    }
    if (pathname === WORKFLOW_PATHS.save) {
      const source = fields['source'];
      if (typeof source !== 'string') {
        this.sendJson(res, 400, { error: 'source', message: 'Send { "name": ..., "source": "<workflow JSON>" }.' });
        return;
      }
      const saved = this.source.save(name, source);
      this.sendJson(res, saved.ok ? 200 : 422, saved);
      return;
    }
    const text = this.source.dryRun(name);
    if (text === undefined) {
      this.sendJson(res, 404, { error: 'not_found', message: 'No saved workflow "' + name + '".' });
      return;
    }
    this.sendJson(res, 200, { text });
  }

  private send(res: http.ServerResponse, status: number, body: string, contentType: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { ...TERMINAL_SECURITY_HEADERS, 'Content-Type': contentType, ...extra });
    res.end(body);
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    this.send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', extra);
  }
}
