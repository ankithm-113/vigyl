import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AuditEntry } from './audit-log';
import { badgeSlug, buildBadges, lastDeployFromAudit, renderBadge, writeBadges } from './status-badges';
import { buildStatusPageData, privateStringsFromConfig } from './status-page';
import type { Incident } from './incidents';
import type { StatusPageConfig } from './config';

const PRIVATE_HOST = 'db-internal.corp.example';

function config(): StatusPageConfig {
  return {
    title: 'Acme status',
    history_days: 30,
    services: [
      { name: 'API', incident_services: ['api'] },
      // A public name typed with an internal host name in it must not leak.
      { name: 'Database (' + PRIVATE_HOST + ')', incident_services: ['db'] },
    ],
  } as unknown as StatusPageConfig;
}

function incident(): Incident {
  return {
    id: 'inc-1',
    title: 'Internal: ' + PRIVATE_HOST + ' is down',
    severity: 'SEV2',
    status: 'resolved',
    service: 'db',
    startedAt: '2026-12-20T00:00:00.000Z',
    resolvedAt: '2026-12-20T06:00:00.000Z',
  } as unknown as Incident;
}

describe('status badges', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-badges-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('never contain a private host name, in any file or file name', () => {
    const secrets = privateStringsFromConfig({ workspace_root: dir, monitor: { services: [{ name: 'db', url: 'postgres://' + PRIVATE_HOST + ':5432' }] } });
    const data = buildStatusPageData([incident()], config(), { now: new Date('2026-12-25T00:00:00.000Z'), privateStrings: secrets });
    const files = buildBadges(data, { lastDeployAt: '2026-12-24T10:00:00.000Z', privateStrings: secrets });
    for (const file of files) {
      assert.equal(file.name.includes('internal'), false, file.name);
      assert.equal(file.body.toLowerCase().includes(PRIVATE_HOST), false, file.name);
      assert.equal(file.body.includes(dir), false, file.name);
    }
    const names = files.map((file) => file.name);
    for (const expected of ['uptime.svg', 'status.svg', 'last-deploy.svg', 'uptime-api.svg', 'README-snippet.md']) assert.ok(names.includes(expected), expected);
    const out = writeBadges(dir, files);
    assert.equal(out, path.join(dir, 'status-page', 'badges'));
    assert.ok(fs.existsSync(path.join(out, 'uptime.svg')));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(out, 'uptime.svg')).mode & 0o777, 0o600);
  });

  it('show uptime, status and the last deploy date only', () => {
    const data = buildStatusPageData([incident()], config(), { now: new Date('2026-12-25T00:00:00.000Z') });
    const files = buildBadges(data, { lastDeployAt: '2026-12-24T10:00:00.000Z' });
    const body = (name: string): string => files.find((file) => file.name === name)?.body ?? '';
    assert.match(body('uptime.svg'), /[0-9]+[.][0-9]{2}%/);
    assert.match(body('status.svg'), /operational/);
    assert.match(body('last-deploy.svg'), /2026-12-24/);
    assert.equal(body('last-deploy.svg').includes('10:00'), false);
    assert.match(buildBadges(data).find((file) => file.name === 'last-deploy.svg')?.body ?? '', /unknown/);
    assert.match(body('README-snippet.md'), /<STATUS_PAGE_URL>[/]badges[/]uptime[.]svg/);
  });

  it('escape their text and refuse a strange colour', () => {
    const svg = renderBadge('a<b', 'c&"d', 'red;stroke:url(x)');
    assert.ok(svg.includes('a&lt;b'));
    assert.ok(svg.includes('c&amp;&quot;d'));
    assert.equal(svg.includes('url(x)'), false);
    assert.equal(badgeSlug('My API (EU)!'), 'my-api-eu');
    assert.equal(badgeSlug('***'), 'service');
  });

  it('take the last deploy from successful deploy commands in the audit log, time only', () => {
    const entry = (target: string, at: string, outcome: AuditEntry['outcome'] = 'success'): AuditEntry =>
      ({ seq: 0, at, type: 'command_run', actor: 'x', target, outcome, detail: {}, prev: '', hash: '' });
    assert.equal(
      lastDeployFromAudit([
        entry('vercel deploy --prod', '2026-12-20T00:00:00.000Z'),
        entry('ls -la', '2026-12-23T00:00:00.000Z'),
        entry('fly deploy', '2026-12-22T00:00:00.000Z'),
        entry('fly deploy', '2026-12-24T00:00:00.000Z', 'failure'),
      ]),
      '2026-12-22T00:00:00.000Z',
    );
    assert.equal(lastDeployFromAudit([]), undefined);
  });
});
