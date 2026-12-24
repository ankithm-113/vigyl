import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { ClusterStore, clustersPath } from '@vigylx/daemon';
import {
  MAX_PARALLEL,
  clusterAdd,
  clusterCreate,
  clusterDelete,
  clusterList,
  clusterRemoveMember,
  clusterRun,
  clusterShow,
  redactKeys,
  summarize,
  type ClusterRunReport,
  type MemberResult,
} from './cluster';

const NL = String.fromCharCode(10);
let dir: string;
const servers: http.Server[] = [];

/** A key-shaped value made at run time, never written into the source. */
function fakeKey(): string {
  return ['vgk', randomBytes(32).toString('base64url')].join('_');
}

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(NL) };
}

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

type Handler = (req: Seen, count: number) => { status: number; body: unknown; delayMs?: number };

/** A fake Vigyl API on 127.0.0.1 that records what it was sent. */
async function fakeApi(handler: Handler): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body };
      seen.push(entry);
      const answer = handler(entry, seen.length);
      const send = (): void => {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      };
      if (answer.delayMs === undefined) send();
      else setTimeout(send, answer.delayMs);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: 'http://127.0.0.1:' + port, seen };
}

const ID_A = 'cmd_AAAAAAAAAAAAAAAA';
const ID_B = 'cmd_BBBBBBBBBBBBBBBB';

function completed(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, status: 'completed', request: 'show disk usage', createdAt: new Date().toISOString(),
    success: true, command: 'df -h', exitCode: 0, attempts: 1, output: 'Filesystem Size' + NL + '/dev/disk1 100G' + NL, ...extra,
  };
}

function approvalRequired(id: string): Record<string, unknown> {
  return {
    id, status: 'approval_required', request: 'restart nginx', createdAt: new Date().toISOString(), approvalId: 'apr_1',
    approval: { command: 'sudo systemctl restart nginx', description: 'Restart nginx', reasons: ['restarts a service'], isDestructive: true, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    message: 'Needs approval.',
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-cluster-'));
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function addMembers(members: Array<[string, string, string]>): void {
  const store = new ClusterStore(dir);
  store.create('web');
  for (const [name, url, env] of members) store.addMember('web', { name, url, key_env: env });
}

describe('vigyl cluster: managing', () => {
  it('create, add, show, list, remove-member and delete; the store holds variable names only', (t) => {
    const printed = output(t);
    const key = fakeKey();
    const env = { WEB1_KEY: key };
    assert.equal(clusterCreate('web', { dir }), 0);
    assert.equal(clusterAdd('web', 'web-1', 'https://web-1.example.com/v1', { keyEnv: 'WEB1_KEY' }, { dir, env }), 0);
    assert.equal(clusterAdd('web', 'web-2', 'http://127.0.0.1:8475', { keyEnv: 'WEB2_KEY' }, { dir, env }), 0);
    assert.equal(clusterShow('web', { dir, env }), 0);
    assert.equal(clusterList({ dir }), 0);
    const text = printed.read();
    assert.ok(text.includes('https://web-1.example.com'));
    assert.ok(text.includes('$WEB2_KEY is not set'));
    assert.ok(text.includes('vigyl api-key create cluster --scope commands:run'));
    assert.ok(text.includes('key $WEB1_KEY: set'));
    assert.ok(text.includes('key $WEB2_KEY: not set'));
    assert.equal(text.includes(key), false);
    const raw = fs.readFileSync(clustersPath(dir), 'utf8');
    assert.equal(raw.includes(key), false);
    assert.ok(raw.includes('"key_env": "WEB1_KEY"'));
    assert.equal(clusterRemoveMember('web', 'web-2', { dir }), 0);
    assert.equal(clusterRemoveMember('web', 'web-2', { dir }), 1);
    assert.equal(clusterDelete('web', { dir }), 0);
    assert.equal(clusterDelete('web', { dir }), 1);
  });

  it('refuses http to a non-loopback host, and a raw key given as --key-env, without echoing it', (t) => {
    const printed = output(t);
    clusterCreate('web', { dir });
    assert.equal(clusterAdd('web', 'a', 'http://web-1.example.com', { keyEnv: 'A_KEY' }, { dir }), 1);
    const key = fakeKey();
    assert.equal(clusterAdd('web', 'a', 'https://web-1.example.com', { keyEnv: key }, { dir }), 1);
    assert.equal(clusterAdd('web', 'a', 'https://web-1.example.com/?key=' + key, { keyEnv: 'A_KEY' }, { dir }), 1);
    assert.equal(clusterAdd('web', 'a', 'https://web-1.example.com', {}, { dir }), 1);
    const text = printed.read();
    assert.ok(text.includes('Plain http is allowed only for 127.0.0.1'));
    assert.equal(text.includes(key), false);
    assert.equal(fs.readFileSync(clustersPath(dir), 'utf8').includes(key), false);
    assert.equal(new ClusterStore(dir).get('web')?.members.length, 0);
  });
});

describe('vigyl cluster run', () => {
  it('one completes, one waits for approval then completes, one gets 401; each server gets only its own key', async (t) => {
    const keyA = fakeKey();
    const keyB = fakeKey();
    const keyC = fakeKey();
    const a = await fakeApi(() => ({ status: 200, body: completed(ID_A) }));
    const b = await fakeApi((req, count) => {
      if (req.method === 'POST') return { status: 202, body: approvalRequired(ID_B) };
      return count < 3 ? { status: 202, body: approvalRequired(ID_B) } : { status: 200, body: completed(ID_B, { command: 'sudo systemctl restart nginx', output: 'ok' }) };
    });
    // A server that echoes the key it was sent must not get it printed.
    const c = await fakeApi((req) => ({ status: 401, body: { error: 'unauthorized', message: 'bad key ' + (req.authorization ?? '') } }));
    addMembers([['web-1', a.url, 'A_KEY'], ['web-2', b.url, 'B_KEY'], ['web-3', c.url, 'C_KEY']]);
    const env = { A_KEY: keyA, B_KEY: keyB, C_KEY: keyC };

    const printed = output(t);
    const code = await clusterRun('web', 'show disk usage', {}, { dir, env, pollIntervalMs: 5 });
    const text = printed.read();
    assert.equal(code, 1);
    assert.ok(text.includes('web-1  completed  exit 0  $ df -h'), text);
    assert.ok(text.includes('| Filesystem Size'));
    assert.ok(text.includes('web-2  completed'));
    assert.ok(text.includes('web-3  error  HTTP 401: the server refused the key in $C_KEY'));
    assert.ok(text.includes('2 ok / 0 waiting / 1 failed'));
    for (const key of [keyA, keyB, keyC]) assert.equal(text.includes(key), false);

    assert.deepEqual(a.seen.map((req) => req.authorization), ['Bearer ' + keyA]);
    assert.ok(b.seen.every((req) => req.authorization === 'Bearer ' + keyB));
    assert.deepEqual(b.seen.map((req) => req.method + ' ' + req.url), [
      'POST /v1/commands', 'GET /v1/commands/' + ID_B, 'GET /v1/commands/' + ID_B,
    ]);
    assert.deepEqual(c.seen.map((req) => req.authorization), ['Bearer ' + keyC]);
    for (const server of [a, b, c]) {
      for (const req of server.seen) assert.equal(req.url.includes('vgk_'), false, 'never a key in the URL');
    }
    assert.deepEqual(JSON.parse(a.seen[0]?.body ?? ''), { command: 'show disk usage' });
  });

  it('--json gives cluster, request, per-member results, a summary and the exit code', async (t) => {
    const keyA = fakeKey();
    const a = await fakeApi(() => ({ status: 200, body: completed(ID_A, { output: 'done ' + keyA }) }));
    const b = await fakeApi(() => ({ status: 202, body: approvalRequired(ID_B) }));
    addMembers([['web-1', a.url, 'A_KEY'], ['web-2', b.url, 'B_KEY']]);
    const printed = output(t);
    const code = await clusterRun('web', 'restart nginx', { json: true, timeout: '1' }, { dir, env: { A_KEY: keyA, B_KEY: fakeKey() }, pollIntervalMs: 200 });
    const report = JSON.parse(printed.read()) as ClusterRunReport;
    assert.equal(code, 2, 'none failed, one waiting');
    assert.equal(report.cluster, 'web');
    assert.equal(report.request, 'restart nginx');
    assert.deepEqual(report.summary, { total: 2, ok: 1, waiting: 1, failed: 0 });
    assert.equal(report.exitCode, 2);
    const [first, second] = report.results;
    assert.equal(first?.member, 'web-1');
    assert.equal(first?.state, 'completed');
    assert.equal(first?.exitCode, 0);
    assert.equal(first?.id, ID_A);
    assert.equal(first?.output, 'done vgk_****', 'the key is masked even in output');
    assert.equal(second?.state, 'approval_required');
    assert.equal(second?.waiting, true);
    assert.equal(second?.approvalId, 'apr_1');
    assert.equal(second?.command, 'sudo systemctl restart nginx');
    assert.equal(printed.read().includes(keyA), false);
  });

  it('a command that needs approval stays waiting until the timeout; the CLI never approves', async (t) => {
    const b = await fakeApi(() => ({ status: 202, body: approvalRequired(ID_B) }));
    addMembers([['web-2', b.url, 'B_KEY']]);
    const printed = output(t);
    const started = Date.now();
    const code = await clusterRun('web', 'restart nginx', { timeout: '1' }, { dir, env: { B_KEY: fakeKey() }, pollIntervalMs: 100 });
    assert.ok(Date.now() - started < 3000);
    assert.equal(code, 2);
    const text = printed.read();
    assert.ok(text.includes("approval_required  waiting: approve it on that server's phone or Telegram"), text);
    assert.ok(text.includes('0 ok / 1 waiting / 0 failed'));
    assert.ok(text.includes('cannot approve anything'));
    assert.ok(b.seen.length >= 2);
    assert.ok(b.seen.every((req) => req.method === 'POST' ? req.url === '/v1/commands' : req.url === '/v1/commands/' + ID_B), 'only POST and poll, no approve call');
  });

  it('denied and expired count as failed; a still-running command at the timeout is waiting', async (t) => {
    const d = await fakeApi((req) => req.method === 'POST' ? { status: 202, body: approvalRequired(ID_A) } : { status: 200, body: { id: ID_A, status: 'denied' } });
    const e = await fakeApi(() => ({ status: 200, body: { id: ID_B, status: 'expired' } }));
    const r = await fakeApi(() => ({ status: 202, body: { id: 'cmd_CCCCCCCCCCCCCCCC', status: 'running' } }));
    addMembers([['d', d.url, 'D_KEY'], ['e', e.url, 'E_KEY'], ['r', r.url, 'R_KEY']]);
    const printed = output(t);
    const code = await clusterRun('web', 'x', { timeout: '1' }, { dir, env: { D_KEY: fakeKey(), E_KEY: fakeKey(), R_KEY: fakeKey() }, pollIntervalMs: 50 });
    assert.equal(code, 1);
    const text = printed.read();
    assert.ok(text.includes('d  denied'));
    assert.ok(text.includes('e  expired'));
    assert.ok(text.includes('r  running  still running at the timeout'));
    assert.ok(text.includes('0 ok / 1 waiting / 2 failed'));
  });

  it('caps how many members run at once', async (t) => {
    let inFlight = 0;
    let most = 0;
    const server = http.createServer((req, res) => {
      inFlight++;
      most = Math.max(most, inFlight);
      req.resume();
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(completed(ID_A)));
      }, 60);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const members: Array<[string, string, string]> = [];
    const env: Record<string, string> = {};
    for (let i = 1; i <= 7; i++) {
      members.push(['m' + i, url, 'M' + i + '_KEY']);
      env['M' + i + '_KEY'] = fakeKey();
    }
    addMembers(members);
    output(t);
    assert.equal(await clusterRun('web', 'x', { parallel: '2' }, { dir, env }), 0);
    assert.equal(most, 2);
    most = 0;
    assert.equal(await clusterRun('web', 'x', {}, { dir, env }), 0);
    assert.equal(most, 4, 'default 4');
    assert.equal(await clusterRun('web', 'x', { parallel: String(MAX_PARALLEL + 1) }, { dir, env }), 1);
    assert.equal(await clusterRun('web', 'x', { parallel: '0' }, { dir, env }), 1);
  });

  it('reports unreachable, a missing or non-key variable, and sends nothing without a key', async (t) => {
    const closed = await fakeApi(() => ({ status: 200, body: {} }));
    const port = closed.url;
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    const live = await fakeApi(() => ({ status: 200, body: completed(ID_A) }));
    addMembers([['gone', port, 'GONE_KEY'], ['nokey', live.url, 'NO_KEY'], ['badkey', live.url, 'BAD_KEY']]);
    const printed = output(t);
    const code = await clusterRun('web', 'x', {}, { dir, env: { GONE_KEY: fakeKey(), BAD_KEY: 'not-a-key' } });
    assert.equal(code, 1);
    const text = printed.read();
    assert.ok(text.includes('gone  unreachable  ECONNREFUSED'), text);
    assert.ok(text.includes('nokey  error  $NO_KEY is not set; nothing was sent'));
    assert.ok(text.includes('badkey  error  $BAD_KEY does not hold a Vigyl API key'));
    assert.equal(live.seen.length, 0);
    assert.equal(text.includes('not-a-key'), false);
  });

  it('never follows a redirect: the key and the request stay with the member', async (t) => {
    const elsewhere = await fakeApi(() => ({ status: 200, body: completed(ID_A) }));
    const redirector = http.createServer((_req, res) => {
      res.writeHead(307, { Location: elsewhere.url + '/v1/commands' });
      res.end();
    });
    servers.push(redirector);
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const { port } = redirector.address() as AddressInfo;
    addMembers([['moved', 'http://127.0.0.1:' + port, 'MOVED_KEY']]);
    output(t);
    const code = await clusterRun('web', 'x', {}, { dir, env: { MOVED_KEY: fakeKey() } });
    assert.equal(code, 1);
    assert.equal(elsewhere.seen.length, 0, 'the redirect target got nothing, so no key either');
  });

  it('shows 403, 422 and lost contact while polling', async (t) => {
    const forbidden = await fakeApi(() => ({ status: 403, body: { error: 'forbidden' } }));
    const rejected = await fakeApi(() => ({ status: 422, body: { id: ID_A, status: 'rejected', reason: 'Blocked by the command policy.' } }));
    const flaky = await fakeApi((req) => req.method === 'POST' ? { status: 202, body: { id: ID_B, status: 'running' } } : { status: 503, body: {} });
    addMembers([['f', forbidden.url, 'F_KEY'], ['r', rejected.url, 'R_KEY'], ['l', flaky.url, 'L_KEY']]);
    const printed = output(t);
    const code = await clusterRun('web', 'x', {}, { dir, env: { F_KEY: fakeKey(), R_KEY: fakeKey(), L_KEY: fakeKey() }, pollIntervalMs: 5 });
    assert.equal(code, 1);
    const text = printed.read();
    assert.ok(text.includes('f  error  HTTP 403: the key in $F_KEY lacks the commands:run scope'));
    assert.ok(text.includes('r  error  HTTP 422 rejected: Blocked by the command policy.'), text);
    assert.ok(text.includes('l  unreachable  lost contact while following ' + ID_B));
  });

  it('refuses a bad request, an unknown or empty cluster, a bad timeout, and turned-off TLS checks', async (t) => {
    const printed = output(t);
    clusterCreate('empty', { dir });
    assert.equal(await clusterRun('nope', 'x', {}, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'x', {}, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', '', {}, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'a' + NL + 'b', {}, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'x'.repeat(2001), {}, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'x', { timeout: '0' }, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'x', { timeout: '3601' }, { dir, env: {} }), 1);
    assert.equal(await clusterRun('empty', 'x', {}, { dir, env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }), 1);
    const text = printed.read();
    assert.ok(text.includes('No cluster named nope'));
    assert.ok(text.includes('has no members'));
    assert.ok(text.includes('NODE_TLS_REJECT_UNAUTHORIZED=0'));
  });
});

describe('summarize and redactKeys', () => {
  const result = (ok: boolean, waiting: boolean): MemberResult => ({ member: 'm', url: 'u', state: ok ? 'completed' : 'error', ok, waiting });

  it('exit 0 only when every member is ok', () => {
    assert.equal(summarize([result(true, false), result(true, false)]).exitCode, 0);
    assert.equal(summarize([result(true, false), result(false, true)]).exitCode, 2);
    assert.equal(summarize([result(true, false), result(false, false)]).exitCode, 1);
    assert.equal(summarize([result(false, true), result(false, false)]).exitCode, 1);
  });

  it('masks the given keys and anything shaped like one', () => {
    const key = fakeKey();
    assert.equal(redactKeys('a ' + key + ' b', [key]), 'a vgk_**** b');
    assert.equal(redactKeys('x ' + fakeKey(), []), 'x vgk_****');
  });
});
