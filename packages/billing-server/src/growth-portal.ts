import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLocalDevUrl } from './config';
import { affiliateByEmail, affiliateMoney, affiliateStats, joinAffiliate } from './affiliates';
import { cancelExpertRequest, createExpertRequest, expertRequestsFor, isExpertRequestId, MAX_EXPERT_MINUTES,
  MIN_EXPERT_MINUTES, parseExpertRequest } from './experts';
import { escapeHtml } from './pages';
import { GITHUB, page, portalCookieName, readPortalSession, sameSecret, type PortalHooks, type ReadForm,
  type Session } from './portal';
import { applicationById, applicationsFor, approveApplication, checkMaintainer, isStudentEmail, mailProgramLicence,
  newApplication, parseRepo, recordCheck } from './programs';
import type { Dependencies } from './webhook';

// The part 2 portal pages: the student and open-source programme (110), the
// affiliate dashboard (111) and the expert directory (112). Same sign-in,
// cookies, Origin and CSRF checks as the customer portal (portal.ts); each
// page exists only when its feature is configured.

const MINUTE = 60_000;
const STATE_TTL = 10 * MINUTE;
const TOKEN = new RegExp('^[A-Za-z0-9_-]{43}$');
const NL = String.fromCharCode(10);
const hex = (value: string) => createHash('sha256').update(value).digest('hex');

function money(cents: number, currency: string): string {
  const sign = cents < 0 ? '-' : '';
  return sign + currency.toUpperCase() + ' ' + (Math.abs(cents) / 100).toFixed(2);
}

export function createGrowthPortalHandler(deps: Dependencies & PortalHooks, readForm: ReadForm) {
  const { config, db, mailer, clock } = deps;
  const { programs, affiliate, experts } = config.business;
  if (!config.githubClientId || !config.githubClientSecret || (!programs && !affiliate && !experts.length)) return;
  const clientId = config.githubClientId;
  const clientSecret = config.githubClientSecret;
  const fetchGitHub = deps.github?.fetch ?? fetch;
  const endpoints = deps.github?.endpoints ?? GITHUB;
  const origin = new URL(config.publicUrl).origin;
  const local = isLocalDevUrl(config.publicUrl);
  const sessionCookie = portalCookieName(config);
  const stateCookie = local ? 'vigyl_oss_state' : '__Host-vigyl_oss_state';
  const ossCallback = config.publicUrl + '/auth/github/callback/oss';
  const csp = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' " +
    new URL(endpoints.authorize).origin + "; base-uri 'none'; frame-ancestors 'none'";
  const common = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  const back = '<p><a href="/account">Back to your account</a></p>';

  function cookie(name: string, value: string, maxAgeSeconds: number): string {
    return [name + '=' + value, 'Path=/', 'Max-Age=' + maxAgeSeconds, 'HttpOnly', 'SameSite=Lax',
      ...(local ? [] : ['Secure'])].join('; ');
  }

  function send(response: ServerResponse, status: number, title: string, content: string, cookies: string[] = []): void {
    response.writeHead(status, { ...common, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
      'X-Frame-Options': 'DENY', ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    response.end(page(title, content));
  }

  function redirect(response: ServerResponse, location: string, cookies: string[] = []): void {
    response.writeHead(303, { ...common, Location: location, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    response.end();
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

  const csrfField = (session: Session) => `<input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">`;
  const emailSelect = (session: Session, filter: (email: string) => boolean = () => true) => {
    const options = session.emails.filter(filter).map(email => `<option value="${escapeHtml(email)}">${escapeHtml(email)}</option>`);
    return options.length ? `<select name="email" required>${options.join('')}</select>` : '';
  };

  // ---- 110: student and open-source programme ----

  function programsPage(response: ServerResponse, session: Session, notice?: string): void {
    const list = applicationsFor(db, session.emails);
    const rows = list.map(app => `<li>${escapeHtml(app.kind === 'oss' ? 'Open source' : 'Student')}: ${escapeHtml(app.evidence)}
 (${escapeHtml(app.email)}): ${escapeHtml(app.status)}${app.kind === 'oss' ? ', GitHub check ' + escapeHtml(app.check_result.replace('_', ' ')) : ''}</li>`);
    const students = emailSelect(session, email => isStudentEmail(email, programs!));
    send(response, 200, 'Student and open source', `<h1>Vigyl / Student and open source</h1>
${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}
<p>Verified students and open-source maintainers get a free PRO licence for 12 months, renewable.</p>
<section><h2>Students</h2>
${students ? `<p>Apply with your verified school email (.edu, .ac.&lt;country&gt; or a listed school). A person reviews each application.</p>
<form method="POST" action="/account/programs/student">${csrfField(session)}${students}<button type="submit">Apply</button></form>`
    : '<p>None of the verified emails on your GitHub account is a school address. Add and verify it on GitHub, then sign in again.</p>'}
</section>
<section><h2>Open-source maintainers</h2>
<p>Name a public repository you maintain. GitHub is asked, as you, whether you have admin or maintain permission on it.
${programs!.ossAutoApprove ? 'If you do, the licence is issued at once.' : 'A person then reviews the application.'}</p>
<form method="POST" action="/account/programs/oss">${csrfField(session)}
<label>Repository <input name="repo" placeholder="owner/repo" required maxlength="300"></label>
<label>Licence email ${emailSelect(session)}</label>
<button type="submit">Check with GitHub</button></form>
</section>
${rows.length ? `<h2>Your applications</h2><ul>${rows.join(NL)}</ul>` : ''}
<p>Stored: the email, the repository or email domain, your GitHub login and the decision. Nothing else.</p>
${back}`);
  }

  async function grant(id: string, now: Date): Promise<string> {
    const license = approveApplication(db, config, id, 'auto', now);
    if (!license) return 'This application is no longer pending.';
    const sent = await mailProgramLicence(db, config, mailer, license, now);
    return sent ? 'Approved: your PRO licence key was emailed to ' + license.email + '.'
      : 'Approved, but the key email could not be sent. Contact hello@vigyl.dev.';
  }

  // ---- 111: affiliate dashboard ----

  function affiliatePage(response: ServerResponse, session: Session): void {
    const mine = session.emails.map(email => affiliateByEmail(db, email)).find(found => found !== undefined);
    const share = affiliate!.shareBps / 100;
    if (!mine) {
      send(response, 200, 'Affiliates', `<h1>Vigyl / Affiliates</h1>
<p>Consultants and creators earn ${share}% of what each customer they refer pays, for ${affiliate!.months} months after the
customer's checkout. Payouts are made by hand each month; nothing is paid automatically. A customer who is you
(the same email, Stripe customer or card) earns nothing.</p>
<form method="POST" action="/account/affiliate/join">${csrfField(session)}<label>Payout email ${emailSelect(session)}</label>
<button type="submit">Join</button></form>${back}`);
      return;
    }
    const stats = affiliateStats(db, mine.id);
    const rows = affiliateMoney(db, mine.id).map(row => `<tr><td>${escapeHtml(row.currency.toUpperCase())}</td>
<td>${escapeHtml(money(row.earned_cents, row.currency))}</td><td>${escapeHtml(money(row.paid_cents, row.currency))}</td>
<td>${escapeHtml(money(row.owed_cents, row.currency))}</td></tr>`);
    send(response, 200, 'Affiliates', `<h1>Vigyl / Affiliates</h1>
<dl>
  <dt>Code</dt><dd><code>${escapeHtml(mine.code)}</code></dd>
  <dt>Link</dt><dd><code>${escapeHtml(config.publicUrl + '/r/' + mine.code)}</code></dd>
  <dt>Referred</dt><dd>${stats.referred}</dd>
  <dt>Share</dt><dd>${share}% for ${affiliate!.months} months per customer</dd>
</dl>
${rows.length ? `<table><tr><th>Currency</th><th>Earned</th><th>Paid</th><th>Owed</th></tr>${rows.join(NL)}</table>` : '<p>Nothing earned yet.</p>'}
<p>Owed is earned minus payouts already made by hand. Refunded payments earn nothing.</p>${back}`);
  }

  // ---- 112: expert directory ----

  function expertsPage(response: ServerResponse, session: Session, notice?: string): void {
    const list = experts.map(expert => `<li><strong>${escapeHtml(expert.name)}</strong> (${escapeHtml(expert.rate)}):
 ${escapeHtml(expert.skills.join(', '))}</li>`);
    const options = experts.map(expert => `<option value="${escapeHtml(expert.id)}">${escapeHtml(expert.name)}</option>`).join('');
    const mine = expertRequestsFor(db, session.emails).map(item => `<li>${escapeHtml(item.expert_name)}: ${escapeHtml(item.scope)} for
 ${item.minutes} min, ${escapeHtml(item.status)}${item.status === 'requested' ? ` <form method="POST" action="/account/experts/cancel">${csrfField(session)}<input type="hidden" name="id" value="${escapeHtml(item.id)}"><button type="submit">Cancel</button></form>` : ''}</li>`);
    send(response, 200, 'Experts', `<h1>Vigyl / Experts</h1>
${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}
<p>Ask a DevOps expert for a session. We contact you and the expert to book a time; payment is arranged then, not here.
Nothing gets access to your server from this page: your daemon shows the request, and only when you approve it in your
app does the expert get a grant, limited to the access and minutes below, recorded in the audit log, ending on its own.
You can revoke it at any time.</p>
<ul>${list.join(NL)}</ul>
<form method="POST" action="/account/experts/request">${csrfField(session)}
<label>Expert <select name="expert" required>${options}</select></label>
<label>Access <input name="scope" value="prod:write" required maxlength="140"></label>
<label>Minutes <input name="minutes" type="number" min="${MIN_EXPERT_MINUTES}" max="${MAX_EXPERT_MINUTES}" value="60" required></label>
<label>Licence email ${emailSelect(session)}</label>
<label>Note <input name="note" maxlength="500"></label>
<button type="submit">Request a session</button></form>
${mine.length ? `<h2>Your requests</h2><ul>${mine.join(NL)}</ul>` : ''}${back}`);
  }

  const routes = [
    ...(programs ? ['GET /account/programs', 'POST /account/programs/student', 'POST /account/programs/oss',
      'GET /auth/github/callback/oss'] : []),
    ...(affiliate ? ['GET /account/affiliate', 'POST /account/affiliate/join'] : []),
    ...(experts.length ? ['GET /account/experts', 'POST /account/experts/request', 'POST /account/experts/cancel'] : []),
  ];

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    let url: URL;
    try {
      url = new URL(request.url ?? '', 'http://x');
    } catch {
      return false;
    }
    const route = request.method + ' ' + url.pathname;
    if (!routes.includes(route)) return false;
    const now = clock();
    const time = now.getTime();
    db.prepare('DELETE FROM oss_checks WHERE expires_at <= ?').run(time);

    if (route === 'GET /auth/github/callback/oss') {
      const clear = cookie(stateCookie, '', 0);
      const state = url.searchParams.get('state');
      const expected = readCookie(request, stateCookie);
      const session = readPortalSession(db, request, sessionCookie, time);
      const code = url.searchParams.get('code');
      const row = state && expected && sameSecret(state, expected)
        ? db.prepare('SELECT application_id, session_hash FROM oss_checks WHERE state_hash = ? AND expires_at > ?')
          .get(hex(state), time) as { application_id: string; session_hash: string } | undefined
        : undefined;
      if (row) db.prepare('DELETE FROM oss_checks WHERE state_hash = ?').run(hex(state!));
      if (!row || !session || session.idHash !== row.session_hash || !code || code.length > 512) {
        send(response, 400, 'Check failed', '<h1>This GitHub check is not valid or has expired. Start again.</h1>' + back, [clear]);
        return true;
      }
      const application = applicationById(db, row.application_id);
      if (!application || application.status !== 'pending') {
        send(response, 409, 'Already decided', '<h1>This application was already decided.</h1>' + back, [clear]);
        return true;
      }
      let check;
      try {
        const exchange = await fetchGitHub(endpoints.token, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(endpoints.timeoutMs),
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'vigyl-billing-portal' },
          body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: ossCallback }).toString(),
        });
        if (!exchange.ok) throw new Error();
        const grantBody: unknown = await exchange.json();
        const token = grantBody && typeof grantBody === 'object' ? (grantBody as Record<string, unknown>).access_token : undefined;
        if (typeof token !== 'string' || !token) throw new Error();
        // The token lives only in this request: never stored or logged.
        check = await checkMaintainer(fetchGitHub, endpoints.api, endpoints.timeoutMs, token, application.evidence);
      } catch {
        console.error('Open-source maintainer check failed');
        send(response, 502, 'Check failed', '<h1>GitHub did not answer. Try again.</h1>' + back, [clear]);
        return true;
      }
      recordCheck(db, application.id, check);
      let notice: string;
      if (!check.passed) {
        notice = 'GitHub does not list admin or maintain permission for ' + check.login + ' on ' + application.evidence +
          '. The application waits for a person to review it.';
      } else if (programs!.ossAutoApprove) {
        notice = await grant(application.id, now);
      } else {
        notice = 'GitHub confirmed you maintain ' + application.evidence + '. A person will review the application.';
      }
      response.setHeader('Set-Cookie', [clear]);
      programsPage(response, session, notice);
      return true;
    }

    let form = new URLSearchParams();
    if (request.method === 'POST') {
      form = await readForm(request);
      const sent = request.headers.origin;
      if (sent !== undefined && sent !== origin) {
        send(response, 403, 'Not allowed', '<h1>This request came from another site and was refused.</h1>' + back);
        return true;
      }
    }
    const session = readPortalSession(db, request, sessionCookie, time);
    if (!session) {
      if (request.method === 'GET') {
        redirect(response, '/account');
      } else {
        send(response, 403, 'Signed out', '<h1>Your session has ended. Sign in again.</h1>' + back);
      }
      return true;
    }
    if (request.method === 'POST' && !sameSecret(form.get('csrf') ?? '', session.csrf)) {
      send(response, 403, 'Not allowed', '<h1>This form has expired. Open the page again.</h1>' + back);
      return true;
    }
    // Only one of this session's GitHub-verified emails may be named.
    const chosen = (form.get('email') ?? '').toLowerCase();
    const verified = session.emails.includes(chosen);

    switch (route) {
      case 'GET /account/programs':
        programsPage(response, session);
        return true;
      case 'POST /account/programs/student': {
        if (!verified || !isStudentEmail(chosen, programs!)) {
          programsPage(response, session, 'Choose one of your verified school emails.');
          return true;
        }
        const open = applicationsFor(db, [chosen]).some(app => app.kind === 'student' && app.status === 'pending');
        if (!open) newApplication(db, 'student', chosen, chosen.slice(chosen.lastIndexOf('@') + 1), now.toISOString());
        programsPage(response, session, open ? 'You already have a student application waiting for review.'
          : 'Application received. A person will review it; the licence is emailed when it is approved.');
        return true;
      }
      case 'POST /account/programs/oss': {
        const repo = parseRepo(form.get('repo'));
        if (!repo || !verified) {
          programsPage(response, session, !repo ? 'Name the repository as owner/repo or its github.com address.'
            : 'Choose one of your verified emails for the licence.');
          return true;
        }
        const application = newApplication(db, 'oss', chosen, repo, now.toISOString());
        const state = randomBytes(32).toString('base64url');
        db.prepare('INSERT INTO oss_checks (state_hash, application_id, session_hash, expires_at) VALUES (?, ?, ?, ?)')
          .run(hex(state), application.id, session.idHash, time + STATE_TTL);
        const target = new URL(endpoints.authorize);
        // read:user only: GitHub then reports the user's permission on public repos.
        target.search = new URLSearchParams({ client_id: clientId, redirect_uri: ossCallback, scope: 'read:user', state }).toString();
        redirect(response, target.href, [cookie(stateCookie, state, STATE_TTL / 1000)]);
        return true;
      }
      case 'GET /account/affiliate':
        affiliatePage(response, session);
        return true;
      case 'POST /account/affiliate/join':
        if (verified && !session.emails.some(email => affiliateByEmail(db, email))) joinAffiliate(db, chosen, now.toISOString());
        affiliatePage(response, session);
        return true;
      case 'GET /account/experts':
        expertsPage(response, session);
        return true;
      case 'POST /account/experts/request': {
        const parsed = parseExpertRequest(experts, { expert: form.get('expert') ?? undefined, scope: form.get('scope') ?? undefined,
          minutes: form.get('minutes') ?? undefined, note: form.get('note') ?? undefined });
        if (!parsed.ok || !verified) {
          expertsPage(response, session, parsed.ok ? 'Choose one of your verified emails.' : parsed.error);
          return true;
        }
        createExpertRequest(db, chosen, parsed.expert, parsed.scope, parsed.minutes, parsed.note, now.toISOString());
        expertsPage(response, session, 'Request sent. We will contact you to book a time. Your daemon will show it for approval.');
        return true;
      }
      case 'POST /account/experts/cancel': {
        const id = form.get('id');
        const done = isExpertRequestId(id) && cancelExpertRequest(db, session.emails, id);
        expertsPage(response, session, done ? 'Request cancelled.' : 'That request is not open on this account.');
        return true;
      }
    }
    return false;
  };
}
