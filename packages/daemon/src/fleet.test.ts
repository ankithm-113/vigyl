import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ClusterStore, type Cluster } from './cluster-store';
import {
  FleetStore,
  backoffDelay,
  checkMemberHealth,
  fleetHealth,
  fleetPath,
  fleetSummary,
  parseAptSimulation,
  type MemberHealth,
} from './fleet';

const NL = String.fromCharCode(10);
let dir: string;

/** A key-shaped value made at run time, never written into the source. */
function fakeKey(): string {
  return ['vgk', randomBytes(32).toString('base64url')].join('_');
}

function cluster(): Cluster {
  const store = new ClusterStore(dir);
  store.create('pis');
  store.addMember('pis', { name: 'pi-1', url: 'https://pi-1.example.com', key_env: 'PI1_KEY' });
  store.addMember('pis', { name: 'pi-2', url: 'https://pi-2.example.com', key_env: 'PI2_KEY' });
  store.addMember('pis', { name: 'pi-3', url: 'https://pi-3.example.com', key_env: 'PI3_KEY' });
  return store.get('pis')!;
}

type Step = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';

/** A fetch that answers each URL from its own script, recording calls. */
function scripted(scripts: Record<string, Step[]>) {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
    const host = new URL(url).host;
    const step = scripts[host]?.shift() ?? 'network';
    if (step === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'EHOSTUNREACH' } });
    return new Response(step.body === undefined ? '' : JSON.stringify(step.body), { status: step.status, headers: step.headers });
  }) as typeof fetch;
  return { fetcher, calls };
}

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-fleet-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('fleet tags', () => {
  it('tags members, selects by tag and stores the file owner-only', () => {
    const c = cluster();
    const store = new FleetStore(dir);
    assert.deepEqual(store.tag(c, 'pi-1', ['garage', 'pi4']), ['garage', 'pi4']);
    store.tag(c, 'PI-2', ['garage']);
    assert.deepEqual(store.select(c, 'garage').map((m) => m.name), ['pi-1', 'pi-2']);
    assert.deepEqual(store.select(c, 'pi4').map((m) => m.name), ['pi-1']);
    assert.equal(store.select(c).length, 3);
    assert.deepEqual(store.untag(c, 'pi-1', ['garage']), ['pi4']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(fleetPath(dir)).mode & 0o777, 0o600);
  });

  it('refuses bad tags, unknown members and too many tags', () => {
    const c = cluster();
    const store = new FleetStore(dir);
    assert.throws(() => store.tag(c, 'pi-1', ['Bad Tag']), /A tag is/);
    assert.throws(() => store.tag(c, 'nope', ['x']), /no member named nope/);
    assert.throws(() => store.tag(c, 'pi-1', Array.from({ length: 17 }, (_, i) => 't' + i)), /At most 16/);
    assert.throws(() => store.select(c, '../x'), /Not a tag/);
  });

  it('refuses a file holding something key-shaped, and a broken file', () => {
    fs.mkdirSync(path.join(dir, '.vigyl'), { recursive: true });
    fs.writeFileSync(fleetPath(dir), JSON.stringify({ clusters: { pis: { 'pi-1': { tags: [], state: 'unknown', failures: 0, message: fakeKey() } } } }));
    assert.throws(() => new FleetStore(dir).records('pis'), /looks like an API key/);
    fs.writeFileSync(fleetPath(dir), '{ nope');
    assert.throws(() => new FleetStore(dir).records('pis'), /not valid JSON/);
  });
});

describe('fleet health over unreliable networks', () => {
  it('backs off exponentially with jitter, capped', () => {
    assert.equal(backoffDelay(1, 1000, 8000, () => 0), 500);
    assert.equal(backoffDelay(1, 1000, 8000, () => 1), 1000);
    assert.equal(backoffDelay(3, 1000, 8000, () => 1), 4000);
    assert.equal(backoffDelay(9, 1000, 8000, () => 1), 8000);
    assert.ok(backoffDelay(2, 1000, 8000) >= 1000);
  });

  it('retries a flaky member until it answers, and calls a dead one offline after every try', async () => {
    const c = cluster();
    const env = { PI1_KEY: fakeKey(), PI2_KEY: fakeKey(), PI3_KEY: fakeKey() };
    const ok = { status: 200, body: { version: '1.6.0', uptimeSeconds: 99, plan: 'free', busy: false, pendingApprovals: 1, extra: 'x' } };
    const { fetcher, calls } = scripted({
      'pi-1.example.com': [ok],
      'pi-2.example.com': ['network', { status: 503 }, ok],
      'pi-3.example.com': ['network', 'network', 'network'],
    });
    const waits: number[] = [];
    const results = await fleetHealth(c.members, { env, fetch: fetcher, sleep: async (ms) => { waits.push(ms); }, random: () => 1, now: () => 5000 });
    assert.deepEqual(results.map((r) => [r.member, r.state, r.attempts]), [['pi-1', 'online', 1], ['pi-2', 'online', 3], ['pi-3', 'offline', 3]]);
    assert.deepEqual(results[1]!.status, { version: '1.6.0', uptimeSeconds: 99, plan: 'free', busy: false, pendingApprovals: 1 });
    assert.match(results[2]!.message!, /no answer after 3 tries: EHOSTUNREACH/);
    assert.deepEqual(waits.sort((a, b) => a - b), [1000, 1000, 2000, 2000]);
    for (const call of calls) assert.ok(call.url.endsWith('/v1/status') && !call.url.includes('vgk_'));
    assert.equal(calls.filter((call) => call.url.includes('pi-1')).every((call) => call.auth === 'Bearer ' + env.PI1_KEY), true);
    const summary = fleetSummary(results);
    assert.deepEqual([summary.online, summary.offline, summary.error, summary.pendingApprovals], [2, 1, 0, 2]);
    assert.deepEqual(summary.versions, { '1.6.0': 2 });
  });

  it('does not retry a refused key or a wrong URL, and sends nothing without a key', async () => {
    const c = cluster();
    const { fetcher, calls } = scripted({ 'pi-1.example.com': [{ status: 401 }], 'pi-2.example.com': [{ status: 404 }] });
    const results = await fleetHealth(c.members, { env: { PI1_KEY: fakeKey(), PI2_KEY: fakeKey(), PI3_KEY: 'not-a-key' }, fetch: fetcher, sleep: async () => undefined });
    assert.deepEqual(results.map((r) => r.state), ['error', 'error', 'error']);
    assert.match(results[0]!.message!, /refused the key in [$]PI1_KEY/);
    assert.match(results[2]!.message!, /nothing was sent/);
    assert.equal(calls.length, 2);
  });

  it('honours Retry-After on 429 within the cap', async () => {
    const member = cluster().members[0]!;
    const { fetcher } = scripted({ 'pi-1.example.com': [{ status: 429, headers: { 'retry-after': '3' } }, { status: 200, body: {} }] });
    const waits: number[] = [];
    const result = await checkMemberHealth(member, { env: { PI1_KEY: fakeKey() }, fetch: fetcher, sleep: async (ms) => { waits.push(ms); } });
    assert.equal(result.state, 'online');
    assert.deepEqual(waits, [3000]);
  });

  it('keeps per-member results: an offline member keeps its last-seen time and counts failures', () => {
    const c = cluster();
    const store = new FleetStore(dir);
    const seen = (member: string, state: MemberHealth['state'], at: number): MemberHealth => ({ member, url: 'https://x', state, attempts: 1, checkedAt: at, ...(state === 'online' ? { status: { version: '1.6.0' } } : { message: 'down' }) });
    store.recordHealth(c.name, [seen('pi-1', 'online', 1000), seen('pi-2', 'online', 1000)]);
    store.recordHealth(c.name, [seen('pi-1', 'offline', 2000), seen('pi-2', 'online', 2000)]);
    store.recordHealth(c.name, [seen('pi-1', 'offline', 3000)]);
    const one = store.record(c.name, 'pi-1');
    assert.equal(one.state, 'offline');
    assert.equal(one.lastSeen, 1000);
    assert.equal(one.lastCheck, 3000);
    assert.equal(one.failures, 2);
    assert.equal(one.status?.version, '1.6.0');
    assert.equal(store.record(c.name, 'pi-2').lastSeen, 2000);
    assert.equal(store.record(c.name, 'pi-3').state, 'unknown');
  });
});

describe('OS update dry runs', () => {
  it('reads the apt-get -s summary and package names', () => {
    const out = ['Reading package lists...', 'Calculating upgrade...', 'Inst openssl [3.0.11-1] (3.0.13-1 Debian-Security:12/stable-security [arm64])',
      'Inst libssl3 [3.0.11-1] (3.0.13-1 Debian-Security:12/stable-security [arm64])', 'Conf openssl (3.0.13-1)',
      '2 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.'].join(NL);
    assert.deepEqual(parseAptSimulation(out), { upgradable: 2, newlyInstalled: 0, remove: 0, held: 1, packages: ['openssl', 'libssl3'] });
    assert.deepEqual(parseAptSimulation('E: Could not open lock file'), { packages: [] });
  });

  it('records an update check per member', () => {
    const c = cluster();
    const store = new FleetStore(dir);
    store.recordUpdates(c.name, 'pi-1', { checkedAt: 10, state: 'ok', upgradable: 2, packages: ['openssl'] });
    store.recordUpdates(c.name, 'pi-2', { checkedAt: 10, state: 'unreachable', message: 'no answer' });
    assert.equal(store.record(c.name, 'pi-1').updates?.upgradable, 2);
    assert.equal(store.record(c.name, 'pi-1').lastSeen, 10);
    assert.equal(store.record(c.name, 'pi-2').lastSeen, undefined);
  });
});
