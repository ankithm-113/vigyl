import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLocalDevUrl } from './config';
import type { License } from './db';
import { deriveKey, hashKey } from './keys';
import { escapeHtml } from './pages';
import { codeFor, CREDIT_CAP, referralStats } from './referrals';
import { isEmail, sendLicenseEmail, type Dependencies } from './webhook';

// Customer portal: sign in with GitHub, see the licences bought with one of
// the account's verified emails, and have a key mailed again to the address
// on the licence. A key, its hash, a subscription, customer or team id never
// appears in a page. The build guide's version returned the key for any email
// with no authentication; this replaces it.

export interface GitHubEndpoints {
  authorize: string;
  token: string;
  api: string;
  timeoutMs: number;
}

export const GITHUB: GitHubEndpoints = {
  authorize: 'https://github.com/login/oauth/authorize',
  token: 'https://github.com/login/oauth/access_token',
  api: 'https://api.github.com',
  timeoutMs: 10_000,
};

// Tests and local runs swap GitHub for a fake. Nothing in the environment can
// set these: main() never passes them, so production always talks to GitHub.
export interface PortalHooks {
  github?: { fetch?: typeof fetch; endpoints?: GitHubEndpoints };
}

export type ReadForm = (request: IncomingMessage) => Promise<URLSearchParams>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STATE_TTL = 10 * MINUTE;
const SESSION_TTL = HOUR;
const MAX_STATES = 1000;
const MAX_SESSIONS = 1000;
const MAX_EMAILS = 20;
export const RESEND_LIMIT = 3;
const RESEND_WINDOW = HOUR;
const USER_AGENT = 'vigyl-billing-portal';
// 32 random bytes in base64url. Anything else in a cookie is ignored.
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const random = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest();
const hex = (value: string) => digest(value).toString('hex');
// Equal-length digests make the comparison constant time for any inputs.
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export interface Session {
  idHash: string;
  emails: string[];
  csrf: string;
}

// The session cookie's name, shared with the MSP API (msp.ts), which accepts
// only a portal session.
export function portalCookieName(config: { publicUrl: string }): string {
  return isLocalDevUrl(config.publicUrl) ? 'vigyl_session' : '__Host-vigyl_session';
}

export function readPortalSession(db: Dependencies['db'], request: IncomingMessage, cookieName: string,
    now: number): Session | undefined {
  const id = readCookie(request, cookieName);
  if (!id) return undefined;
  const idHash = hex(id);
  const row = db.prepare('SELECT emails, csrf FROM portal_sessions WHERE id_hash = ? AND expires_at > ?')
    .get(idHash, now) as { emails: string; csrf: string } | undefined;
  if (!row) return undefined;
  return { idHash, emails: JSON.parse(row.emails) as string[], csrf: row.csrf };
}

/** Constant time for any two strings. */
export function sameSecret(a: string, b: string): boolean {
  return same(a, b);
}

function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) {
      const value = part.slice(at + 1).trim();
      return TOKEN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

// Shared with the part 2 portal pages (growth-portal.ts).
export function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | Vigyl</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #000000; color: #fff; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; line-height: 1.6; }
    main { max-width: 760px; margin: 0 auto; padding: 48px 20px; }
    h1, h2 { line-height: 1.2; }
    a { color: inherit; text-underline-offset: 4px; }
    section { border: 1px solid #555; border-radius: 8px; padding: 20px; margin: 16px 0; }
    section h2 { margin: 0 0 8px; }
    dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0 0 12px; }
    dd { margin: 0; overflow-wrap: anywhere; }
    form { display: inline-block; margin: 8px 8px 0 0; }
    button { font: inherit; padding: 10px; border: 1px solid #fff; border-radius: 4px; background: #fff; color: #000000; cursor: pointer; font-weight: bold; }
    ul { padding-left: 20px; }
    [role="alert"] { border: 1px solid #fff; padding: 12px; }
  </style>
</head>
<body>
<main>
${content}
</main>
</body>
</html>`;
}

export function createPortalHandler(deps: Dependencies & PortalHooks, readForm: ReadForm) {
  const { config, db, mailer, clock } = deps;
  const clientId = config.githubClientId;
  const clientSecret = config.githubClientSecret;
  if (!clientId || !clientSecret) return;
  const fetchGitHub = deps.github?.fetch ?? fetch;
  const endpoints = deps.github?.endpoints ?? GITHUB;
  const origin = new URL(config.publicUrl).origin;
  const callbackUrl = config.publicUrl + '/auth/github/callback';
  const local = isLocalDevUrl(config.publicUrl);
  // The __Host- prefix makes the browser refuse a cookie set by a subdomain
  // or without Secure; plain http on localhost cannot use it.
  const sessionCookie = portalCookieName(config);
  const stateCookie = local ? 'vigyl_oauth_state' : '__Host-vigyl_oauth_state';
  // The sign-in form posts to our own /auth/github, which answers 303 to
  // GitHub. Chrome applies form-action to every hop of a form's redirect
  // chain, so GitHub's origin must be allowed here or the login is blocked.
  const csp = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' " +
    new URL(endpoints.authorize).origin + "; base-uri 'none'; frame-ancestors 'none'";

  function cookie(name: string, value: string, maxAgeSeconds: number): string {
    return [name + '=' + value, 'Path=/', 'Max-Age=' + maxAgeSeconds, 'HttpOnly', 'SameSite=Lax',
      ...(local ? [] : ['Secure'])].join('; ');
  }

  const common = {
    'X-Content-Type-Options': 'nosniff',
    // The callback URL carries ?code; it must never leave in a Referer.
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };

  function send(response: ServerResponse, status: number, title: string, content: string,
      cookies: string[] = []): void {
    response.writeHead(status, {
      ...common,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'X-Frame-Options': 'DENY',
      ...(cookies.length ? { 'Set-Cookie': cookies } : {}),
    });
    response.end(page(title, content));
  }

  function redirect(response: ServerResponse, location: string, cookies: string[] = []): void {
    response.writeHead(303, { ...common, Location: location, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    response.end();
  }

  const back = '<p><a href="/account">Back to your account</a></p>';

  function cleanup(now: number): void {
    db.prepare('DELETE FROM portal_states WHERE expires_at <= ?').run(now);
    db.prepare('DELETE FROM portal_sessions WHERE expires_at <= ?').run(now);
    db.prepare('DELETE FROM portal_resends WHERE sent_at <= ?').run(now - RESEND_WINDOW);
  }

  // Keeps the newest rows so one more fits; the oldest give way first.
  function cap(table: 'portal_states' | 'portal_sessions', column: string, limit: number): void {
    const { n } = db.prepare('SELECT count(*) AS n FROM ' + table).get() as { n: number };
    if (n < limit) return;
    db.prepare('DELETE FROM ' + table + ' WHERE ' + column + ' IN (SELECT ' + column + ' FROM ' + table +
      ' ORDER BY expires_at, ' + column + ' LIMIT ?)').run(n - limit + 1);
  }

  function session(request: IncomingMessage, now: number): Session | undefined {
    return readPortalSession(db, request, sessionCookie, now);
  }

  // Emails are ASCII (isEmail), so SQLite's lower() and toLowerCase() agree.
  function licences(current: Session): License[] {
    return db.prepare(`
      SELECT * FROM licenses WHERE lower(email) IN (SELECT value FROM json_each(?))
      ORDER BY valid_until DESC, key_hash
    `).all(JSON.stringify(current.emails)) as unknown as License[];
  }

  // An opaque per-session name for a licence: an HMAC keyed by this session's
  // stored id hash, so it means nothing in another session or to anyone else.
  function handle(current: Session, license: License): string {
    return createHmac('sha256', current.idHash).update('licence ' + license.key_hash).digest('base64url');
  }

  const isCurrent = (license: License, now: number) => !!license.active && Date.parse(license.valid_until) > now;

  // Shown only inside a licence this session's verified emails already list,
  // and only while the licence is current and referrals are configured. The
  // code is made on first view; it is meant to be shared, so it is no secret.
  function referralSection(license: License, now: number): string {
    if (!config.stripeReferralCoupon || !isCurrent(license, now)) return '';
    const code = codeFor(db, license.subscription_id, new Date(now).toISOString());
    const link = config.publicUrl + '/r/' + code;
    const stats = referralStats(db, license.subscription_id);
    return `<h3>Referrals</h3>
  <dl>
    <dt>Code</dt><dd><code>${escapeHtml(code)}</code></dd>
    <dt>Link</dt><dd><code>${escapeHtml(link)}</code></dd>
    <dt>Referred</dt><dd>${stats.referred}</dd>
    <dt>Credited</dt><dd>${stats.credited}</dd>
    <dt>Pending</dt><dd>${stats.pending}</dd>
    <dt>Not credited</dt><dd>${stats.notCredited}</dd>
  </dl>
  <p>A new subscriber through this link gets the referral discount at checkout. When their first invoice is paid,
  this subscription's Stripe balance is credited one month of its plan, at most ${CREDIT_CAP} credits in any 365 days.</p>
  `;
  }

  function accountPage(response: ServerResponse, current: Session, now: number): void {
    const found = licences(current);
    const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(current.csrf)}">`;
    const logout = `<form method="POST" action="/account/logout">${csrf}<button type="submit">Sign out</button></form>`;
    if (!found.length) {
      send(response, 200, 'Your account', `<h1>Vigyl / Account</h1>
<p>No licence matches the verified emails on your GitHub account:</p>
<ul>${current.emails.map(email => `<li>${escapeHtml(email)}</li>`).join('')}</ul>
<p>A licence is listed here when it was bought with one of these addresses.</p>
${logout}`);
      return;
    }
    const sections = found.map(license => {
      const active = isCurrent(license, now);
      return `<section>
  <h2>${escapeHtml(license.plan.toUpperCase())}${license.team_id === null ? '' : ' | Team'}</h2>
  <dl>
    <dt>Email</dt><dd>${escapeHtml(license.email)}</dd>
    <dt>Seats</dt><dd>${license.plan === 'enterprise' ? 'Unlimited' : escapeHtml(String(license.seats))}</dd>
    <dt>Valid until</dt><dd>${escapeHtml(license.valid_until.slice(0, 10))}</dd>
    <dt>Status</dt><dd>${active ? 'Active' : 'Not active'}</dd>
  </dl>
  ${referralSection(license, now)}${active ? `<form method="POST" action="/account/resend">${csrf}<input type="hidden" name="licence" value="${escapeHtml(handle(current, license))}"><button type="submit">Email my key again</button></form>` : ''}
</section>`;
    }).join(String.fromCharCode(10));
    send(response, 200, 'Your account', `<h1>Vigyl / Account</h1>
<p>Licences bought with a verified email on your GitHub account. Keys are never shown here: a re-sent key goes to the licence's email.</p>
${sections}
${logout}`);
  }

  async function githubEmails(code: string): Promise<string[]> {
    const exchange = await fetchGitHub(endpoints.token, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(endpoints.timeoutMs),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body: new URLSearchParams({ client_id: clientId!, client_secret: clientSecret!, code, redirect_uri: callbackUrl }).toString(),
    });
    if (!exchange.ok) throw new Error();
    const grant: unknown = await exchange.json();
    const accessToken = grant && typeof grant === 'object' ? (grant as Record<string, unknown>).access_token : undefined;
    if (typeof accessToken !== 'string' || !accessToken) throw new Error();
    // The token lives only in this function: it is never stored or logged.
    const listed = await fetchGitHub(endpoints.api + '/user/emails', {
      redirect: 'error', signal: AbortSignal.timeout(endpoints.timeoutMs),
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + accessToken,
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': USER_AGENT },
    });
    if (!listed.ok) throw new Error();
    const entries: unknown = await listed.json();
    if (!Array.isArray(entries)) throw new Error();
    const emails = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const { email, verified } = entry as Record<string, unknown>;
      // Only an address GitHub has verified proves ownership. Primary or not.
      if (verified === true && isEmail(email)) emails.add(email.toLowerCase());
    }
    return [...emails].slice(0, MAX_EMAILS);
  }

  // A cross-site page can still submit a form here; browsers send Origin on
  // every POST, so a foreign one is refused before anything else happens.
  function foreign(request: IncomingMessage): boolean {
    const sent = request.headers.origin;
    return sent !== undefined && sent !== origin;
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    let url: URL;
    try {
      url = new URL(request.url ?? '', 'http://x');
    } catch {
      return false;
    }
    const route = request.method + ' ' + url.pathname;
    if (!['GET /account', 'POST /auth/github', 'GET /auth/github/callback', 'POST /account/resend',
      'POST /account/logout'].includes(route)) return false;
    const now = clock().getTime();
    cleanup(now);

    if (route.startsWith('POST ')) {
      const form = await readForm(request);
      if (foreign(request)) {
        send(response, 403, 'Not allowed', '<h1>This request came from another site and was refused.</h1>' + back);
        return true;
      }

      if (route === 'POST /auth/github') {
        const state = random();
        cap('portal_states', 'state_hash', MAX_STATES);
        db.prepare('INSERT INTO portal_states (state_hash, expires_at) VALUES (?, ?)').run(hex(state), now + STATE_TTL);
        const target = new URL(endpoints.authorize);
        target.search = new URLSearchParams({
          client_id: clientId, redirect_uri: callbackUrl, scope: 'read:user user:email', state,
        }).toString();
        redirect(response, target.href, [cookie(stateCookie, state, STATE_TTL / 1000)]);
        return true;
      }

      const current = session(request, now);
      if (!current) {
        send(response, 403, 'Signed out', '<h1>Your session has ended. Sign in again.</h1>' + back);
        return true;
      }
      if (!same(form.get('csrf') ?? '', current.csrf)) {
        send(response, 403, 'Not allowed', '<h1>This form has expired. Open your account page again.</h1>' + back);
        return true;
      }

      if (route === 'POST /account/logout') {
        db.prepare('DELETE FROM portal_sessions WHERE id_hash = ?').run(current.idHash);
        redirect(response, '/account', [cookie(sessionCookie, '', 0)]);
        return true;
      }

      // POST /account/resend: only a licence of this session's verified emails
      // can be named, because the handle is looked up among those alone.
      const wanted = form.get('licence') ?? '';
      const license = licences(current).find(candidate => same(handle(current, candidate), wanted));
      if (!license || !isCurrent(license, now)) {
        send(response, 404, 'Not found', '<h1>That licence is not on this account.</h1>' + back);
        return true;
      }
      const { n } = db.prepare('SELECT count(*) AS n FROM portal_resends WHERE key_hash = ? AND sent_at > ?')
        .get(license.key_hash, now - RESEND_WINDOW) as { n: number };
      if (n >= RESEND_LIMIT) {
        send(response, 429, 'Too many requests',
          '<h1>This key was already sent three times in the last hour. Try again later.</h1>' + back);
        return true;
      }
      const key = deriveKey(config.licenseKeySecret, license.subscription_id);
      // A changed derivation secret must never cause a different key to be mailed.
      if (hashKey(key) !== license.key_hash) {
        console.error('Portal re-send refused: licence key mismatch');
        send(response, 500, 'Not sent', '<h1>The key could not be sent. Contact hello@vigyl.dev.</h1>' + back);
        return true;
      }
      // Counted before sending, so a failing mail server is not retried without limit.
      db.prepare('INSERT INTO portal_resends (key_hash, sent_at) VALUES (?, ?)').run(license.key_hash, now);
      try {
        await sendLicenseEmail(config, mailer, license, key);
      } catch {
        console.error('Portal re-send email delivery failed');
        send(response, 502, 'Not sent', '<h1>The email could not be sent right now. Try again later.</h1>' + back);
        return true;
      }
      send(response, 200, 'Key sent', `<h1>Sent to ${escapeHtml(license.email)}</h1>
<p>Check your spam folder if it does not arrive within a few minutes.</p>${back}`);
      return true;
    }

    if (route === 'GET /account') {
      const current = session(request, now);
      if (current) {
        accountPage(response, current, now);
        return true;
      }
      send(response, 200, 'Sign in', `<h1>Vigyl / Account</h1>
<p>Sign in with the GitHub account whose verified email you used at checkout to see your licences.</p>
<form method="POST" action="/auth/github"><button type="submit">Sign in with GitHub</button></form>`,
      readCookie(request, sessionCookie) ? [cookie(sessionCookie, '', 0)] : []);
      return true;
    }

    // GET /auth/github/callback. The state must match the one in this
    // browser's cookie and still be stored here; it is then used up.
    const clearState = cookie(stateCookie, '', 0);
    const invalid = () => send(response, 400, 'Sign-in failed',
      '<h1>This sign-in link is not valid or has expired. Start again.</h1>' + back, [clearState]);
    const state = url.searchParams.get('state');
    const expected = readCookie(request, stateCookie);
    if (!state || !expected || !same(state, expected)) {
      invalid();
      return true;
    }
    const used = db.prepare('DELETE FROM portal_states WHERE state_hash = ? AND expires_at > ?').run(hex(state), now);
    const code = url.searchParams.get('code');
    if (!used.changes || !code || code.length > 512) {
      invalid();
      return true;
    }
    let emails: string[];
    try {
      emails = await githubEmails(code);
    } catch {
      // Fixed text only: an error from fetch could carry request details.
      console.error('GitHub sign-in failed');
      send(response, 502, 'Sign-in failed', '<h1>GitHub sign-in did not complete. Try again.</h1>' + back, [clearState]);
      return true;
    }
    if (!emails.length) {
      send(response, 200, 'No verified email', `<h1>Your GitHub account has no verified email.</h1>
<p>Verify an email in your GitHub settings, then sign in again.</p>${back}`, [clearState]);
      return true;
    }
    const id = random();
    const at = clock().getTime();
    cleanup(at);
    cap('portal_sessions', 'id_hash', MAX_SESSIONS);
    db.prepare('INSERT INTO portal_sessions (id_hash, emails, csrf, expires_at) VALUES (?, ?, ?, ?)')
      .run(hex(id), JSON.stringify(emails), random(), at + SESSION_TTL);
    redirect(response, '/account', [clearState, cookie(sessionCookie, id, SESSION_TTL / 1000)]);
    return true;
  };
}
