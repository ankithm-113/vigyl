import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, type VigylConfig } from '@vigylx/daemon';
import {
  maskToken,
  removeEnvKeys,
  slackApi,
  slackConnect,
  slackDisconnect,
  slackDoctorOutcome,
  slackStatus,
  upsertEnvFile,
  type FetchLike,
  type SlackPrompts,
} from './slack';
import { closedTerminal, setPromptTerminal } from '../prompt';

// Fake Slack tokens are assembled at run time: written out whole, they look
// real enough for GitHub's push protection to block the push.
function fakeToken(kind: string, rest: string): string {
  return kind + '-' + rest;
}

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const BOT = fakeToken('xoxb', '1111111111-2222222222-AbCdEfGhIjKlWXYZ');
const APP = fakeToken('xapp', '1-A0123456789-1234567890-abcdef9876');
const USER = 'U0123ABCD45';
const TEAM = 'T0TEAM00001';

let dir: string;
let configPath: string;
let envPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-slack-'));
  configPath = path.join(dir, 'vigyl.config.json');
  envPath = path.join(dir, '.env');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(LF);
}

function config(slack: Record<string, unknown> = {}): () => VigylConfig {
  return () => VigylConfigSchema.parse({
    workspace_root: dir,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    slack,
  });
}

interface Call { url: string; auth: string | null; method: string | undefined }

/** Answers by Slack method name; records every call. */
function fakeFetch(replies: Record<string, unknown | Error>, calls: Call[] = []): FetchLike {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get('authorization'), method: init?.method });
    const name = url.slice('https://slack.com/api/'.length);
    const reply = replies[name];
    if (reply instanceof Error) throw reply;
    if (reply === undefined) return Response.json({ ok: false, error: 'unknown_method' });
    return Response.json(reply);
  }) as FetchLike;
}

const GOOD = {
  'auth.test': { ok: true, team: 'Acme', team_id: TEAM, user: 'vigyl', user_id: 'U0BOT000001' },
  'apps.connections.open': { ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=x' },
};

/** Scripted answers; fails the test if asked more than scripted. */
function scripted(answers: { secret?: string[]; input?: string[]; confirm?: boolean[] }): SlackPrompts & { asked: string[] } {
  const queues = { secret: [...(answers.secret ?? [])], input: [...(answers.input ?? [])], confirm: [...(answers.confirm ?? [])] };
  const asked: string[] = [];
  const take = <T>(queue: T[], message: string): T => {
    asked.push(message);
    if (queue.length === 0) throw new Error('unexpected prompt: ' + message);
    return queue.shift() as T;
  };
  return {
    asked,
    secret: async (message) => take(queues.secret, message),
    input: async (message) => take(queues.input, message),
    confirm: async (message) => take(queues.confirm, message),
  };
}

function writeJson(value: unknown): void {
  fs.writeFileSync(configPath, JSON.stringify(value, null, 2));
}

describe('maskToken', () => {
  it('shows only the kind and the last four characters', () => {
    assert.equal(maskToken(BOT), 'xoxb-…WXYZ');
    assert.equal(maskToken(APP), 'xapp-…9876');
    assert.equal(maskToken(''), 'not set');
    assert.equal(maskToken('xoxb-short'), 'xoxb-…');
    assert.equal(maskToken('no-prefix-but-long-value'), '…alue');
  });
});

describe('slackApi', () => {
  it('POSTs to slack.com with the token only in the Authorization header', async () => {
    const calls: Call[] = [];
    const result = await slackApi('auth.test', BOT, fakeFetch(GOOD, calls));
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ url: 'https://slack.com/api/auth.test', auth: 'Bearer ' + BOT, method: 'POST' }]);
  });

  it('maps Slack errors, non-JSON replies and network failures to codes', async () => {
    assert.deepEqual(await slackApi('auth.test', BOT, fakeFetch({ 'auth.test': { ok: false, error: 'invalid_auth' } })), {
      ok: false, error: 'invalid_auth', body: { ok: false, error: 'invalid_auth' },
    });
    const html: FetchLike = (async () => new Response('<html>', { status: 502 })) as FetchLike;
    assert.deepEqual(await slackApi('auth.test', BOT, html), { ok: false, error: 'http_502' });
    const down = await slackApi('auth.test', BOT, fakeFetch({ 'auth.test': new TypeError('fetch failed') }));
    assert.equal(down.ok, false);
    assert.match(String(down.error), /^network_error/);
  });
});

describe('vigyl slack status', () => {
  it('masks both tokens and summarises the settings', async (t) => {
    const printed = output(t);
    const code = await slackStatus({
      loadConfig: config({
        enabled: true, bot_token: BOT, app_token: APP, allowed_user_ids: [USER, 'W0123ABCD45'], team_id: TEAM,
      }),
    });
    assert.equal(code, 0);
    const text = printed();
    assert.ok(!text.includes(BOT) && !text.includes(APP), 'a token was printed');
    assert.ok(!text.includes('AbCdEfGhIj'));
    assert.ok(text.includes('xoxb-…WXYZ'));
    assert.ok(text.includes('xapp-…9876'));
    assert.match(text, /Slack: .*enabled/);
    assert.match(text, /Allowed users: +2/);
    assert.match(text, /Allowed channels: +any the bot is in/);
    assert.ok(text.includes(TEAM));
    assert.ok(text.includes('!vigyl'));
  });

  it('shows disabled and unset tokens without failing', async (t) => {
    const printed = output(t);
    assert.equal(await slackStatus({ loadConfig: config() }), 0);
    assert.match(printed(), /Slack: disabled/);
    assert.match(printed(), /Bot token: +not set/);
  });

  it('--check reports ok for good tokens and never connects to the socket URL', async (t) => {
    const printed = output(t);
    const calls: Call[] = [];
    const code = await slackStatus({
      check: true,
      fetch: fakeFetch(GOOD, calls),
      loadConfig: config({ bot_token: BOT, app_token: APP }),
    });
    assert.equal(code, 0);
    assert.match(printed(), /Bot token: ok .*Acme/);
    assert.match(printed(), /App token: ok/);
    assert.deepEqual(calls.map((c) => c.url), ['https://slack.com/api/auth.test', 'https://slack.com/api/apps.connections.open']);
    assert.equal(calls[1]?.auth, 'Bearer ' + APP);
  });

  it('--check reports Slack error codes and network errors, exiting 1', async (t) => {
    const printed = output(t);
    const code = await slackStatus({
      check: true,
      fetch: fakeFetch({
        'auth.test': { ok: false, error: 'invalid_auth' },
        'apps.connections.open': new TypeError('getaddrinfo ENOTFOUND slack.com'),
      }),
      loadConfig: config({ bot_token: BOT, app_token: APP }),
    });
    assert.equal(code, 1);
    assert.match(printed(), /Bot token: invalid_auth — the token is wrong or was revoked/);
    assert.match(printed(), /App token: network_error .*ENOTFOUND/);
    assert.ok(!printed().includes(BOT) && !printed().includes(APP));
  });

  it('--check names a wrong token type and a workspace mismatch', async (t) => {
    const printed = output(t);
    const code = await slackStatus({
      check: true,
      fetch: fakeFetch({ ...GOOD, 'apps.connections.open': { ok: false, error: 'not_allowed_token_type' } }),
      loadConfig: config({ bot_token: BOT, app_token: APP, team_id: 'T0OTHER0001' }),
    });
    assert.equal(code, 1);
    assert.match(printed(), /not_allowed_token_type — wrong kind of token/);
    assert.match(printed(), /team_id is T0OTHER0001, but this token belongs to T0TEAM00001/);
  });

  it('--check with no tokens says where they go, without calling Slack', async (t) => {
    const printed = output(t);
    const calls: Call[] = [];
    assert.equal(await slackStatus({ check: true, fetch: fakeFetch(GOOD, calls), loadConfig: config() }), 1);
    assert.equal(calls.length, 0);
    assert.match(printed(), /SLACK_BOT_TOKEN in .env/);
  });
});

describe('.env editing', () => {
  it('updates in place, appends missing keys, drops duplicates and keeps other lines byte for byte', () => {
    const before = ['# my settings', 'OPENAI_API_KEY=sk-keep', 'export SLACK_BOT_TOKEN=xoxb-old', '', 'TELEGRAM_BOT_TOKEN=1:keep  ', 'SLACK_BOT_TOKEN=xoxb-dup', 'LAST=1'].join(LF);
    fs.writeFileSync(envPath, before); // no trailing newline
    upsertEnvFile(envPath, { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    assert.equal(
      fs.readFileSync(envPath, 'utf-8'),
      ['# my settings', 'OPENAI_API_KEY=sk-keep', 'SLACK_BOT_TOKEN=' + BOT, '', 'TELEGRAM_BOT_TOKEN=1:keep  ', 'LAST=1', 'SLACK_APP_TOKEN=' + APP, ''].join(LF),
    );
    upsertEnvFile(envPath, { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    const again = fs.readFileSync(envPath, 'utf-8');
    assert.equal(again.split('SLACK_BOT_TOKEN=').length, 2);
    assert.equal(again.split('SLACK_APP_TOKEN=').length, 2);
    if (process.platform !== 'win32') assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
  });

  it('keeps CRLF line endings', () => {
    fs.writeFileSync(envPath, 'A=1' + CR + LF + 'SLACK_APP_TOKEN=old' + CR + LF);
    upsertEnvFile(envPath, { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP });
    assert.equal(fs.readFileSync(envPath, 'utf-8'), 'A=1' + CR + LF + 'SLACK_APP_TOKEN=' + APP + CR + LF + 'SLACK_BOT_TOKEN=' + BOT + CR + LF);
  });

  it('removes only the named keys', () => {
    fs.writeFileSync(envPath, ['A=1', 'SLACK_BOT_TOKEN=x', '# SLACK_APP_TOKEN=commented', 'SLACK_APP_TOKEN=y', ''].join(LF));
    assert.equal(removeEnvKeys(envPath, ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN']), 2);
    assert.equal(fs.readFileSync(envPath, 'utf-8'), ['A=1', '# SLACK_APP_TOKEN=commented', ''].join(LF));
    assert.equal(removeEnvKeys(path.join(dir, 'missing.env'), ['A']), 0);
  });
});

describe('vigyl slack connect', () => {
  const base = {
    workspace_root: '/srv/app',
    telegram: { bot_token: '1:keep', allowed_chat_ids: [7] },
    dashboard: { port: 9000 },
    slack: { trigger_prefix: '!ops', bot_token: fakeToken('xoxb', 'old-in-json') },
  };

  it('checks the tokens live, then writes .env and the config without touching anything else', async (t) => {
    const printed = output(t);
    writeJson(base);
    fs.writeFileSync(envPath, ['OPENAI_API_KEY=sk-keep', 'SLACK_BOT_TOKEN=xoxb-old', ''].join(LF));
    const calls: Call[] = [];
    const prompts = scripted({ secret: [BOT, APP], input: [USER + ', W0123ABCD45', 'C0123ABCD45'] });

    const code = await slackConnect({ prompts, fetch: fakeFetch(GOOD, calls), cwd: dir, configPath });
    assert.equal(code, 0);

    assert.equal(
      fs.readFileSync(envPath, 'utf-8'),
      ['OPENAI_API_KEY=sk-keep', 'SLACK_BOT_TOKEN=' + BOT, 'SLACK_APP_TOKEN=' + APP, ''].join(LF),
    );
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.deepEqual(saved.telegram, base.telegram);
    assert.deepEqual(saved.dashboard, base.dashboard);
    assert.equal(saved.workspace_root, '/srv/app');
    assert.deepEqual(saved.slack, {
      trigger_prefix: '!ops',
      enabled: true,
      allowed_user_ids: [USER, 'W0123ABCD45'],
      allowed_channel_ids: ['C0123ABCD45'],
      team_id: TEAM,
    });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(calls.map((c) => c.url), ['https://slack.com/api/auth.test', 'https://slack.com/api/apps.connections.open']);
    const text = printed();
    assert.ok(!text.includes(BOT) && !text.includes(APP), 'a token was printed');
    assert.ok(text.includes('connections:write'));
    assert.ok(text.includes('message.im'));
    assert.ok(text.includes('Copy member ID'));
    assert.ok(text.includes('vigyl stop && vigyl start'));
    assert.ok(text.includes('Removed old Slack tokens from the config file'));
  });

  it('re-asks after a bad shape or a rejected token, and requires at least one valid member id', async (t) => {
    const printed = output(t);
    writeJson({ workspace_root: '/srv/app' });
    let authCalls = 0;
    const fetchImpl: FetchLike = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('auth.test')) {
        authCalls++;
        return Response.json(authCalls === 1 ? { ok: false, error: 'invalid_auth' } : GOOD['auth.test']);
      }
      return Response.json(GOOD['apps.connections.open']);
    }) as FetchLike;
    const prompts = scripted({
      secret: [fakeToken('xoxp', 'user-token-not-bot'), fakeToken('xoxb', 'revoked-0000000000'), BOT, APP],
      input: ['', 'u0123abcd45', 'U0BOT000001', USER, ''],
      confirm: [true, true],
    });

    assert.equal(await slackConnect({ prompts, fetch: fetchImpl, cwd: dir, configPath }), 0);
    const text = printed();
    assert.match(text, /not xoxp-/);
    assert.match(text, /Slack said invalid_auth/);
    assert.match(text, /At least one is required/);
    assert.match(text, /Not a member id: u0123abcd45/);
    assert.match(text, /is the bot itself/);
    assert.ok(!text.includes(fakeToken('xoxb', 'revoked-0000000000')));
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.deepEqual(saved.slack.allowed_user_ids, [USER]);
    assert.deepEqual(saved.slack.allowed_channel_ids, []);
    assert.equal(saved.slack.trigger_prefix, '!vigyl');
  });

  it('changes nothing when the user gives up on a token', async (t) => {
    output(t);
    writeJson(base);
    const before = fs.readFileSync(configPath, 'utf-8');
    const prompts = scripted({ secret: [BOT], confirm: [false] });
    const code = await slackConnect({
      prompts, cwd: dir, configPath, fetch: fakeFetch({ 'auth.test': { ok: false, error: 'invalid_auth' } }),
    });
    assert.equal(code, 1);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
    assert.equal(fs.existsSync(envPath), false);
  });

  it('refuses to start without a config file', async (t) => {
    const printed = output(t);
    const prompts = scripted({});
    assert.equal(await slackConnect({ prompts, cwd: dir, configPath, fetch: fakeFetch(GOOD) }), 1);
    assert.match(printed(), /vigyl init/);
    assert.deepEqual(prompts.asked, []);
  });
});

describe('vigyl slack disconnect', () => {
  it('turns Slack off, keeps the rest, and leaves the tokens by default', async (t) => {
    output(t);
    writeJson({ workspace_root: '/srv/app', slack: { enabled: true, allowed_user_ids: [USER] } });
    fs.writeFileSync(envPath, ['A=1', 'SLACK_BOT_TOKEN=' + BOT, 'SLACK_APP_TOKEN=' + APP, ''].join(LF));
    const prompts = scripted({ confirm: [false] });
    assert.equal(await slackDisconnect({ prompts, cwd: dir, configPath }), 0);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.deepEqual(saved.slack, { enabled: false, allowed_user_ids: [USER] });
    assert.equal(saved.workspace_root, '/srv/app');
    assert.ok(fs.readFileSync(envPath, 'utf-8').includes('SLACK_BOT_TOKEN='));
    assert.equal(prompts.asked.length, 1);
  });

  it('removes the token lines when asked, or with --remove-tokens without asking', async (t) => {
    output(t);
    writeJson({ workspace_root: '/srv/app', slack: { enabled: true } });
    const env = ['A=1', 'SLACK_BOT_TOKEN=' + BOT, 'SLACK_APP_TOKEN=' + APP, ''].join(LF);
    fs.writeFileSync(envPath, env);
    assert.equal(await slackDisconnect({ prompts: scripted({ confirm: [true] }), cwd: dir, configPath }), 0);
    assert.equal(fs.readFileSync(envPath, 'utf-8'), 'A=1' + LF);

    fs.writeFileSync(envPath, env);
    const silent = scripted({});
    assert.equal(await slackDisconnect({ prompts: silent, removeTokens: true, cwd: dir, configPath }), 0);
    assert.equal(fs.readFileSync(envPath, 'utf-8'), 'A=1' + LF);
    assert.deepEqual(silent.asked, []);
  });
});

describe('doctor Slack line', () => {
  const slack = (extra: Record<string, unknown> = {}) => config({
    enabled: true, bot_token: BOT, app_token: APP, allowed_user_ids: [USER], team_id: TEAM, ...extra,
  })().slack;

  it('is "off", not a problem, when disabled', async () => {
    assert.deepEqual(await slackDoctorOutcome(config()().slack), { status: 'pass', detail: 'off' });
  });

  it('passes when both tokens check out live', async () => {
    const outcome = await slackDoctorOutcome(slack(), { fetch: fakeFetch(GOOD) });
    assert.equal(outcome.status, 'pass');
    assert.match(outcome.detail, /Connected to Acme, 1 user/);
  });

  it('fails on a rejected token or another workspace, and warns when team_id is not pinned', async () => {
    const rejected = await slackDoctorOutcome(slack(), { fetch: fakeFetch({ 'auth.test': { ok: false, error: 'invalid_auth' } }) });
    assert.equal(rejected.status, 'fail');
    assert.match(rejected.detail, /invalid_auth/);
    assert.ok(!rejected.detail.includes(BOT));
    const other = await slackDoctorOutcome(slack({ team_id: 'T0OTHER0001' }), { fetch: fakeFetch(GOOD) });
    assert.equal(other.status, 'fail');
    const unpinned = await slackDoctorOutcome(slack({ team_id: '' }), { fetch: fakeFetch(GOOD) });
    assert.equal(unpinned.status, 'warn');
  });

  it('checks shape only when offline, and fails a block that would not be usable', async () => {
    const calls: Call[] = [];
    const offline = await slackDoctorOutcome(slack(), { offline: true, fetch: fakeFetch(GOOD, calls) });
    assert.equal(offline.status, 'pass');
    assert.equal(calls.length, 0);
    // The schema already refuses this when enabled; doctor checks again on its own.
    const broken = { ...slack(), bot_token: '', allowed_user_ids: [] };
    const outcome = await slackDoctorOutcome(broken, { offline: true });
    assert.equal(outcome.status, 'fail');
    assert.match(outcome.detail, /no allowed users/);
  });
});

describe('vigyl slack with a closed stdin', () => {
  beforeEach(() => setPromptTerminal(closedTerminal()));
  afterEach(() => setPromptTerminal());

  it('connect gets no answer and changes nothing', async (t) => {
    const out = output(t);
    writeJson({ workspace_root: '/srv/app' });
    const before = fs.readFileSync(configPath, 'utf-8');
    assert.equal(await slackConnect({ cwd: dir, configPath }), 1);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
    assert.equal(fs.existsSync(envPath), false);
    assert.match(out(), /Nothing was changed/);
  });

  it('disconnect turns Slack off but leaves the tokens, and exits 1', async (t) => {
    const out = output(t);
    writeJson({ workspace_root: '/srv/app', slack: { enabled: true } });
    const env = ['A=1', 'SLACK_BOT_TOKEN=' + BOT, 'SLACK_APP_TOKEN=' + APP, ''].join(LF);
    fs.writeFileSync(envPath, env);
    assert.equal(await slackDisconnect({ cwd: dir, configPath }), 1);
    assert.equal(fs.readFileSync(envPath, 'utf-8'), env);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf-8')).slack.enabled, false);
    assert.match(out(), /Not confirmed: the Slack tokens stay/);
    // --remove-tokens still works without asking.
    assert.equal(await slackDisconnect({ removeTokens: true, cwd: dir, configPath }), 0);
    assert.equal(fs.readFileSync(envPath, 'utf-8'), 'A=1' + LF);
  });
});
