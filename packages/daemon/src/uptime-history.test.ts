import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import type { CertFetcher } from './cert-watch';
import {
  UPTIME_HOURS,
  UPTIME_RING,
  UptimeStore,
  certTargetOf,
  certificateStatuses,
  formatUptime,
  percentile,
  uptimePath,
} from './uptime-history';

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-uptime-'));
  roots.push(dir);
  return dir;
}

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 1, 0, 0, 0);

describe('uptime history', () => {
  it('keeps a ring of the last 288 samples and 168 hourly buckets per service', () => {
    const store = new UptimeStore();
    for (let i = 0; i < UPTIME_RING + 50; i++) store.record([{ name: 'api', up: true, detail: 'HTTP 200', latencyMs: 10 }], START + i * 300_000);
    assert.equal(store.samples('api').length, UPTIME_RING);
    for (let i = 0; i < UPTIME_HOURS + 20; i++) store.record([{ name: 'api', up: true, detail: 'ok', latencyMs: 10 }], START + 2 * 86_400_000 + i * HOUR);
    assert.equal(store.hours('api').length, UPTIME_HOURS);
  });

  it('gives p50/p95 and up % for 24h from samples, and 7d from the hours', () => {
    let now = START;
    const store = new UptimeStore({ now: () => now });
    // 20 checks over the last day: 18 up with 10..180 ms, 2 down.
    for (let i = 0; i < 20; i++) {
      const up = i !== 3 && i !== 7;
      store.record([{ name: 'web', up, detail: up ? 'HTTP 200' : 'HTTP 503', ...(up ? { latencyMs: (i + 1) * 10 } : {}) }], START + i * HOUR);
    }
    now = START + 20 * HOUR;
    const summary = store.summary('web');
    assert.equal(summary.checks24h, 20);
    assert.equal(summary.upPercent24h, 90);
    assert.equal(summary.p50ms24h, 110);
    assert.equal(summary.p95ms24h, 200);
    assert.equal(summary.upPercent7d, 90);
    assert.equal(summary.checks7d, 20);
    assert.equal(summary.last?.up, true);
  });

  it('writes .vigyl/uptime.json owner-only and reads it back after a restart', () => {
    const dir = tempDir();
    const store = new UptimeStore({ stateDir: dir });
    store.record([{ name: 'db', up: false, detail: 'ECONNREFUSED' }], START);
    const file = uptimePath(dir);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const again = new UptimeStore({ stateDir: dir });
    assert.deepEqual(again.samples('db'), [{ at: START, up: false }]);
  });

  it('keeps names as names: "__proto__" is a service, not a prototype', () => {
    const dir = tempDir();
    const store = new UptimeStore({ stateDir: dir });
    store.record([{ name: '__proto__', up: true, detail: 'ok', latencyMs: 5 }], START);
    const again = new UptimeStore({ stateDir: dir });
    assert.deepEqual(again.names(), ['__proto__']);
    assert.equal(({} as Record<string, unknown>).up, undefined);
  });

  it('ignores a corrupt file rather than failing', () => {
    const dir = tempDir();
    fs.writeFileSync(uptimePath(dir), '{not json');
    assert.deepEqual(new UptimeStore({ stateDir: dir }).names(), []);
  });

  it('computes nearest-rank percentiles', () => {
    assert.equal(percentile([], 50), undefined);
    assert.equal(percentile([5], 95), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  });
});

describe('certificates of https targets', () => {
  it('takes host and port from https urls only', () => {
    assert.deepEqual(certTargetOf('https://example.com/health'), { host: 'example.com', port: 443 });
    assert.deepEqual(certTargetOf('https://api.example.com:8443/'), { host: 'api.example.com', port: 8443 });
    assert.equal(certTargetOf('http://example.com/'), undefined);
    assert.equal(certTargetOf('not a url'), undefined);
    assert.equal(certTargetOf(undefined), undefined);
  });

  it('reads each https certificate with the cert-watch fetcher and shows days left', async () => {
    const asked: string[] = [];
    const fetchCert: CertFetcher = async (target) => {
      asked.push(target.host + ':' + target.port);
      if (target.host === 'broken.example') throw new Error('no TLS answer within 5 s');
      return { validTo: new Date(START + 10 * 86_400_000).toISOString(), nameMatches: true, trusted: true };
    };
    const services = [
      { name: 'site', url: 'https://example.com/' },
      { name: 'broken', url: 'https://broken.example/' },
      { name: 'redis', port: 6379 },
    ];
    const certs = await certificateStatuses(services, fetchCert, START);
    assert.deepEqual(asked.sort(), ['broken.example:443', 'example.com:443']);
    assert.equal(certs.get('site')?.daysLeft, 10);
    assert.match(certs.get('broken')?.error ?? '', new RegExp('no TLS answer'));
    assert.equal(certs.has('redis'), false);

    const store = new UptimeStore({ now: () => START });
    store.record([{ name: 'site', up: true, detail: 'HTTP 200', latencyMs: 42 }], START - 1000);
    const text = formatUptime(services, services.map((s) => store.summary(s.name, START)), certs);
    assert.match(text, new RegExp('site  UP'));
    assert.match(text, new RegExp('cert: 10d left'));
    assert.match(text, new RegExp('redis  no checks yet'));
  });

  it('says so when no services are monitored', () => {
    assert.match(formatUptime([], []), new RegExp('No services in monitor.services'));
  });
});
