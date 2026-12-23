import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { loadConfig, type Config } from './config';
import { openDatabase } from './db';
import { createServer } from './index';
import { deriveKey, hashKey } from './keys';
import { GITHUB, RESEND_LIMIT } from './portal';
import type { Mailer } from './webhook';

const baseEnv = {
  STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: 'test',
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/',
};
// Built at run time so no token-shaped literal sits in the source.
const fakeSecret = () => randomBytes(20).toString('hex');
const fakeToken = () => ['gho', randomBytes(18).toString('base64url')].join('_');
const portalEnv = { ...baseEnv, GITHUB_CLIENT_ID: 'Iv1.fixture', GITHUB_CLIENT_SECRET: fakeSecret() };
const now = Date.parse('2026-12-23T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const callback = 'https://example.test/auth/github/callback';
const SESSION = '__Host-vigyl_session';
const STATE = '__Host-vigyl_oauth_state';

type Email = { email: string; verified: boolean; primary?: boolean };

async function setup(t: TestContext, config: Config = loadConfig(portalEnv)) {
  const db = openDatabase(':memory:');
  let time = now;
  const mails: Parameters<Mailer['sendMail']>[0][] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const github = {
    token: fakeToken(),
    emails: [{ email: 'owner@example.test', verified: true, primary: true }] as Email[],
    tokenStatus: 200,
    tokenBody: undefined as object | undefined,
    emailsStatus: 200,
    hang: false,
    failMail: false,
  };
  const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (github.hang) {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    if (url === GITHUB.token) {
      return Response.json(github.tokenBody ?? { access_token: github.token, token_type: 'bearer', scope: 'read:user,user:email' },
        { status: github.tokenStatus });
    }
    if (url === GITHUB.api + '/user/emails') return Response.json(github.emails, { status: github.emailsStatus });
    throw new Error('Unexpected fetch ' + url);
  }) as typeof fetch;
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const server = createServer({
    config, db, clock: () => new Date(time),
    mailer: { sendMail: async message => {
      if (github.failMail) throw new Error('fixture failure');
      mails.push(message);
    } },
    stripe: {
      webhooks: { constructEvent: unexpected }, subscriptions: { retrieve: unexpected },
      prices: { retrieve: unexpected }, checkout: { sessions: { create: unexpected } },
    },
    github: { fetch: fakeFetch, endpoints: { ...GITHUB, timeoutMs: 50 } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;

  function request(path: string, options: { method?: string; cookie?: string; form?: Record<string, string>;
      headers?: Record<string, string> } = {}) {
    return fetch(base + path, {
      method: options.method ?? (options.form ? 'POST' : 'GET'), redirect: 'manual',
      headers: {
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...options.headers,
      },
      body: options.form ? new URLSearchParams(options.form).toString() : undefined,
    });
  }

  async function start() {
    const response = await request('/auth/github', { form: {} });
    assert.equal(response.status, 303);
    const state = new URL(response.headers.get('location')!).searchParams.get('state')!;
    return { response, state, cookie: STATE + '=' + state };
  }

  async function signIn(emails?: Email[]) {
    if (emails) github.emails = emails;
    const { state, cookie } = await start();
    const response = await request('/auth/github/callback?code=fixture-code&state=' + state, { cookie });
    assert.equal(response.status, 303, await response.clone().text());
    const set = response.headers.getSetCookie().find(line => line.startsWith(SESSION + '='))!;
    const id = set.split(';')[0]!.slice(SESSION.length + 1);
    return { response, id, cookie: SESSION + '=' + id };
  }

  async function account(cookie: string) {
    const response = await request('/account', { cookie });
    const body = await response.text();
    const csrf = body.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)?.[1];
    const handles = [...body.matchAll(/name="licence" value="([A-Za-z0-9_-]+)"/g)].map(match => match[1]!);
    return { response, body, csrf, handles };
  }

  const insert = db.prepare(`
    INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, team_id, valid_until, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  function licence(subscription: string, email: string, options: { plan?: string; seats?: number; team?: string;
      until?: number; active?: number } = {}) {
    insert.run(hashKey(deriveKey(config.licenseKeySecret, subscription)), subscription, 'cus_' + subscription, email,
      options.plan ?? 'pro', options.seats ?? 1, options.team ?? null,
      new Date(options.until ?? now + 30 * 24 * HOUR).toISOString(), options.active ?? 1);
    return deriveKey(config.licenseKeySecret, subscription);
  }
  const count = (table: string) => (db.prepare('SELECT count(*) AS n FROM ' + table).get() as { n: number }).n;
  const dump = () => JSON.stringify(['portal_states', 'portal_sessions', 'portal_resends', 'licenses']
    .map(table => db.prepare('SELECT * FROM ' + table).all()));

  return { db, base, request, start, signIn, account, licence, count, dump, mails, calls, github,
    advance: (ms: number) => { time += ms; } };
}

async function snapshot(response: Response) {
  const headers = new Headers(response.headers);
  headers.delete('date');
  return { status: response.status, headers: Object.fromEntries(headers), body: await response.text() };
}

function assertPortalHeaders(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  if (response.status !== 303) {
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'");
  }
}

const routes: [string, string][] = [
  ['GET', '/account'], ['POST', '/auth/github'], ['GET', '/auth/github/callback?code=x&state=y'],
  ['POST', '/account/resend'], ['POST', '/account/logout'],
];

test('without both GitHub settings, or with an unsafe PUBLIC_URL, every portal route is the ordinary 404', async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  const secret = fakeSecret();
  for (const [env, warned] of [
    [baseEnv, false],
    [{ ...baseEnv, GITHUB_CLIENT_ID: 'Iv1.fixture' }, true],
    [{ ...baseEnv, GITHUB_CLIENT_SECRET: secret }, true],
    [{ ...baseEnv, GITHUB_CLIENT_ID: ' ', GITHUB_CLIENT_SECRET: ' ' }, false],
    [{ ...portalEnv, GITHUB_CLIENT_SECRET: secret, PUBLIC_URL: 'http://billing.example.test' }, true],
  ] as const) {
    warnings.length = 0;
    const config = loadConfig(env);
    assert.equal(config.githubClientId, undefined);
    assert.equal(config.githubClientSecret, undefined);
    assert.equal(warnings.length, warned ? 1 : 0);
    if (warned) {
      assert.match(String(warnings[0]), /Customer portal disabled/);
      assert.ok(!JSON.stringify(warnings).includes(secret));
    }
    const h = await setup(t, config);
    for (const [method, path] of routes) {
      const unknown = await snapshot(await h.request('/unknown', { method }));
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body, JSON.stringify({ error: 'Not found' }));
      assert.deepEqual(await snapshot(await h.request(path, { method })), unknown, method + ' ' + path);
    }
    assert.equal(h.calls.length, 0);
  }
});

test('POST /auth/github stores a hashed single-use state and redirects to GitHub with the exact callback', async t => {
  const h = await setup(t);
  const { response, state } = await h.start();
  assertPortalHeaders(response);
  const location = new URL(response.headers.get('location')!);
  assert.equal(location.origin + location.pathname, GITHUB.authorize);
  assert.deepEqual([...location.searchParams.keys()].sort(), ['client_id', 'redirect_uri', 'scope', 'state']);
  assert.equal(location.searchParams.get('client_id'), 'Iv1.fixture');
  assert.equal(location.searchParams.get('redirect_uri'), callback);
  assert.equal(location.searchParams.get('scope'), 'read:user user:email');
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(response.headers.getSetCookie(),
    [STATE + '=' + state + '; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure']);
  assert.equal(h.count('portal_states'), 1);
  assert.ok(!h.dump().includes(state));
  assert.equal(h.calls.length, 0);
  // GET cannot start a login: a stranger's link or image does nothing.
  assert.equal((await h.request('/auth/github')).status, 404);
  const second = await h.start();
  assert.notEqual(second.state, state);
});

test('callback with a missing, wrong, expired or reused state is a 400 and never calls GitHub', async t => {
  const h = await setup(t);
  const { state, cookie } = await h.start();
  const other = await h.start();
  const attempts: [string, string | undefined][] = [
    ['/auth/github/callback?code=c&state=' + state, undefined],
    ['/auth/github/callback?code=c', cookie],
    ['/auth/github/callback?code=c&state=' + other.state, cookie],
    ['/auth/github/callback?code=c&state=' + state, other.cookie],
    ['/auth/github/callback?code=c&state=' + state + 'x', cookie + 'x'],
  ];
  for (const [path, sent] of attempts) {
    const response = await h.request(path, { cookie: sent });
    assert.equal(response.status, 400, path);
    assertPortalHeaders(response);
    assert.match(await response.text(), /not valid or has expired/);
  }
  assert.equal(h.calls.length, 0);
  // A state the server no longer has (expired after ten minutes) fails even with a matching cookie.
  h.advance(10 * 60 * 1000);
  assert.equal((await h.request('/auth/github/callback?code=c&state=' + state, { cookie })).status, 400);
  assert.equal(h.calls.length, 0);
  // A good state works once; the replay is refused before any GitHub call.
  const fresh = await h.start();
  const path = '/auth/github/callback?code=c&state=' + fresh.state;
  assert.equal((await h.request(path, { cookie: fresh.cookie })).status, 303);
  const used = h.calls.length;
  assert.equal((await h.request(path, { cookie: fresh.cookie })).status, 400);
  assert.equal(h.calls.length, used);
  // A missing code after a good state is refused too, and the state is spent.
  const nocode = await h.start();
  assert.equal((await h.request('/auth/github/callback?error=access_denied&state=' + nocode.state,
    { cookie: nocode.cookie })).status, 400);
  assert.equal(h.calls.length, used);
});

test('a good callback exchanges the code, creates a hashed session cookie and keeps no token', async t => {
  const h = await setup(t);
  const { response, id } = await h.signIn();
  assertPortalHeaders(response);
  assert.equal(response.headers.get('location'), '/account');
  assert.deepEqual(response.headers.getSetCookie(), [
    STATE + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure',
    SESSION + '=' + id + '; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure',
  ]);
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(h.calls.length, 2);
  const [exchange, emails] = h.calls;
  assert.equal(exchange!.url, 'https://github.com/login/oauth/access_token');
  assert.equal(exchange!.init.method, 'POST');
  assert.equal(exchange!.init.redirect, 'error');
  assert.ok(exchange!.init.signal);
  assert.equal(new Headers(exchange!.init.headers).get('accept'), 'application/json');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(exchange!.init.body))), {
    client_id: 'Iv1.fixture', client_secret: portalEnv.GITHUB_CLIENT_SECRET, code: 'fixture-code', redirect_uri: callback,
  });
  assert.equal(emails!.url, 'https://api.github.com/user/emails');
  assert.equal(emails!.init.redirect, 'error');
  assert.equal(new Headers(emails!.init.headers).get('authorization'), 'Bearer ' + h.github.token);
  assert.equal(h.count('portal_sessions'), 1);
  assert.equal(h.count('portal_states'), 0);
  const stored = h.dump();
  for (const secret of [h.github.token, id, portalEnv.GITHUB_CLIENT_SECRET, 'fixture-code']) {
    assert.ok(!stored.includes(secret));
  }
});

test('only verified GitHub emails count, matched without regard to case', async t => {
  const h = await setup(t);
  const ownerKey = h.licence('sub_owner', 'Owner@Example.TEST', { seats: 3, until: Date.parse('2027-01-23T12:00:00.000Z') });
  const teamKey = h.licence('sub_team', 'second@example.test', { plan: 'team', seats: 10, team: 'team_secret_id' });
  const otherKey = h.licence('sub_other', 'unverified@example.test');
  const strangerKey = h.licence('sub_stranger', 'stranger@example.test');
  h.licence('sub_old', 'owner@example.test', { active: 0 });
  const { cookie } = await h.signIn([
    { email: 'OWNER@example.test', verified: true, primary: true },
    { email: 'second@example.test', verified: true, primary: false },
    { email: 'unverified@example.test', verified: false },
    { email: 'not-an-email', verified: true },
  ]);
  const { response, body, handles } = await h.account(cookie);
  assert.equal(response.status, 200);
  assertPortalHeaders(response);
  assert.equal(handles.length, 2);
  assert.ok(body.includes('Owner@Example.TEST'));
  assert.ok(body.includes('second@example.test'));
  assert.ok(body.includes('<dd>2027-01-23</dd>'));
  assert.ok(body.includes('<dd>3</dd>'));
  assert.ok(body.includes('TEAM | Team'));
  assert.ok(body.includes('Not active'));
  assert.ok(!body.includes('unverified@example.test'));
  assert.ok(!body.includes('stranger@example.test'));
  for (const secret of [ownerKey, teamKey, otherKey, strangerKey, hashKey(ownerKey), hashKey(teamKey), 'vgl_',
    'sub_', 'cus_', 'team_secret_id', h.github.token]) {
    assert.ok(!body.includes(secret), secret);
  }
});

test('no matching licence lists the verified emails; no verified email creates no session', async t => {
  const h = await setup(t);
  h.licence('sub_x', 'someone@example.test');
  const { cookie } = await h.signIn([{ email: 'Me@Example.test', verified: true }, { email: 'hidden@example.test', verified: false }]);
  const { body } = await h.account(cookie);
  assert.match(body, /No licence matches the verified emails/);
  assert.ok(body.includes('<li>me@example.test</li>'));
  assert.ok(!body.includes('hidden@example.test'));
  assert.ok(!body.includes('someone@example.test'));

  h.github.emails = [{ email: 'hidden@example.test', verified: false }];
  const { state, cookie: stateCookie } = await h.start();
  const response = await h.request('/auth/github/callback?code=c&state=' + state, { cookie: stateCookie });
  assert.equal(response.status, 200);
  assertPortalHeaders(response);
  assert.match(await response.text(), /no verified email/);
  assert.ok(!response.headers.getSetCookie().some(line => line.startsWith(SESSION + '=')));
  assert.equal(h.count('portal_sessions'), 1);
});

test('re-send mails exactly one email with the derived key to the licence email and never shows the key', async t => {
  const h = await setup(t);
  const key = h.licence('sub_owner', 'Owner@Example.test');
  const { cookie } = await h.signIn();
  const { csrf, handles } = await h.account(cookie);
  assert.ok(csrf && handles.length === 1);
  const response = await h.request('/account/resend', { cookie, form: { csrf, licence: handles[0]! } });
  assert.equal(response.status, 200);
  assertPortalHeaders(response);
  const body = await response.text();
  assert.ok(body.includes('Sent to Owner@Example.test'));
  assert.ok(!body.includes(key));
  assert.ok(!body.includes(hashKey(key)));
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0]!.to, 'Owner@Example.test');
  assert.ok(h.mails[0]!.text.includes('vigyl license activate ' + key));
  assert.equal(h.mails[0]!.subject, 'Your Vigyl PRO license key');
  assert.ok(!h.dump().includes(key));
});

test('re-send and logout need the session CSRF token and a same-origin request', async t => {
  const h = await setup(t);
  h.licence('sub_owner', 'owner@example.test');
  const { cookie } = await h.signIn();
  const { csrf, handles } = await h.account(cookie);
  const licence = handles[0]!;
  for (const form of [{ licence }, { licence, csrf: csrf + 'x' }, { licence, csrf: '' }] as Record<string, string>[]) {
    const response = await h.request('/account/resend', { cookie, form });
    assert.equal(response.status, 403);
    assertPortalHeaders(response);
  }
  assert.equal((await h.request('/account/resend', { form: { csrf: csrf!, licence } })).status, 403);
  assert.equal((await h.request('/account/resend', { cookie, form: { csrf: csrf!, licence },
    headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await h.request('/account/logout', { cookie, form: {} })).status, 403);
  assert.equal((await h.request('/auth/github', { form: {}, headers: { Origin: 'null' } })).status, 403);
  assert.equal(h.mails.length, 0);
  assert.equal(h.count('portal_sessions'), 1);
  // The same-origin Origin header is accepted.
  assert.equal((await h.request('/account/resend', { cookie, form: { csrf: csrf!, licence },
    headers: { Origin: 'https://example.test' } })).status, 200);
});

test("another person's licence cannot be re-sent, whatever handle is posted", async t => {
  const h = await setup(t);
  h.licence('sub_alice', 'alice@example.test');
  h.licence('sub_bob', 'bob@example.test');
  const alice = await h.signIn([{ email: 'alice@example.test', verified: true }]);
  const aliceView = await h.account(alice.cookie);
  const bob = await h.signIn([{ email: 'bob@example.test', verified: true }]);
  const bobView = await h.account(bob.cookie);
  assert.notEqual(aliceView.handles[0], bobView.handles[0]);
  for (const licence of [aliceView.handles[0]!, 'sub_alice', hashKey(deriveKey('a'.repeat(32), 'sub_alice')), '0', '']) {
    const response = await h.request('/account/resend', { cookie: bob.cookie, form: { csrf: bobView.csrf!, licence } });
    assert.equal(response.status, 404, licence);
  }
  assert.equal(h.mails.length, 0);
  // Alice's handle works only in Alice's own session.
  assert.equal((await h.request('/account/resend', { cookie: alice.cookie,
    form: { csrf: aliceView.csrf!, licence: aliceView.handles[0]! } })).status, 200);
  assert.deepEqual(h.mails.map(mail => mail.to), ['alice@example.test']);
});

test('a fourth re-send of one licence within an hour is a 429, and the window rolls', async t => {
  const h = await setup(t);
  h.licence('sub_owner', 'owner@example.test');
  const { cookie } = await h.signIn();
  const { csrf, handles } = await h.account(cookie);
  const form = { csrf: csrf!, licence: handles[0]! };
  for (let i = 0; i < RESEND_LIMIT; i++) {
    assert.equal((await h.request('/account/resend', { cookie, form })).status, 200);
    h.advance(60 * 1000);
  }
  const limited = await h.request('/account/resend', { cookie, form });
  assert.equal(limited.status, 429);
  assertPortalHeaders(limited);
  assert.equal(h.mails.length, RESEND_LIMIT);
  // The limit is per licence, so a new session does not reset it.
  const again = await h.signIn();
  const view = await h.account(again.cookie);
  assert.equal((await h.request('/account/resend', { cookie: again.cookie,
    form: { csrf: view.csrf!, licence: view.handles[0]! } })).status, 429);
  // An hour after the first send, one more is allowed.
  h.advance(HOUR - 3 * 60 * 1000 + 1);
  assert.equal((await h.request('/account/resend', { cookie: again.cookie,
    form: { csrf: view.csrf!, licence: view.handles[0]! } })).status, 200);
  assert.equal(h.mails.length, RESEND_LIMIT + 1);
});

test('a failing mail server gives a plain 502 and the attempt still counts', async t => {
  const h = await setup(t);
  t.mock.method(console, 'error', () => {});
  const key = h.licence('sub_owner', 'owner@example.test');
  const { cookie } = await h.signIn();
  const { csrf, handles } = await h.account(cookie);
  h.github.failMail = true;
  const response = await h.request('/account/resend', { cookie, form: { csrf: csrf!, licence: handles[0]! } });
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(key));
  assert.equal(h.count('portal_resends'), 1);
});

test('logout deletes the session and an expired session is signed out', async t => {
  const h = await setup(t);
  const { cookie } = await h.signIn();
  const { csrf } = await h.account(cookie);
  const out = await h.request('/account/logout', { cookie, form: { csrf: csrf! } });
  assert.equal(out.status, 303);
  assertPortalHeaders(out);
  assert.equal(out.headers.get('location'), '/account');
  assert.deepEqual(out.headers.getSetCookie(), [SESSION + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure']);
  assert.equal(h.count('portal_sessions'), 0);
  const after = await h.account(cookie);
  assert.match(after.body, /Sign in with GitHub/);
  assert.ok(after.body.includes('<form method="POST" action="/auth/github">'));
  assert.equal(after.csrf, undefined);

  const second = await h.signIn();
  assert.match((await h.account(second.cookie)).body, /Sign out/);
  h.advance(HOUR);
  const expired = await h.account(second.cookie);
  assert.match(expired.body, /Sign in with GitHub/);
  assert.equal(h.count('portal_sessions'), 0);
  assert.equal((await h.request('/account/resend', { cookie: second.cookie, form: { csrf: 'x', licence: 'y' } })).status, 403);
});

test('GitHub errors and timeouts show a plain error page and create no session', async t => {
  const h = await setup(t);
  const errors: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
  const cases: (() => void)[] = [
    () => { h.github.tokenStatus = 500; },
    () => { h.github.tokenStatus = 200; h.github.tokenBody = { error: 'bad_verification_code' }; },
    () => { h.github.tokenBody = undefined; h.github.emailsStatus = 401; },
    () => { h.github.emailsStatus = 200; h.github.hang = true; },
  ];
  for (const arrange of cases) {
    arrange();
    const { state, cookie } = await h.start();
    const response = await h.request('/auth/github/callback?code=c&state=' + state, { cookie });
    assert.equal(response.status, 502);
    assertPortalHeaders(response);
    const body = await response.text();
    assert.match(body, /GitHub sign-in did not complete/);
    assert.ok(!body.includes(h.github.token));
    assert.ok(!response.headers.getSetCookie().some(line => line.startsWith(SESSION + '=')));
  }
  assert.equal(h.count('portal_sessions'), 0);
  assert.equal(errors.length, cases.length);
  assert.ok(!JSON.stringify(errors).includes(h.github.token));
});

test('states are capped: the oldest gives way and expired ones are removed', async t => {
  const h = await setup(t);
  const insert = h.db.prepare('INSERT INTO portal_states (state_hash, expires_at) VALUES (?, ?)');
  for (let i = 0; i < 1000; i++) insert.run('fixture' + String(i).padStart(4, '0'), now + 60_000 + i);
  await h.start();
  assert.equal(h.count('portal_states'), 1000);
  assert.equal(h.db.prepare("SELECT 1 FROM portal_states WHERE state_hash = 'fixture0000'").get(), undefined);
  h.advance(10 * 60 * 1000);
  await h.request('/account');
  assert.equal(h.count('portal_states'), 0);
});

test('local development on http://127.0.0.1 drops Secure and the __Host- prefix', async t => {
  const config = loadConfig({ ...portalEnv, PUBLIC_URL: 'http://127.0.0.1:3001' });
  const h = await setup(t, config);
  const response = await h.request('/auth/github', { form: {} });
  const location = new URL(response.headers.get('location')!);
  assert.equal(location.searchParams.get('redirect_uri'), 'http://127.0.0.1:3001/auth/github/callback');
  const [set] = response.headers.getSetCookie();
  assert.match(set!, /^vigyl_oauth_state=[A-Za-z0-9_-]{43}; Path=[/]; Max-Age=600; HttpOnly; SameSite=Lax$/);
  assert.ok(loadConfig({ ...portalEnv, PUBLIC_URL: 'http://localhost:3001' }).githubClientId);
});

test('other routes are unchanged when the portal is on', async t => {
  const h = await setup(t);
  for (const [method, path] of [['GET', '/unknown'], ['GET', '/account/resend'], ['POST', '/account'],
    ['GET', '/auth/github/other'], ['PUT', '/account']] as const) {
    const response = await h.request(path, { method });
    assert.equal(response.status, 404, method + ' ' + path);
    assert.deepEqual(await response.json(), { error: 'Not found' });
  }
  assert.equal((await h.request('/health')).status, 200);
  const big = await fetch(h.base + '/auth/github', { method: 'POST', body: 'x'.repeat(4097),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(big.status, 413);
  assert.equal(h.count('portal_states'), 0);
});

test('the handler stays off with only one GitHub setting, even if a config skipped loadConfig', async t => {
  // loadConfig already refuses one setting without the other; this pins the
  // handler's own check, so the portal can never run with half its settings.
  for (const half of [{ githubClientId: 'Iv1.fixture' }, { githubClientSecret: fakeSecret() }]) {
    const config = { ...loadConfig(baseEnv), ...half } as Config;
    const h = await setup(t, config);
    for (const [method, path] of routes) {
      const unknown = await snapshot(await h.request('/unknown', { method }));
      assert.deepEqual(await snapshot(await h.request(path, { method })), unknown, method + ' ' + path);
    }
    assert.equal(h.calls.length, 0);
  }
});

test('an Enterprise licence shows Unlimited seats, and its re-sent email has the priority support line', async t => {
  const h = await setup(t);
  const key = h.licence('sub_enterprise', 'owner@example.test', { plan: 'enterprise', seats: 0 });
  h.licence('sub_team', 'owner@example.test', { plan: 'team', seats: 10, until: now + 20 * 24 * HOUR });
  const { cookie } = await h.signIn();
  const { body, csrf, handles } = await h.account(cookie);
  assert.ok(body.includes('<h2>ENTERPRISE</h2>'));
  assert.ok(body.includes('<dt>Seats</dt><dd>Unlimited</dd>'));
  assert.ok(body.includes('<dt>Seats</dt><dd>10</dd>'));
  assert.ok(!body.includes('<dd>0</dd>'));
  assert.ok(csrf && handles.length === 2);
  // Licences are listed newest expiry first, so the Enterprise one is the first handle.
  assert.equal((await h.request('/account/resend', { cookie, form: { csrf, licence: handles[0]! } })).status, 200);
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0]!.subject, 'Your Vigyl ENTERPRISE license key');
  assert.ok(h.mails[0]!.text.includes('vigyl license activate ' + key));
  assert.ok(h.mails[0]!.text.includes('Priority email support: reply to this email.'));
});
