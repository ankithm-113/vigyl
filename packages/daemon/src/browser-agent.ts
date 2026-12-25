/**
 * Part 3, feature 163: the browser agent for SaaS dashboards, a GuiDriver
 * (gui-session.ts) that speaks the Chrome DevTools Protocol over a WebSocket.
 *
 * Off by default (browser_agent.enabled). The operator starts a separate
 * Chrome with its own profile:
 *
 *     chrome --user-data-dir=<a folder only Vigyl uses> --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
 *
 * What this file holds to:
 *
 *   - **Loopback only.** The DevTools address must be 127.0.0.1, localhost or
 *     ::1, and so must the WebSocket address Chrome hands back from
 *     /json/version: a debugging port on the network is a remote shell into
 *     every signed-in tab.
 *   - **Its own tab.** The agent opens a new about:blank target and drives
 *     only that one; it never attaches to a tab the operator is using.
 *     Downloads are denied for the whole browser.
 *   - **Fixed page scripts.** The page is read and clicked with the short
 *     scripts below; the only variable part is a CSS selector passed as a
 *     JSON string. The agent can never run a script of its own.
 *   - **Page text is untrusted.** read_text goes through the injection
 *     shield and comes back fenced.
 *
 * The decisions (allow-list, read or change, approval, recording) are the
 * controller's, in gui-session.ts; this file only does what it is told.
 */
import { isLoopbackHost } from './ws-server';
import { fence } from './supervisor';
import type { GuiAction, GuiDriver, GuiElementInfo, GuiLocation } from './gui-session';

export const CDP_TIMEOUT_MS = 15_000;
/** A screenshot can be a few MB of base64. */
export const CDP_MAX_PAYLOAD = 32 * 1024 * 1024;
export const MAX_SELECTOR_CHARS = 300;
export const MAX_READ_CHARS = 20_000;

/** The DevTools address, or a reason it is refused. */
export function checkDebugUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'ws:') return { ok: false, reason: 'must be http:// or ws://' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'must not carry credentials' };
  if (!isLoopbackHost(url.hostname)) return { ok: false, reason: 'the DevTools port must be on 127.0.0.1' };
  return { ok: true, url };
}

/** A selector the scripts may be given: printable, short, no line breaks. */
export function isSafeSelector(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_SELECTOR_CHARS) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

// The page scripts. Each is a function applied to one JSON string argument.
const DESCRIBE_FN =
  '(function (s) { var el = document.querySelector(s); if (!el) return null;' +
  ' var tag = el.tagName.toLowerCase(); var type = (el.getAttribute("type") || "").toLowerCase();' +
  ' var form = el.closest("form"); var role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag);' +
  ' if (tag === "input" && (type === "submit" || type === "image" || type === "button" || type === "reset")) role = "button";' +
  ' var submits = (tag === "button" && (type === "" || type === "submit") && !!form) || (tag === "input" && (type === "submit" || type === "image"));' +
  ' var label = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || tag).toString().slice(0, 80);' +
  ' var href = tag === "a" && el.href ? String(el.href) : undefined;' +
  ' return { role: role, inForm: !!form, submits: submits, label: label, href: href }; })';
const CLICK_FN = '(function (s) { var el = document.querySelector(s); if (!el) throw new Error("no such element"); el.click(); return true; })';
const TYPE_FN =
  '(function (s, t) { var el = document.querySelector(s); if (!el) throw new Error("no such element"); el.focus();' +
  ' el.value = t; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })';
const READ_FN = '(function (s, n) { var el = s ? document.querySelector(s) : document.body; if (!el) return ""; return String(el.innerText || "").slice(0, n); })';
const SCROLL_FN = '(function (d) { window.scrollBy(0, d); return true; })';

/** The call expression for one of the scripts, arguments JSON-encoded. */
export function pageCall(fn: string, ...args: ReadonlyArray<string | number | null>): string {
  return fn + '(' + args.map((arg) => JSON.stringify(arg)).join(', ') + ')';
}

export const PAGE_SCRIPTS = { DESCRIBE_FN, CLICK_FN, TYPE_FN, READ_FN, SCROLL_FN } as const;

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type WsLike = import('ws').WebSocket;

/** One DevTools WebSocket, request and response by id, flat sessions. */
export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  private constructor(private readonly socket: WsLike, private readonly timeoutMs: number) {
    socket.on('message', (data: unknown) => this.onMessage(String(data)));
    socket.on('close', () => this.failAll(new Error('DevTools connection closed')));
    socket.on('error', (error: Error) => this.failAll(error));
  }

  static async open(wsUrl: string, timeoutMs = CDP_TIMEOUT_MS): Promise<CdpConnection> {
    const checked = checkDebugUrl(wsUrl);
    if (!checked.ok) throw new Error('DevTools WebSocket refused: ' + checked.reason);
    const { WebSocket } = await import('ws');
    const socket = new WebSocket(wsUrl, { maxPayload: CDP_MAX_PAYLOAD, followRedirects: false, handshakeTimeout: timeoutMs });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    return new CdpConnection(socket, timeoutMs);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // Not unref'd: the caller's promise depends on it.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('DevTools did not answer ' + method + ' in time'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.failAll(new Error('DevTools connection closed'));
    try {
      this.socket.close();
    } catch {
      // already gone
    }
  }

  private onMessage(raw: string): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return; // an event; the driver does not subscribe to any
    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error !== undefined) {
      entry.reject(new Error(typeof message.error.message === 'string' ? message.error.message.slice(0, 200) : 'DevTools error'));
      return;
    }
    entry.resolve(typeof message.result === 'object' && message.result !== null ? (message.result as Record<string, unknown>) : {});
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}

/** /json/version's browser WebSocket address, checked to be loopback too. */
export async function browserWebSocketUrl(debugUrl: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const checked = checkDebugUrl(debugUrl);
  if (!checked.ok) throw new Error('browser_agent.debug_url refused: ' + checked.reason);
  if (checked.url.protocol === 'ws:') return checked.url.toString();
  const response = await fetchImpl(new URL('/json/version', checked.url).toString(), { redirect: 'error' });
  if (!response.ok) throw new Error('DevTools answered ' + response.status + ' for /json/version');
  const body = (await response.json()) as { webSocketDebuggerUrl?: unknown };
  if (typeof body.webSocketDebuggerUrl !== 'string') throw new Error('DevTools gave no WebSocket address');
  const ws = checkDebugUrl(body.webSocketDebuggerUrl);
  // Chrome could be told to advertise any host; only loopback is used.
  if (!ws.ok) throw new Error('DevTools WebSocket refused: ' + ws.reason);
  return ws.url.toString();
}

export class CdpBrowserDriver implements GuiDriver {
  readonly kind = 'browser' as const;

  private constructor(
    private readonly cdp: CdpConnection,
    private readonly targetId: string,
    private readonly sessionId: string,
  ) {}

  /** A new tab of its own in the operator's dedicated Chrome. */
  static async open(debugUrl: string, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<CdpBrowserDriver> {
    const wsUrl = await browserWebSocketUrl(debugUrl, options.fetchImpl);
    const cdp = await CdpConnection.open(wsUrl, options.timeoutMs);
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' });
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const targetId = typeof created.targetId === 'string' ? created.targetId : '';
      if (targetId === '') throw new Error('DevTools did not open a tab');
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : '';
      if (sessionId === '') throw new Error('DevTools did not attach to the tab');
      await cdp.send('Page.enable', {}, sessionId);
      return new CdpBrowserDriver(cdp, targetId, sessionId);
    } catch (err) {
      cdp.close();
      throw err;
    }
  }

  private async evaluate(expression: string): Promise<unknown> {
    const reply = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, this.sessionId);
    if (reply.exceptionDetails !== undefined) throw new Error('the page script failed');
    const result = reply.result as { value?: unknown } | undefined;
    return result?.value;
  }

  async location(): Promise<GuiLocation> {
    const href = await this.evaluate('location.href');
    return { url: typeof href === 'string' ? href : 'about:blank' };
  }

  async screenshot(): Promise<Buffer> {
    const reply = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.sessionId);
    return Buffer.from(typeof reply.data === 'string' ? reply.data : '', 'base64');
  }

  async describe(target: string): Promise<GuiElementInfo | undefined> {
    if (!isSafeSelector(target)) return undefined;
    const value = await this.evaluate(pageCall(DESCRIBE_FN, target));
    if (typeof value !== 'object' || value === null) return undefined;
    const v = value as Record<string, unknown>;
    return {
      role: typeof v.role === 'string' ? v.role.slice(0, 32) : 'unknown',
      inForm: v.inForm === true,
      submits: v.submits === true,
      label: typeof v.label === 'string' ? v.label.slice(0, 80) : '',
      ...(typeof v.href === 'string' ? { href: v.href } : {}),
    };
  }

  async perform(action: GuiAction): Promise<{ text?: string }> {
    switch (action.kind) {
      case 'observe':
      case 'screenshot':
        return {};
      case 'navigate':
        await this.cdp.send('Page.navigate', { url: action.url ?? 'about:blank' }, this.sessionId);
        return {};
      case 'scroll':
        await this.evaluate(pageCall(SCROLL_FN, Math.max(-5000, Math.min(5000, Math.trunc(action.dy ?? 600)))));
        return {};
      case 'read_text': {
        if (action.target !== undefined && !isSafeSelector(action.target)) throw new Error('not a usable selector');
        const text = await this.evaluate(pageCall(READ_FN, action.target ?? null, MAX_READ_CHARS));
        return { text: fence(typeof text === 'string' ? text : '', 'browser page text') };
      }
      case 'click':
        if (!isSafeSelector(action.target)) throw new Error('not a usable selector');
        await this.evaluate(pageCall(CLICK_FN, action.target));
        return {};
      case 'type':
        if (!isSafeSelector(action.target)) throw new Error('not a usable selector');
        await this.evaluate(pageCall(TYPE_FN, action.target, (action.text ?? '').slice(0, 2000)));
        return {};
      case 'key': {
        const key = typeof action.key === 'string' && new RegExp('^[A-Za-z0-9]{1,16}$').test(action.key) ? action.key : undefined;
        if (key === undefined) throw new Error('not a usable key');
        await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key }, this.sessionId);
        await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key }, this.sessionId);
        return {};
      }
      default:
        throw new Error('the browser cannot do ' + action.kind);
    }
  }

  async close(): Promise<void> {
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
    } finally {
      this.cdp.close();
    }
  }
}
