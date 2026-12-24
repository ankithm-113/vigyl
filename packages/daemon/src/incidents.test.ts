import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IncidentError, IncidentStore, cleanIncidentText, isIncidentId, writeFileAtomic } from './incidents';

const NL = String.fromCharCode(10);
let stateDir: string;
let clock: number;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-incidents-'));
  clock = Date.parse('2026-12-24T10:00:00Z');
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function store(): IncidentStore {
  return new IncidentStore({ stateDir, now: () => new Date(clock) });
}

function mode(file: string): number {
  if (process.platform !== 'win32') return fs.statSync(file).mode & 0o777;
}

describe('the incident store', () => {
  it('opens an incident as investigating, in a 0600 file in a 0700 folder', () => {
    const s = store();
    const incident = s.open({ title: 'Checkout returns 502', owner: 'phone-1', severity: 'SEV2', service: 'checkout' });
    assert.ok(isIncidentId(incident.id));
    assert.match(incident.id, /^inc-20261224-[0-9a-f]{6}$/);
    assert.equal(incident.status, 'investigating');
    assert.equal(incident.severity, 'SEV2');
    assert.equal(incident.startedAt, '2026-12-24T10:00:00.000Z');
    const file = path.join(stateDir, 'incidents', incident.id + '.json');
    assert.ok(fs.existsSync(file));
    if (process.platform !== 'win32') {
      assert.equal(mode(file), 0o600);
      assert.equal(mode(path.join(stateDir, 'incidents')), 0o700);
    }
    assert.deepEqual(s.get(incident.id), incident);
    assert.equal(incident.events[0]?.kind, 'opened');
  });

  it('leaves no temp files behind and keeps the old file when the rename fails', (t) => {
    const s = store();
    const incident = s.open({ title: 'Disk full', owner: 'cli' });
    const file = path.join(stateDir, 'incidents', incident.id + '.json');
    const before = fs.readFileSync(file, 'utf8');
    // The real module object: the namespace import above only has getters onto it.
    t.mock.method(require('node:fs') as typeof fs, 'renameSync', () => {
      throw new Error('simulated crash');
    });
    assert.throws(() => s.addNote(incident.id, 'this write never lands', 'cli'), /simulated crash/);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const left = fs.readdirSync(path.join(stateDir, 'incidents')).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(left, []);
  });

  it('writeFileAtomic replaces the whole file and sets 0600 even over a wider file', () => {
    const file = path.join(stateDir, 'x', 'page.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'old', { mode: 0o644 });
    writeFileAtomic(file, 'new');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    if (process.platform !== 'win32') assert.equal(mode(file), 0o600);
  });

  it('records status and severity changes as events and sets resolvedAt', () => {
    const s = store();
    const { id } = s.open({ title: 'API slow', owner: 'chat-1' });
    clock += 60_000;
    s.setSeverity(id, 'SEV1', 'chat-1');
    clock += 60_000;
    s.setStatus(id, 'identified', 'chat-1', 'bad deploy');
    clock += 60_000;
    const resolved = s.setStatus(id, 'resolved', 'chat-1');
    assert.equal(resolved.resolvedAt, '2026-12-24T10:03:00.000Z');
    assert.deepEqual(
      resolved.events.map((event) => [event.id, event.kind]),
      [['ev-1', 'opened'], ['ev-2', 'severity'], ['ev-3', 'status'], ['ev-4', 'status']],
    );
    assert.match(resolved.events[2]?.text ?? '', /investigating -> identified: bad deploy/);
    const reopened = s.setStatus(id, 'investigating', 'chat-1');
    assert.equal(reopened.resolvedAt, undefined);
  });

  it('redacts secrets and strips control bytes from what it stores', () => {
    const secret = 'sk-' + 'proj-' + 'Q'.repeat(30);
    const escape = String.fromCharCode(27) + '[31m';
    const incident = store().open({ title: 'Key leaked ' + secret + ' ' + escape + 'red', owner: 'chat' });
    assert.ok(!incident.title.includes(secret));
    assert.ok(!incident.title.includes(String.fromCharCode(27)));
    assert.equal(cleanIncidentText('a' + NL + 'b', 10), 'a b');
    assert.equal(cleanIncidentText('a' + NL + 'b', 10, true), 'a' + NL + 'b');
  });

  it('refuses ids that are not incident ids, so a path cannot escape the folder', () => {
    const s = store();
    assert.throws(() => s.get('../../etc/passwd'), IncidentError);
    assert.throws(() => s.setStatus('inc-1', 'resolved', 'x'), IncidentError);
    assert.throws(() => s.open({ title: '', owner: 'x' }), /needs a title/);
    assert.throws(() => s.open({ title: 'x', owner: 'x', service: 'bad service!' }), /service name/);
  });

  it('lists newest first and skips unreadable files', () => {
    const s = store();
    const first = s.open({ title: 'one', owner: 'x' });
    clock += 1000;
    const second = s.open({ title: 'two', owner: 'x' });
    fs.writeFileSync(path.join(stateDir, 'incidents', 'inc-20261224-000000.json'), '{not json');
    assert.deepEqual(s.list().map((incident) => incident.id), [second.id, first.id]);
  });

  it('captures an alert on every open incident once, and not on resolved ones', () => {
    const s = store();
    const open = s.open({ title: 'open', owner: 'x' });
    const closed = s.open({ title: 'closed', owner: 'x' });
    s.setStatus(closed.id, 'resolved', 'x');
    const alert = { id: 'alert-1-ab', at: new Date(clock).toISOString(), source: 'health', level: 'error', title: 'Service down: api', text: '' };
    assert.deepEqual(s.recordAlert(alert), [open.id]);
    assert.deepEqual(s.recordAlert(alert), []);
    assert.equal(s.get(open.id)?.events.filter((event) => event.kind === 'alert').length, 1);
    assert.equal(s.get(closed.id)?.events.some((event) => event.kind === 'alert'), false);
  });
});
