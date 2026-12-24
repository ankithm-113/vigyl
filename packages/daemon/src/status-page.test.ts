import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { StatusPageConfigSchema } from './config';
import { IncidentStore } from './incidents';
import {
  buildStatusPageData,
  exportStatusPageForHosting,
  privateStringsFromConfig,
  renderStatusPage,
  scrubPrivate,
  writeStatusPage,
} from './status-page';

const INTERNAL_HOST = 'pg-primary-07.corp.internal';
const NOW = new Date('2026-12-24T12:00:00Z');
let stateDir: string;
let clock: number;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-status-page-'));
  clock = Date.parse('2026-12-20T10:00:00Z');
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const config = StatusPageConfigSchema.parse({
  title: 'Acme status',
  history_days: 90,
  services: [
    { name: 'Checkout', incident_services: ['checkout', 'payments-api'] },
    { name: 'Website', incident_services: [] },
  ],
});

function seed(): IncidentStore {
  const store = new IncidentStore({ stateDir, now: () => new Date(clock) });
  const outage = store.open({
    title: 'Primary ' + INTERNAL_HOST + ' out of connections',
    owner: 'chat-1',
    severity: 'SEV1',
    service: 'payments-api',
    publicTitle: 'Checkout errors (' + INTERNAL_HOST + ')',
  });
  clock += 2 * 3_600_000;
  store.setStatus(outage.id, 'resolved', 'chat-1');
  clock = Date.parse('2026-12-24T11:00:00Z');
  store.open({ title: 'Website slow on ' + INTERNAL_HOST, owner: 'chat-1', severity: 'SEV3', service: 'Website' });
  store.open({ title: 'Internal batch job ' + INTERNAL_HOST, owner: 'chat-1', severity: 'SEV1', service: 'batch' });
  return store;
}

describe('the status page', () => {
  it('never shows a configured internal hostname, an internal title or an unlisted service', () => {
    const store = seed();
    const secrets = privateStringsFromConfig({
      workspace_root: stateDir,
      monitor: { services: [{ name: 'db', host: INTERNAL_HOST, url: 'http://' + INTERNAL_HOST + ':5432/health' }] },
    });
    const data = buildStatusPageData(store.list(), config, { now: NOW, privateStrings: secrets });
    const files = renderStatusPage(data);
    for (const text of [files.html, files.json]) {
      assert.ok(!text.toLowerCase().includes(INTERNAL_HOST), 'internal host leaked');
      assert.ok(!text.includes('out of connections'), 'internal title leaked');
      assert.ok(!text.includes('batch'), 'an unlisted service leaked');
      assert.ok(!text.includes('chat-1'), 'the owner leaked');
      assert.ok(!text.includes(stateDir), 'the workspace path leaked');
    }
    assert.equal(data.incidents.length, 2);
    assert.match(data.incidents.find((incident) => incident.services.includes('Checkout'))?.title ?? '', /Checkout errors/);
    assert.equal(data.incidents.find((incident) => incident.services.includes('Website'))?.title, 'Degraded performance');
    assert.ok(!files.html.includes('<script'));
  });

  it('reports current state, the last 90 days and uptime from incidents', () => {
    const store = seed();
    const data = buildStatusPageData(store.list(), config, { now: NOW });
    const checkout = data.services.find((service) => service.name === 'Checkout');
    const website = data.services.find((service) => service.name === 'Website');
    assert.equal(checkout?.state, 'operational');
    assert.equal(website?.state, 'degraded');
    assert.equal(data.overall, 'degraded');
    assert.equal(checkout?.days.length, 90);
    assert.equal(data.uptimeSource, 'incidents');
    // Two hours of SEV1 in 90 days.
    assert.equal(checkout?.uptime, Math.floor(100 * (1 - 2 / (90 * 24)) * 100) / 100);
    assert.equal(website?.uptime, 100, 'SEV3 is degraded, not down');
    assert.ok(checkout?.days.some((day) => day.state === 'major_outage'));
  });

  it('uses health history for uptime when it is given', () => {
    const at = NOW.getTime() - 3_600_000;
    const data = buildStatusPageData([], config, {
      now: NOW,
      health: [
        { at, service: 'checkout', up: true },
        { at, service: 'payments-api', up: false },
        { at, service: 'checkout', up: true },
        { at, service: 'checkout', up: true },
      ],
    });
    assert.equal(data.uptimeSource, 'health');
    assert.equal(data.services[0]?.uptime, 75);
  });

  it('writes index.html and status.json owner-only into .vigyl/status-page', () => {
    const store = seed();
    const dir = writeStatusPage(stateDir, renderStatusPage(buildStatusPageData(store.list(), config, { now: NOW })));
    assert.equal(dir, path.join(stateDir, 'status-page'));
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(json.title, 'Acme status');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'index.html')).mode & 0o777, 0o600);
  });

  it('scrubs case-insensitively and leaves short values alone', () => {
    assert.equal(scrubPrivate('see PG-PRIMARY-07.corp.internal now', { values: [INTERNAL_HOST] }), 'see [hidden] now');
    assert.deepEqual(privateStringsFromConfig({ mcp_servers: [{ command: 'npx', args: ['-y'] }] }, ['abc']).values.includes('npx'), false);
  });

  it('builds a hosting bundle for later without sending anything', () => {
    const files = renderStatusPage(buildStatusPageData([], config, { now: NOW }));
    const bundle = exportStatusPageForHosting('acme', files);
    assert.deepEqual(bundle.files.map((file) => file.path), ['index.html', 'status.json']);
    assert.throws(() => exportStatusPageForHosting('../etc', files));
  });
});
