import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BillingManager, type BillingOptions } from './billing';

const KEY = 'fixture-license_ab12';
const URL = 'https://billing.example';
const GOOD = { valid: true, plan: 'pro', validUntil: '2028-01-01T00:00:00Z' };
let stateDir: string;
let date: Date;

function response(data: unknown): typeof fetch {
  return async () => Response.json(data);
}
function manager(overrides: Partial<BillingOptions> = {}): BillingManager {
  return new BillingManager({
    stateDir, billingUrl: URL, now: () => date, fetch: response(GOOD), ...overrides,
  });
}
function file(name: string): string {
  return path.join(stateDir, name);
}

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-billing-')), '.vigyl');
  date = new Date('2026-12-15T12:00:00Z');
});
afterEach(() => fs.rmSync(path.dirname(stateDir), { recursive: true, force: true }));

describe('billing', () => {
  it('uses effective-plan seat defaults and explicit paid seat counts', async () => {
    const free = manager();
    await free.init();
    assert.equal(free.seatLimit(), 1);
    for (const [plan, seats, expected] of [
      ['free', 99, 1], ['pro', undefined, 1], ['pro', 3, 3],
      ['team', undefined, 10], ['team', 20, 20],
      // Enterprise is unlimited, whatever (if anything) the reply says.
      ['enterprise', null, null], ['enterprise', undefined, null], ['enterprise', 5, null],
    ] as const) {
      const billing = manager({ fetch: response({ ...GOOD, plan, seats }) });
      await billing.init();
      assert.equal((await billing.activateLicense(KEY)).success, true);
      assert.equal(billing.seatLimit(), expected);
    }
  });

  it('reduces the seat limit to one as soon as a paid license expires', async () => {
    const billing = manager({ fetch: response({
      ...GOOD, plan: 'team', seats: 20, validUntil: '2026-12-15T13:00:00Z',
    }) });
    await billing.init();
    assert.equal((await billing.activateLicense(KEY)).success, true);
    assert.equal(billing.seatLimit(), 20);
    date = new Date('2026-12-15T13:00:00Z');
    assert.equal(billing.seatLimit(), 1);
    const restarted = manager({ fetch: async () => { throw new Error('unexpected fetch'); } });
    await restarted.init();
    assert.equal(restarted.seatLimit(), 1);
  });

  it('refunds a command, persists it, and never goes below zero', async () => {
    const billing = manager({ freeLimit: 1 });
    await billing.init();
    billing.refundCommand();
    assert.equal(billing.getUsageSummary().used, 0);
    billing.recordCommand();
    assert.equal(billing.checkCommandAllowed().allowed, false);
    billing.refundCommand();
    assert.equal(billing.checkCommandAllowed().allowed, true);
    const restarted = manager({ freeLimit: 1 });
    await restarted.init();
    assert.equal(restarted.getUsageSummary().used, 0);
  });

  it('starts free, enforces the limit, persists usage and reports UTC reset days', async () => {
    const billing = manager();
    await billing.init();
    assert.deepEqual(billing.getUsageSummary(), {
      plan: 'free', used: 0, limit: 100, month: '2026-12', resetsInDays: 17,
    });
    for (let i = 0; i < 100; i++) {
      assert.deepEqual(billing.checkCommandAllowed(), { allowed: true });
      billing.recordCommand();
    }
    const restarted = manager();
    await restarted.init();
    assert.equal(restarted.getUsageSummary().used, 100);
    assert.deepEqual(restarted.checkCommandAllowed(), {
      allowed: false,
      message: [
        'Free tier limit reached (100 commands this month).',
        'Resets in 17 days.',
        'Upgrade at vigyl.dev/pricing, or if you already have a key: vigyl license activate <key>',
      ].join(String.fromCharCode(10)),
    });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(file('usage.json')).mode & 0o777, 0o600);
    }
  });

  it('saves the trimmed key and status with private permissions and revalidates at 24 hours', async () => {
    let calls = 0;
    const fake: typeof fetch = async (url, init) => {
      calls++;
      assert.equal(url, URL + '/license/validate');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.body, JSON.stringify({ key: KEY }));
      assert.ok(init?.signal instanceof AbortSignal);
      return Response.json(GOOD);
    };
    const billing = manager({ fetch: fake });
    await billing.init();
    assert.equal((await billing.activateLicense('  ' + KEY + '  ')).success, true);
    assert.ok(fs.readFileSync(file('license.key'), 'utf8') === KEY);
    assert.equal(JSON.parse(fs.readFileSync(file('license.json'), 'utf8')).plan, 'pro');
    if (process.platform !== 'win32') {
      for (const name of ['license.key', 'license.json']) {
        assert.equal(fs.statSync(file(name)).mode & 0o777, 0o600);
      }
    }
    date = new Date('2026-12-16T11:59:59Z');
    await manager({ fetch: fake }).init();
    assert.equal(calls, 1);
    date = new Date('2026-12-16T12:00:00Z');
    const restarted = manager({ fetch: fake });
    await restarted.init();
    assert.equal(calls, 2);
    assert.equal(restarted.getUsageSummary().keyHint, '*'.repeat(KEY.length - 4) + 'ab12');
    assert.equal(restarted.getUsageSummary().plan, 'pro');
  });

  it('rejects bad key shapes before fetch, including internal whitespace and oversized keys', async () => {
    let calls = 0;
    const billing = manager({ fetch: async () => { calls++; return Response.json(GOOD); } });
    await billing.init();
    for (const key of ['', 'a'.repeat(7), 'a'.repeat(201), 'bad license!', 'abc' + String.fromCharCode(10) + 'defgh', 'bad.key123']) {
      const result = await billing.activateLicense(key);
      assert.equal(result.success, false);
      assert.match(result.message, /format/);
    }
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it('refuses invalid and malformed replies, including invalid optional fields', async () => {
    for (const reply of [
      { ...GOOD, valid: false },
      { ...GOOD, valid: 'true' },
      { ...GOOD, plan: 'platinum' },
      { ...GOOD, plan: 'ENTERPRISE', seats: null },
      { ...GOOD, validUntil: 'not a date' },
      { ...GOOD, seats: 0 },
      // Only Enterprise may be unlimited: null seats on PRO or TEAM is malformed.
      { ...GOOD, seats: null },
      { ...GOOD, plan: 'team', seats: null },
      { ...GOOD, plan: 'enterprise', seats: 0 },
      { ...GOOD, seats: 1.5 },
      { ...GOOD, teamId: 12 },
      { valid: true, plan: 'pro' },
      { ...GOOD, validUntil: '2026-01-01' },
    ]) {
      const billing = manager({ fetch: response(reply) });
      await billing.init();
      assert.equal((await billing.activateLicense(KEY)).success, false);
      assert.equal(billing.getUsageSummary().plan, 'free');
      assert.deepEqual(fs.readdirSync(stateDir), []);
    }
  });

  it('does not overwrite a good license when a new activation fails', async () => {
    let data: unknown = GOOD;
    const billing = manager({ fetch: async () => Response.json(data) });
    await billing.init();
    assert.equal((await billing.activateLicense(KEY)).success, true);
    data = { ...GOOD, valid: false };
    assert.equal((await billing.activateLicense('another-test-key')).success, false);
    assert.ok(fs.readFileSync(file('license.key'), 'utf8') === KEY);
    assert.equal(billing.getUsageSummary().plan, 'pro');
  });

  it('deletes revoked license and downgrades after the cache expires', async () => {
    const billing = manager();
    await billing.init();
    await billing.activateLicense(KEY);
    date = new Date('2026-12-17T00:00:00Z');
    const restarted = manager({ fetch: response({ ...GOOD, valid: false }) });
    await restarted.init();
    assert.equal(restarted.getUsageSummary().plan, 'free');
    assert.equal(restarted.getUsageSummary().keyHint, undefined);
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  // The real billing server answers a bad key with just { valid: false }. The
  // tests above sent { ...GOOD, valid: false }, so this passed here and failed
  // against the server (found by the billing-server round trip).
  it('treats a bare { valid: false } reply as invalid, on activation and on re-check', async () => {
    const fresh = manager({ fetch: response({ valid: false }) });
    await fresh.init();
    const result = await fresh.activateLicense(KEY);
    assert.equal(result.success, false);
    assert.equal(result.message, 'Invalid or expired license key.');

    const billing = manager();
    await billing.init();
    await billing.activateLicense(KEY);
    date = new Date('2026-12-17T00:00:00Z');
    const restarted = manager({ fetch: response({ valid: false }) });
    await restarted.init();
    assert.equal(restarted.getUsageSummary().plan, 'free');
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it('keeps cached status on network errors and timeouts but not malformed replies', async () => {
    const billing = manager();
    await billing.init();
    await billing.activateLicense(KEY);
    date = new Date('2026-12-17T00:00:00Z');
    for (const error of [new Error('offline'), new DOMException('timed out', 'TimeoutError')]) {
      const offline = manager({ fetch: async () => { throw error; } });
      await offline.init();
      assert.equal(offline.getUsageSummary().plan, 'pro');
    }
    const interrupted = manager({
      fetch: async () => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('connection lost')); },
      })),
    });
    await interrupted.init();
    assert.equal(interrupted.getUsageSummary().plan, 'pro');
    const malformed = manager({ fetch: response({ valid: true }) });
    await malformed.init();
    assert.equal(malformed.getUsageSummary().plan, 'free');
  });

  it('enforces the local expiry even during a fresh cache and on a running manager', async () => {
    const billing = manager({ freeLimit: 1, fetch: response({ ...GOOD, validUntil: '2026-12-15T13:00:00Z' }) });
    await billing.init();
    await billing.activateLicense(KEY);
    billing.recordCommand();
    date = new Date('2026-12-15T13:00:00Z');
    assert.equal(billing.checkCommandAllowed().allowed, false);
    const restarted = manager({ freeLimit: 1, fetch: async () => { throw new Error('unexpected fetch'); } });
    await restarted.init();
    assert.equal(restarted.getUsageSummary().plan, 'free');
    assert.equal(restarted.checkCommandAllowed().allowed, false);
  });

  it('resets syntactically corrupt and schema-invalid state to defaults', async () => {
    fs.mkdirSync(stateDir);
    fs.writeFileSync(file('license.key'), KEY);
    for (const corrupt of ['{', JSON.stringify({ plan: 'pro', cachedAt: 'bogus', commandCount: -1 })]) {
      fs.writeFileSync(file('license.json'), corrupt);
      fs.writeFileSync(file('usage.json'), corrupt);
      const billing = manager();
      await billing.init();
      assert.equal(billing.getUsageSummary().plan, 'free');
      assert.equal(billing.getUsageSummary().used, 0);
    }
  });

  it('resets UTC month in check and record independently', async () => {
    const billing = manager({ freeLimit: 1 });
    await billing.init();
    billing.recordCommand();
    assert.equal(billing.checkCommandAllowed().allowed, false);
    date = new Date('2027-01-01T00:00:00Z');
    assert.equal(billing.checkCommandAllowed().allowed, true);
    assert.equal(billing.getUsageSummary().used, 0);
    billing.recordCommand();
    date = new Date('2027-02-01T00:00:00Z');
    billing.recordCommand();
    assert.equal(billing.getUsageSummary().used, 1);
    assert.equal(billing.getUsageSummary().month, '2027-02');
  });

  for (const plan of ['pro', 'team', 'enterprise'] as const) {
    it(`counts unlimited ${plan} usage`, async () => {
      const seats = plan === 'enterprise' ? null : 2;
      const billing = manager({ freeLimit: 1, fetch: response({ ...GOOD, plan, seats, teamId: 'team-test' }) });
      await billing.init();
      assert.equal((await billing.activateLicense(KEY)).success, true);
      for (let i = 0; i < 3; i++) {
        assert.deepEqual(billing.checkCommandAllowed(), { allowed: true });
        billing.recordCommand();
      }
      const summary = billing.getUsageSummary();
      assert.equal(summary.plan, plan);
      assert.equal(summary.limit, null);
      assert.equal(summary.used, 3);
    });
  }

  it('loads a 0.5.0-era cached licence file (pro or team, integer seats) unchanged, without a fetch', async () => {
    const offline: typeof fetch = async () => { throw new Error('unexpected fetch'); };
    for (const [plan, seats] of [['pro', 3], ['team', 10]] as const) {
      fs.mkdirSync(stateDir, { recursive: true });
      // Written exactly as 0.5.0 wrote it: JSON.stringify(status, null, 2).
      const cached = JSON.stringify({ plan, validUntil: '2028-01-01T00:00:00Z', seats, teamId: 'team-test',
        cachedAt: '2026-12-15T06:00:00.000Z' }, null, 2);
      fs.writeFileSync(file('license.json'), cached);
      fs.writeFileSync(file('license.key'), KEY);
      const billing = manager({ fetch: offline });
      await billing.init();
      assert.equal(billing.getUsageSummary().plan, plan);
      assert.equal(billing.getUsageSummary().limit, null);
      assert.equal(billing.seatLimit(), seats);
      assert.equal(fs.readFileSync(file('license.json'), 'utf8'), cached);
    }
  });

  it('caches an Enterprise licence, reloads it unlimited, and drops to one seat when it expires', async () => {
    const billing = manager({ fetch: response({ ...GOOD, plan: 'enterprise', seats: null,
      validUntil: '2026-12-16T00:00:00Z' }) });
    await billing.init();
    const activated = await billing.activateLicense(KEY);
    assert.equal(activated.success, true);
    assert.equal(activated.message, 'Activated ENTERPRISE plan. Valid until 2026-12-16T00:00:00Z.');
    assert.equal(JSON.parse(fs.readFileSync(file('license.json'), 'utf8')).seats, null);
    const restarted = manager({ fetch: async () => { throw new Error('unexpected fetch'); } });
    await restarted.init();
    assert.equal(restarted.getUsageSummary().plan, 'enterprise');
    assert.equal(restarted.getUsageSummary().limit, null);
    assert.equal(restarted.seatLimit(), null);
    date = new Date('2026-12-16T00:00:00Z');
    assert.equal(restarted.getUsageSummary().plan, 'free');
    assert.equal(restarted.seatLimit(), 1);
  });

  it('ignores a cached file that claims unlimited seats for PRO or TEAM', async () => {
    for (const plan of ['pro', 'team']) {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(file('license.json'), JSON.stringify({ plan, validUntil: '2028-01-01T00:00:00Z', seats: null,
        cachedAt: '2026-12-15T06:00:00.000Z' }));
      fs.writeFileSync(file('license.key'), KEY);
      const billing = manager({ fetch: async () => { throw new Error('unexpected fetch'); } });
      await billing.init();
      assert.equal(billing.getUsageSummary().plan, 'free');
      assert.equal(billing.seatLimit(), 1);
    }
  });
});
