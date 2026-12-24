import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { ClusterStore, FleetStore } from '@vigylx/daemon';
import { ago, fleetShow, fleetStatus, fleetTag, fleetUpdates, fleetUpgrade } from './fleet';

const NL = String.fromCharCode(10);
let dir: string;

function fakeKey(): string {
  return ['vgk', randomBytes(32).toString('base64url')].join('_');
}

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(NL) };
}

type Answer = { status: number; body?: unknown } | 'network';

/** A fetch that answers per host and path from scripts; records every call. */
function scripted(script: (host: string, method: string, pathname: string, body: string) => Answer) {
  const calls: Array<{ host: string; method: string; path: string; body: string; auth?: string }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ host: url.host, method: init?.method ?? 'GET', path: url.pathname, body, auth: (init?.headers as Record<string, string>)?.Authorization });
    const answer = script(url.host, init?.method ?? 'GET', url.pathname, body);
    if (answer === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
  }) as typeof fetch;
  return { fetcher, calls };
}

let env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-fleet-cli-'));
  const store = new ClusterStore(dir);
  store.create('pis');
  for (const n of [1, 2, 3]) store.addMember('pis', { name: 'pi-' + n, url: 'https://pi-' + n + '.example.com', key_env: 'PI' + n + '_KEY' });
  env = { PI1_KEY: fakeKey(), PI2_KEY: fakeKey(), PI3_KEY: fakeKey() };
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const APT = ['Reading package lists...', 'Inst openssl [3.0.11-1] (3.0.13-1 Debian-Security [arm64])', '1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.'].join(NL);

describe('vigyl fleet', () => {
  it('formats last-seen times', () => {
    assert.equal(ago(undefined, 0), 'never');
    assert.equal(ago(0, 90_000), '2 min ago');
    assert.equal(ago(0, 7_200_000), '2 h ago');
  });

  it('checks status per tag with retries, and remembers an offline member', async (t) => {
    const out = output(t);
    assert.equal(fleetTag('pis', 'pi-1', ['garage'], { dir }), 0);
    assert.equal(fleetTag('pis', 'pi-2', ['garage'], { dir }), 0);
    let flaky = 0;
    const { fetcher, calls } = scripted((host) => {
      if (host.startsWith('pi-1')) return { status: 200, body: { version: '1.6.0', busy: false, pendingApprovals: 0 } };
      if (host.startsWith('pi-2')) return 'network';
      flaky++;
      return { status: 200, body: {} };
    });
    const code = await fleetStatus('pis', { tag: 'garage' }, { dir, env, fetch: fetcher, sleep: async () => undefined, now: () => 1000 });
    assert.equal(code, 1);
    assert.equal(flaky, 0, 'pi-3 has no garage tag');
    assert.equal(calls.filter((c) => c.host.startsWith('pi-2')).length, 3);
    assert.match(out.read(), /pi-2 +offline/);
    assert.match(out.read(), /1 online [/] 1 offline [/] 0 error/);
    const store = new FleetStore(dir);
    assert.equal(store.record('pis', 'pi-1').lastSeen, 1000);
    assert.equal(store.record('pis', 'pi-2').failures, 1);
    for (const key of [env.PI1_KEY!, env.PI2_KEY!]) assert.ok(!out.read().includes(key));
    assert.equal(fleetShow('pis', {}, { dir, now: () => 61_000 }), 0);
    assert.match(out.read(), /pi-1 +online +seen 1 min ago/);
  });

  it('runs the apt-get dry run, retries an unreachable member, and stores the counts per member', async (t) => {
    const out = output(t);
    let pi2 = 0;
    const { fetcher, calls } = scripted((host, method) => {
      if (method !== 'POST') return { status: 404 };
      if (host.startsWith('pi-2') && pi2++ === 0) return 'network';
      if (host.startsWith('pi-3')) return { status: 200, body: { id: 'cmd_' + 'a'.repeat(16), status: 'completed', success: true, exitCode: 0, outputOmitted: true } };
      return { status: 200, body: { id: 'cmd_' + 'b'.repeat(16), status: 'completed', success: true, exitCode: 0, output: APT } };
    });
    const code = await fleetUpdates('pis', {}, { dir, env, fetch: fetcher, sleep: async () => undefined, now: () => 5000 });
    assert.equal(code, 1);
    const posts = calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 4);
    for (const p of posts) assert.equal(JSON.parse(p.body).command, 'apt-get -s upgrade');
    const store = new FleetStore(dir);
    assert.equal(store.record('pis', 'pi-1').updates?.upgradable, 1);
    assert.deepEqual(store.record('pis', 'pi-2').updates?.packages, ['openssl']);
    assert.equal(store.record('pis', 'pi-3').updates?.state, 'no_output');
    assert.match(out.read(), /vigyl fleet upgrade pis --all/);
  });

  it('sends the real upgrade once, never retries it, and reports members waiting for approval', async (t) => {
    const out = output(t);
    assert.equal(await fleetUpgrade('pis', {}, { dir, env }), 1);
    assert.match(out.read(), /Give --tag/);
    const { fetcher, calls } = scripted((host, method) => {
      if (host.startsWith('pi-3')) return 'network';
      if (method === 'POST') return { status: 202, body: { id: 'cmd_' + 'c'.repeat(16), status: 'approval_required', approvalId: 'ap1', command: 'apt-get -y upgrade' } };
      return { status: 200, body: { id: 'cmd_' + 'c'.repeat(16), status: 'approval_required', approvalId: 'ap1' } };
    });
    let clock = 0;
    const code = await fleetUpgrade('pis', { all: true }, { dir, env, fetch: fetcher, sleep: async () => undefined, now: () => (clock += 60_000), pollIntervalMs: 1 });
    assert.equal(code, 1);
    assert.equal(calls.filter((c) => c.method === 'POST' && c.host.startsWith('pi-3')).length, 1);
    const post = calls.find((c) => c.method === 'POST')!;
    assert.match(JSON.parse(post.body).command, /must be approved by a person first/);
    assert.match(out.read(), /waiting for approval/);
    assert.match(out.read(), /cannot approve/);
  });

  it('refuses an unknown cluster, bad tags and bad attempts', async (t) => {
    const out = output(t);
    assert.equal(fleetTag('nope', 'pi-1', ['x'], { dir }), 1);
    assert.equal(fleetTag('pis', 'pi-1', ['Bad Tag'], { dir }), 1);
    assert.equal(await fleetStatus('pis', { attempts: '99' }, { dir, env }), 1);
    assert.equal(await fleetStatus('pis', { tag: 'none-have-it' }, { dir, env }), 1);
    assert.match(out.read(), /No cluster named nope/);
    assert.match(out.read(), /--attempts is a whole number/);
    assert.match(out.read(), /No member of pis has the tag/);
  });
});
