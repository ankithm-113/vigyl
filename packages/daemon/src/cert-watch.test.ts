import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  CertWatchConfigSchema,
  CertWatcher,
  DAY_MS,
  crossedThreshold,
  fetchCertificate,
  formatCertTable,
  parseHostEntry,
  rdapExpiry,
  rdapFetcher,
  registeredDomain,
  type CertFetcher,
  type CertInfo,
  type ExpiryAlert,
} from './cert-watch';
import { LOCALHOST_IP, selfSigned, tlsServer, type SelfSigned } from './tls-fixture.test';


const servers: Array<{ close: (cb?: () => void) => unknown }> = [];
const closers: Array<() => Promise<void>> = [];
const roots: string[] = [];
after(async () => {
  for (const close of closers) await close();
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

async function tlsServerOn(pair: SelfSigned): Promise<number> {
  const server = await tlsServer(pair);
  closers.push(server.close);
  return server.port;
}

function tempState(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m15-cert-'));
  roots.push(root);
  return path.join(root, '.vigyl', 'cert-watch.json');
}

const LOCAL = LOCALHOST_IP;

describe('cert watch: reading a certificate', () => {
  it('reads expiry, issuer, name match and trust from a live TLS server', { timeout: 20_000 }, async () => {
    const notAfter = new Date(Date.now() + 5 * DAY_MS + 3_600_000);
    const port = await tlsServerOn(selfSigned({ cn: 'vigyl.test', ips: [LOCAL], notBefore: new Date(Date.now() - DAY_MS), notAfter }));
    const info = await fetchCertificate({ host: '127.0.0.1', port }, 5_000);
    assert.equal(Math.abs(Date.parse(info.validTo) - notAfter.getTime()) < 2_000, true);
    assert.equal(info.issuer, 'Vigyl Test CA');
    assert.equal(info.subject, 'vigyl.test');
    assert.equal(info.nameMatches, true);
    assert.equal(info.trusted, false, 'self-signed is not trusted');
    assert.ok(info.trustError);
  });

  it('notices a certificate that is not for the host', { timeout: 20_000 }, async () => {
    const port = await tlsServerOn(selfSigned({ cn: 'other.example', dns: ['other.example'], notBefore: new Date(Date.now() - DAY_MS), notAfter: new Date(Date.now() + 90 * DAY_MS) }));
    const info = await fetchCertificate({ host: '127.0.0.1', port }, 5_000);
    assert.equal(info.nameMatches, false);
  });

  it('fails cleanly when nothing answers', { timeout: 20_000 }, async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await assert.rejects(fetchCertificate({ host: '127.0.0.1', port }, 3_000));
  });

  it('alerts once per threshold, from a live server', { timeout: 20_000 }, async () => {
    const now = Date.now();
    const port = await tlsServerOn(selfSigned({ cn: 'x', ips: [LOCAL], notBefore: new Date(now - DAY_MS), notAfter: new Date(now + 5 * DAY_MS + 3_600_000) }));
    const sent: ExpiryAlert[][] = [];
    let clock = now;
    const watcher = new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['127.0.0.1:' + port], check_domains: false }),
      stateFile: tempState(),
      now: () => clock,
      notify: (alerts) => sent.push(alerts),
      timeoutMs: 5_000,
    });
    const first = await watcher.check();
    assert.equal(first.rows[0]!.certDaysLeft, 5);
    assert.equal(first.alerts.length, 1);
    assert.equal(first.alerts[0]!.threshold, 7);
    assert.match(first.alerts[0]!.title, /Certificate expires in 5 days: 127.0.0.1:/);
    assert.equal((await watcher.check()).alerts.length, 0, 'the same threshold is not sent twice');
    clock = now + 4 * DAY_MS + 7_200_000;
    const later = await watcher.check();
    assert.equal(later.alerts.length, 1);
    assert.equal(later.alerts[0]!.threshold, 1);
    assert.equal(sent.length, 2);
  });
});

function fakeCert(validTo: number, extra: Partial<CertInfo> = {}): CertInfo {
  return { validTo: new Date(validTo).toISOString(), issuer: 'Test CA', nameMatches: true, trusted: true, ...extra };
}

describe('cert watch: thresholds and state', () => {
  const NOW = Date.parse('2026-12-24T12:00:00Z');

  it('picks the smallest threshold reached', () => {
    assert.equal(crossedThreshold(40, [30, 14, 7, 1]), undefined);
    assert.equal(crossedThreshold(30, [30, 14, 7, 1]), 30);
    assert.equal(crossedThreshold(10, [30, 14, 7, 1]), 14);
    assert.equal(crossedThreshold(1, [30, 14, 7, 1]), 1);
    assert.equal(crossedThreshold(-3, [30, 14, 7, 1]), 1);
  });

  it('walks 30, 14, 7, 1 once each, survives a restart, and starts over for a renewed certificate', async () => {
    const stateFile = tempState();
    let expiry = NOW + 29 * DAY_MS + 1000;
    let clock = NOW;
    const fetchCert: CertFetcher = async () => fakeCert(expiry);
    const make = (): CertWatcher => new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['api.example.com'], check_domains: false }),
      stateFile, fetchCert, now: () => clock,
    });
    const seen: number[] = [];
    for (const day of [0, 1, 16, 17, 23, 28, 29]) {
      clock = NOW + day * DAY_MS;
      for (const alert of (await make().check()).alerts) seen.push(alert.threshold);
    }
    assert.deepEqual(seen, [30, 14, 7, 1]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    expiry = NOW + 29 * DAY_MS + 90 * DAY_MS;
    clock = NOW + 29 * DAY_MS + 61 * DAY_MS;
    const renewed = await make().check();
    assert.deepEqual(renewed.alerts.map((a) => a.threshold), [30]);
  });

  it('a host first seen at 5 days gets the 7-day alert only, not 30 and 14 afterwards', async () => {
    let clock = NOW;
    const watcher = new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['a.example.com'], check_domains: false }),
      fetchCert: async () => fakeCert(NOW + 5 * DAY_MS + 1000),
      now: () => clock,
    });
    assert.deepEqual((await watcher.check()).alerts.map((a) => a.threshold), [7]);
    clock = NOW + DAY_MS;
    assert.deepEqual((await watcher.check()).alerts, []);
  });

  it('alerts on domain expiry from a fake RDAP server, and skips RDAP errors', async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/domain/example.com') {
        res.setHeader('content-type', 'application/rdap+json');
        res.end(JSON.stringify({ events: [{ eventAction: 'registration', eventDate: '2000-01-01T00:00:00Z' }, { eventAction: 'expiration', eventDate: new Date(NOW + 10 * DAY_MS + 1000).toISOString() }] }));
      } else if (req.url === '/domain/broken.org') {
        res.end('not json');
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/domain/';
    const watcher = new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['www.example.com', 'api.example.com:8443', 'shop.broken.org', 'x.missing.net'] }),
      fetchCert: async () => fakeCert(NOW + 200 * DAY_MS),
      fetchDomain: rdapFetcher(base),
      now: () => NOW,
    });
    const { rows, alerts } = await watcher.check();
    assert.equal(hits.filter((h) => h === '/domain/example.com').length, 1, 'one lookup per domain');
    assert.equal(rows[0]!.domainDaysLeft, 10);
    assert.equal(rows[1]!.domainDaysLeft, 10);
    assert.equal(rows[2]!.domainExpires, undefined);
    assert.equal(rows[3]!.domainExpires, undefined);
    // Two hosts share example.com, but the alert key is per host, so each host reports once.
    assert.deepEqual(alerts.map((a) => [a.kind, a.threshold, a.host]), [['domain', 14, 'www.example.com'], ['domain', 14, 'api.example.com']]);
    assert.match(alerts[0]!.text, /Domain example.com expires in 10 days/);
    const table = formatCertTable(rows);
    assert.match(table, /HOST +CERT EXPIRES/);
    assert.match(table, /api.example.com:8443/);
  });

  it('alerts once when the certificate does not match the host name', async () => {
    const watcher = new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['a.example.com'], check_domains: false }),
      fetchCert: async () => fakeCert(NOW + 200 * DAY_MS, { nameMatches: false, subject: 'b.example.com' }),
      now: () => NOW,
    });
    const first = await watcher.check();
    assert.deepEqual(first.alerts.map((a) => a.kind), ['name']);
    assert.match(first.alerts[0]!.text, /not valid for that name [(]it is for b.example.com[)]/);
    assert.deepEqual((await watcher.check()).alerts, []);
  });

  it('a failed TLS check is a row with the error, and no alert', async () => {
    const watcher = new CertWatcher({
      config: CertWatchConfigSchema.parse({ hosts: ['down.example.com'], check_domains: false }),
      fetchCert: async () => {
        throw new Error('connect ECONNREFUSED');
      },
      now: () => NOW,
    });
    const { rows, alerts } = await watcher.check();
    assert.equal(rows[0]!.error, 'connect ECONNREFUSED');
    assert.deepEqual(alerts, []);
    assert.match(formatCertTable(rows), /error: connect ECONNREFUSED/);
  });
});

describe('cert watch: parsing', () => {
  it('accepts host and host:port, nothing else', () => {
    assert.deepEqual(parseHostEntry('Example.com'), { host: 'example.com', port: 443 });
    assert.deepEqual(parseHostEntry('api.example.com:8443'), { host: 'api.example.com', port: 8443 });
    for (const bad of ['', 'a b', 'x:0', 'x:70000', 'x:', '-x.com', 'x.com;rm', '[::1]:443', 'http://x.com']) {
      assert.equal(parseHostEntry(bad), undefined, bad);
    }
    assert.equal(CertWatchConfigSchema.safeParse({ hosts: ['ok.com', 'bad host'] }).success, false);
    const defaults = CertWatchConfigSchema.parse({});
    assert.deepEqual(defaults.thresholds_days, [30, 14, 7, 1]);
    assert.equal(defaults.propose_renew, false);
  });

  it('finds the registered domain', () => {
    assert.equal(registeredDomain('www.example.com'), 'example.com');
    assert.equal(registeredDomain('a.b.example.co.uk'), 'example.co.uk');
    assert.equal(registeredDomain('127.0.0.1'), undefined);
    assert.equal(registeredDomain('localhost'), undefined);
  });

  it('reads the expiration event from RDAP', () => {
    assert.equal(rdapExpiry({ events: [{ eventAction: 'expiration', eventDate: '2027-03-01T00:00:00Z' }] }), '2027-03-01T00:00:00.000Z');
    assert.equal(rdapExpiry({ events: [{ eventAction: 'registration', eventDate: '2027-03-01T00:00:00Z' }] }), undefined);
    assert.equal(rdapExpiry(null), undefined);
    assert.equal(rdapExpiry({ events: 'x' }), undefined);
  });
});
