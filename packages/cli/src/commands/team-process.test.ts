import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IncidentStore, type VigylConfig } from '@vigylx/daemon';
import { scorecardReport, sloReport } from './team-process';

let dir: string;
let out: string[];

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-team-')));
  fs.mkdirSync(path.join(dir, '.vigyl'), { recursive: true });
  out = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const options = () => ({ loadConfig: () => ({ workspace_root: dir }) as VigylConfig, write: (text: string) => void out.push(text) });

describe('vigyl slo', () => {
  it('says there are no SLOs without a file', async () => {
    assert.equal(await sloReport({}, options()), 0);
    assert.match(out.join(''), /No SLOs/);
  });

  it('shows an uptime SLO from the samples and a Prometheus one as needing the daemon', async () => {
    const now = Date.parse('2026-12-25T00:00:00.000Z');
    fs.writeFileSync(
      path.join(dir, '.vigyl', 'slos.json'),
      JSON.stringify({
        slos: [
          { service: 'api', objective: 99, window: '1d', sli: { source: 'uptime' } },
          { service: 'web', objective: 99.9, sli: { source: 'prometheus', good_query: 'g[$window]', total_query: 't[$window]' } },
        ],
      }),
    );
    fs.mkdirSync(path.join(dir, '.vigyl', 'slo'));
    const lines: string[] = [];
    for (let m = 1439; m >= 0; m--) lines.push(JSON.stringify({ t: now - m * 60_000, up: m >= 6 }));
    fs.writeFileSync(path.join(dir, '.vigyl', 'slo', 'api.jsonl'), lines.join(String.fromCharCode(10)));
    assert.equal(await sloReport({}, { ...options(), now: () => new Date(now) }), 0);
    const text = out.join('');
    assert.match(text, /api: objective 99% over 1d/);
    assert.match(text, /burn rate: 1h 10x/);
    assert.match(text, /web: .*not evaluated here/s);
  });

  it('refuses a broken slos.json', async () => {
    fs.writeFileSync(path.join(dir, '.vigyl', 'slos.json'), '{"slos": [{"service": "api"}]}');
    assert.equal(await sloReport({}, options()), 1);
  });
});

describe('vigyl scorecard', () => {
  it('prints one incident and the trends, with no names', () => {
    const store = new IncidentStore({ stateDir: path.join(dir, '.vigyl') });
    const incident = store.open({ title: 'API down', owner: 'Asha Rao' });
    store.setStatus(incident.id, 'resolved', 'Bo Chen');
    assert.equal(scorecardReport(incident.id, {}, options()), 0);
    assert.equal(scorecardReport(undefined, {}, options()), 0);
    const text = out.join('');
    assert.match(text, /Scorecard inc-/);
    assert.match(text, /Team trends, last 90 days/);
    assert.ok(!text.includes('Asha') && !text.includes('Bo Chen'));
    assert.equal(scorecardReport('nope', {}, options()), 1);
  });
});
