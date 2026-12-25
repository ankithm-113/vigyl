/**
 * Part 3, features 162-163: the controller behind the computer-use fallback
 * and the browser agent. A scaffold, off by default (board X-15): it is the
 * last resort after an API and an MCP server, and the one place an agent can
 * press buttons that were built for people.
 *
 * What holds, whatever the driver:
 *
 *   - **Allow-list.** A desktop session drives only the apps in
 *     computer_use.allow_apps; a browser session opens only URLs under
 *     browser_agent.allow_urls. The location is checked before every step
 *     and again after it: a redirect or a new window outside the list ends
 *     the session.
 *   - **Step cap.** Every attempted step counts, refused ones included. At
 *     the cap the session closes.
 *   - **Every change asks first.** A step is read-only only when it is on the
 *     closed list READ_ACTIONS (look, read, screenshot, scroll), a navigation
 *     inside the allow-list, or (browser) a click on a plain link to an
 *     allow-listed address. Every other click, any typing and any key press
 *     is a change and waits for a person's approval (GuiApprovalGate). A
 *     denied or expired approval means the step does not run.
 *   - **Recorded.** Each step writes a screenshot before and after into
 *     .vigyl/recordings/gui/<session>/ (0600 files, 0700 folders) and one
 *     line of steps.jsonl. Typed text is recorded as its length only.
 *
 * Real desktop drivers are not part of Vigyl (docs/COMPUTER-USE.md says how
 * one plugs in). The browser driver speaks the Chrome DevTools Protocol to a
 * Chrome on loopback (browser-agent.ts).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ApprovalStore, type ApprovalOwner, type PendingApproval } from './hitl';
import { logger } from './logger';

export type GuiActionKind = 'observe' | 'read_text' | 'screenshot' | 'scroll' | 'navigate' | 'focus_app' | 'click' | 'type' | 'key';

/** One thing the agent wants to do on the screen. */
export interface GuiAction {
  kind: GuiActionKind;
  /** click / type / read_text: the element (a CSS selector for the browser, a driver reference on the desktop). */
  target?: string;
  /** type: the text. Never recorded, only its length. */
  text?: string;
  /** key: the key name ("Enter", "Tab"). */
  key?: string;
  /** navigate: the address. */
  url?: string;
  /** focus_app: the app name as the driver reports it. */
  app?: string;
  /** scroll: pixels down (negative: up). */
  dy?: number;
}

/** What the driver says about an element before a click. */
export interface GuiElementInfo {
  /** button, link, input, checkbox, ... as the driver sees it. */
  role: string;
  /** The element is inside a form. */
  inForm: boolean;
  /** A click would submit something: a submit button, a button in a form, an input of type submit or image. */
  submits: boolean;
  /** Short visible label for the approval card. */
  label: string;
  /** A plain link's resolved address. */
  href?: string;
}

export interface GuiLocation {
  /** The foreground app (desktop). */
  app?: string;
  /** The page address (browser). */
  url?: string;
}

/**
 * The one interface a driver implements. A fake in the tests; the CDP driver
 * in browser-agent.ts; a desktop automation library for computer use, which
 * Vigyl does not ship.
 */
export interface GuiDriver {
  readonly kind: 'desktop' | 'browser';
  location(): Promise<GuiLocation>;
  /** PNG bytes of the screen or page as it is now. */
  screenshot(): Promise<Buffer>;
  /** The element a click or typing would hit, or undefined when it is not there. */
  describe(target: string): Promise<GuiElementInfo | undefined>;
  /** Do it. Only called after the controller's checks and, for a change, an approval. */
  perform(action: GuiAction): Promise<{ text?: string }>;
  close(): Promise<void>;
}

/** The read-only actions. Anything not here, and not a permitted navigation or link click, is a change. */
export const READ_ACTIONS: ReadonlySet<GuiActionKind> = new Set<GuiActionKind>(['observe', 'read_text', 'screenshot', 'scroll']);

export type StepVerdict = 'read' | 'change';

export interface GuiStepSubject {
  sessionId: string;
  step: number;
  driver: 'desktop' | 'browser';
  /** What the approval card shows: "click Save (button in a form) on https://..." */
  summary: string;
  location: GuiLocation;
  /** The before screenshot, for the card. */
  screenshot?: string;
}

export type GateAnswer = 'approved' | 'denied' | 'expired';

/** Who says yes to a change. The default is an ApprovalStore (GuiApprovalStoreGate). */
export interface GuiApprovalGate {
  request(subject: GuiStepSubject, owner: ApprovalOwner | undefined): Promise<GateAnswer>;
}

export interface StepRecord {
  n: number;
  at: string;
  action: GuiActionKind;
  target?: string;
  url?: string;
  app?: string;
  /** Typed text is never written down, only how long it was. */
  textLength?: number;
  key?: string;
  verdict: StepVerdict | 'refused';
  outcome: 'done' | 'denied' | 'expired' | 'refused' | 'failed';
  reason?: string;
  location: GuiLocation;
  before?: string;
  after?: string;
}

export type StepOutcome =
  | { ok: true; verdict: StepVerdict; text?: string; record: StepRecord }
  | { ok: false; code: 'closed' | 'step_cap' | 'not_allowed' | 'left_allow_list' | 'missing_element' | 'denied' | 'expired' | 'failed'; reason: string; record?: StepRecord };

// ---------------------------------------------------------------------------
// The allow-list
// ---------------------------------------------------------------------------

export interface GuiAllowList {
  apps?: readonly string[];
  urls?: readonly string[];
}

/** Case-insensitive exact app name. */
export function appAllowed(app: string | undefined, allow: GuiAllowList): boolean {
  if (typeof app !== 'string' || app.trim() === '') return false;
  const wanted = app.trim().toLowerCase();
  return (allow.apps ?? []).some((entry) => entry.trim().toLowerCase() === wanted);
}

/**
 * Same origin as an entry and a path under its path. "https://grafana.example.com/d/"
 * allows /d/abc but not /admin, and never https://grafana.example.com.evil.net.
 * Credentials in the address, or anything but http(s), are refused.
 */
export function urlAllowed(raw: string | undefined, allow: GuiAllowList): boolean {
  if (typeof raw !== 'string' || raw === '') return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  for (const entry of allow.urls ?? []) {
    let base: URL;
    try {
      base = new URL(entry);
    } catch {
      continue;
    }
    if (base.origin !== url.origin) continue;
    const prefix = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
    // "/app/" allows "/app" itself, "/app/x" and below; never "/apple".
    if (base.pathname === '/' || url.pathname === base.pathname || url.pathname + '/' === prefix || url.pathname.startsWith(prefix)) return true;
  }
  return false;
}

/** Inside the allow-list: the app for a desktop session, the page for a browser one. */
export function locationAllowed(kind: 'desktop' | 'browser', where: GuiLocation, allow: GuiAllowList): boolean {
  if (kind === 'desktop') return appAllowed(where.app, allow);
  // about:blank is where a fresh tab starts; nothing can be done on it.
  if (where.url === 'about:blank') return true;
  return urlAllowed(where.url, allow);
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Read or change. Fails closed: an unknown action, an element the driver
 * cannot describe, a button, anything in a form, or a link that leaves the
 * allow-list is a change (or refused, for the link).
 */
export function classify(kind: 'desktop' | 'browser', action: GuiAction, element: GuiElementInfo | undefined, allow: GuiAllowList): StepVerdict {
  if (READ_ACTIONS.has(action.kind)) return 'read';
  if (action.kind === 'navigate') return kind === 'browser' && urlAllowed(action.url, allow) ? 'read' : 'change';
  if (action.kind === 'focus_app') return kind === 'desktop' && appAllowed(action.app, allow) ? 'read' : 'change';
  if (action.kind === 'click' && kind === 'browser' && element !== undefined) {
    const plainLink = element.role === 'link' && !element.inForm && !element.submits && urlAllowed(element.href, allow);
    if (plainLink) return 'read';
  }
  return 'change';
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

export const GUI_RECORDINGS_DIR = path.join('recordings', 'gui');

const SESSION_ID = new RegExp('^[a-f0-9-]{36}$');

export class GuiRecorder {
  readonly dir: string;

  constructor(stateDir: string, readonly sessionId: string) {
    if (!SESSION_ID.test(sessionId)) throw new Error('not a session id');
    this.dir = path.join(stateDir, GUI_RECORDINGS_DIR, sessionId);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Write one screenshot; returns its file name (inside the session folder). */
  screenshot(step: number, when: 'before' | 'after', png: Buffer): string {
    const name = String(step).padStart(3, '0') + '-' + when + '.png';
    fs.writeFileSync(path.join(this.dir, name), png, { mode: 0o600 });
    return name;
  }

  step(record: StepRecord): void {
    fs.appendFileSync(path.join(this.dir, 'steps.jsonl'), JSON.stringify(record) + String.fromCharCode(10), { mode: 0o600 });
  }

  /** The steps as written, for the player and the tests. */
  steps(): StepRecord[] {
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.dir, 'steps.jsonl'), 'utf8');
    } catch {
      return [];
    }
    return text
      .split(String.fromCharCode(10))
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as StepRecord);
  }
}

// ---------------------------------------------------------------------------
// The approval gate on an ApprovalStore
// ---------------------------------------------------------------------------

/**
 * Each change becomes a pending approval with the session's owner, the same
 * single-use, expiring, owner-checked store every other approval uses. The
 * step waits on it; approve() and deny() settle it. Nothing else can.
 */
export class GuiApprovalStoreGate implements GuiApprovalGate {
  readonly store: ApprovalStore<GuiStepSubject>;
  private readonly waiting = new Map<string, { resolve: (answer: GateAnswer) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly timeoutSeconds: number) {
    this.store = new ApprovalStore<GuiStepSubject>(timeoutSeconds, (subject) => 'gui step ' + subject.step + ': ' + subject.summary);
  }

  request(subject: GuiStepSubject, owner: ApprovalOwner | undefined): Promise<GateAnswer> {
    const approval = this.store.create(subject, ['a screen action that changes something always asks first'], owner);
    return new Promise<GateAnswer>((resolve) => {
      // Not unref'd: the step's promise depends on it.
      const timer = setTimeout(() => this.settle(approval.id, 'expired'), Math.max(0, this.timeoutSeconds) * 1000);
      this.waiting.set(approval.id, { resolve, timer });
    });
  }

  /** The owner said yes. False when it was not theirs or not pending. */
  approve(id: string, owner: ApprovalOwner | undefined): boolean {
    const claim = this.store.claim(id, owner);
    if (!claim.ok) return false;
    this.settle(id, 'approved');
    return true;
  }

  deny(id: string, owner: ApprovalOwner | undefined): boolean {
    if (!this.store.deny(id, owner)) return false;
    this.settle(id, 'denied');
    return true;
  }

  pending(): PendingApproval<GuiStepSubject>[] {
    return this.store.list();
  }

  private settle(id: string, answer: GateAnswer): void {
    const entry = this.waiting.get(id);
    if (entry === undefined) return;
    this.waiting.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(answer);
  }
}

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

export interface GuiSessionOptions {
  driver: GuiDriver;
  allow: GuiAllowList;
  maxSteps: number;
  gate: GuiApprovalGate;
  stateDir: string;
  /** Who started it: the only one whose approval counts. */
  owner?: ApprovalOwner;
  now?: () => number;
}

function describeAction(action: GuiAction, element: GuiElementInfo | undefined, where: GuiLocation): string {
  const place = where.url ?? where.app ?? 'the screen';
  switch (action.kind) {
    case 'click':
      return 'click ' + (element === undefined ? 'an element' : '"' + element.label.slice(0, 60) + '" (' + element.role + (element.inForm ? ' in a form' : '') + (element.submits ? ', submits' : '') + ')') + ' on ' + place;
    case 'type':
      return 'type ' + (action.text ?? '').length + ' characters into ' + (element?.label.slice(0, 60) ?? 'a field') + ' on ' + place;
    case 'key':
      return 'press ' + (action.key ?? 'a key') + ' on ' + place;
    case 'navigate':
      return 'open ' + (action.url ?? '');
    case 'focus_app':
      return 'switch to ' + (action.app ?? '');
    default:
      return action.kind + ' on ' + place;
  }
}

export class GuiSession {
  readonly id: string;
  private steps = 0;
  private closed = false;
  readonly recorder: GuiRecorder;
  private readonly now: () => number;

  constructor(private readonly options: GuiSessionOptions) {
    this.id = randomUUID();
    this.recorder = new GuiRecorder(options.stateDir, this.id);
    this.now = options.now ?? Date.now;
  }

  get stepCount(): number {
    return this.steps;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.options.driver.close();
    } catch (err) {
      logger.warn('GUI driver did not close cleanly', { session: this.id, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private base(n: number, action: GuiAction, where: GuiLocation): Omit<StepRecord, 'verdict' | 'outcome'> {
    return {
      n,
      at: new Date(this.now()).toISOString(),
      action: action.kind,
      ...(action.target === undefined ? {} : { target: action.target.slice(0, 200) }),
      ...(action.url === undefined ? {} : { url: action.url.slice(0, 500) }),
      ...(action.app === undefined ? {} : { app: action.app.slice(0, 64) }),
      ...(action.text === undefined ? {} : { textLength: action.text.length }),
      ...(action.key === undefined ? {} : { key: action.key.slice(0, 32) }),
      location: where,
    };
  }

  private refuse(code: Exclude<StepOutcome, { ok: true }>['code'], reason: string, record?: StepRecord): StepOutcome {
    if (record !== undefined) this.recorder.step(record);
    logger.warn('GUI step refused', { session: this.id, code, reason });
    return { ok: false, code, reason, ...(record === undefined ? {} : { record }) };
  }

  async step(action: GuiAction): Promise<StepOutcome> {
    if (this.closed) return { ok: false, code: 'closed', reason: 'This session is closed.' };
    const { driver, allow } = this.options;
    if (this.steps >= this.options.maxSteps) {
      await this.close();
      return this.refuse('step_cap', 'The session reached its cap of ' + this.options.maxSteps + ' steps and was closed.');
    }
    this.steps += 1;
    const n = this.steps;

    const where = await driver.location();
    const before = this.recorder.screenshot(n, 'before', await driver.screenshot());
    const base = this.base(n, action, where);
    if (!locationAllowed(driver.kind, where, allow)) {
      await this.close();
      return this.refuse('left_allow_list', 'The ' + (driver.kind === 'desktop' ? 'app' : 'page') + ' in front is not on the allow-list; the session was closed.', { ...base, before, verdict: 'refused', outcome: 'refused', reason: 'location not allowed' });
    }
    if (action.kind === 'navigate' && (driver.kind !== 'browser' || !urlAllowed(action.url, allow))) {
      return this.refuse('not_allowed', 'That address is not on browser_agent.allow_urls.', { ...base, before, verdict: 'refused', outcome: 'refused', reason: 'url not allowed' });
    }
    if (action.kind === 'focus_app' && (driver.kind !== 'desktop' || !appAllowed(action.app, allow))) {
      return this.refuse('not_allowed', 'That app is not on computer_use.allow_apps.', { ...base, before, verdict: 'refused', outcome: 'refused', reason: 'app not allowed' });
    }

    let element: GuiElementInfo | undefined;
    if ((action.kind === 'click' || action.kind === 'type') && typeof action.target === 'string') {
      element = await driver.describe(action.target);
      if (element === undefined) {
        return this.refuse('missing_element', 'Nothing on the screen matches that target.', { ...base, before, verdict: 'refused', outcome: 'refused', reason: 'no such element' });
      }
      // A link off the allow-list is refused outright, not offered for approval.
      if (action.kind === 'click' && element.role === 'link' && element.href !== undefined && driver.kind === 'browser' && !urlAllowed(element.href, allow)) {
        return this.refuse('not_allowed', 'That link leaves the allow-list.', { ...base, before, verdict: 'refused', outcome: 'refused', reason: 'link not allowed' });
      }
    }

    const verdict = classify(driver.kind, action, element, allow);
    if (verdict === 'change') {
      const subject: GuiStepSubject = { sessionId: this.id, step: n, driver: driver.kind, summary: describeAction(action, element, where), location: where, screenshot: before };
      let answer: GateAnswer;
      try {
        answer = await this.options.gate.request(subject, this.options.owner);
      } catch {
        answer = 'denied';
      }
      if (answer !== 'approved') {
        const record: StepRecord = { ...base, before, verdict, outcome: answer, reason: answer === 'denied' ? 'denied by a person' : 'nobody answered in time' };
        this.recorder.step(record);
        return { ok: false, code: answer, reason: answer === 'denied' ? 'Denied: the step did not run.' : 'The approval expired: the step did not run.', record };
      }
    }

    let result: { text?: string };
    try {
      result = await driver.perform(action);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return this.refuse('failed', 'The driver could not do that: ' + reason.slice(0, 200), { ...base, before, verdict, outcome: 'failed', reason: reason.slice(0, 200) });
    }
    const after = this.recorder.screenshot(n, 'after', await driver.screenshot());
    const landed = await driver.location();
    const record: StepRecord = { ...base, before, after, verdict, outcome: 'done' };
    this.recorder.step(record);
    if (!locationAllowed(driver.kind, landed, allow)) {
      await this.close();
      this.recorder.step({ ...this.base(n, { kind: 'observe' }, landed), verdict: 'refused', outcome: 'refused', reason: 'left the allow-list after the step' });
      return { ok: false, code: 'left_allow_list', reason: 'The step ended outside the allow-list; the session was closed.', record };
    }
    return { ok: true, verdict, ...(result.text === undefined ? {} : { text: result.text }), record };
  }
}

// ---------------------------------------------------------------------------
// The computer_use MCP server's tools (a design: not registered by default)
// ---------------------------------------------------------------------------

/**
 * The tools a computer_use (or browser_agent) MCP server would list. The
 * annotations are what the approval gate reads: only the first three are
 * read-only, and the controller above asks again for every change whatever
 * a server claims.
 */
export const GUI_TOOLS: ReadonlyArray<{ name: string; action: GuiActionKind; readOnlyHint: boolean; destructiveHint: boolean; description: string }> = [
  { name: 'gui_screenshot', action: 'screenshot', readOnlyHint: true, destructiveHint: false, description: 'A screenshot of the session (recorded).' },
  { name: 'gui_read_text', action: 'read_text', readOnlyHint: true, destructiveHint: false, description: 'The visible text of an element or the page.' },
  { name: 'gui_navigate', action: 'navigate', readOnlyHint: true, destructiveHint: false, description: 'Open an address on the allow-list (browser only).' },
  { name: 'gui_click', action: 'click', readOnlyHint: false, destructiveHint: true, description: 'Click an element. Asks first unless it is a plain allow-listed link.' },
  { name: 'gui_type', action: 'type', readOnlyHint: false, destructiveHint: true, description: 'Type into a field. Always asks first.' },
  { name: 'gui_key', action: 'key', readOnlyHint: false, destructiveHint: true, description: 'Press a key. Always asks first.' },
];
