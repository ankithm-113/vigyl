import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { IncidentStore } from './incidents';
import { buildTimeline, formatTimeline, loadCapturedSlackMessages } from './incident-timeline';

let stateDir: string;
let clock: number;
const T0 = Date.parse('2026-12-24T10:00:00Z');
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-timeline-'));
  clock = T0;
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function auditAt(minutes: number): AuditLog {
  return new AuditLog({ stateDir, now: () => new Date(T0 + minutes * 60_000) });
}

describe('the incident timeline', () => {
  it('merges incident events, audit entries, alerts and Slack messages by time, each with a source and id', () => {
    const store = new IncidentStore({ stateDir, now: () => new Date(clock) });
    const incident = store.open({ title: 'Checkout 502s', owner: 'phone', service: 'checkout' });
    clock = T0 + 10 * 60_000;
    store.setSeverity(incident.id, 'SEV1', 'phone');
    clock = T0 + 30 * 60_000;
    const resolved = store.setStatus(incident.id, 'resolved', 'phone', 'rolled back');

    auditAt(-5).append({ type: 'command_run', actor: 'phone', target: 'npm run deploy:prod', outcome: 'success' });
    auditAt(-120).append({ type: 'command_run', actor: 'phone', target: 'too early', outcome: 'success' });
    auditAt(5).append({ type: 'approval_granted', actor: 'phone', target: 'git push', outcome: 'success' });
    auditAt(12).append({ type: 'config_changed', actor: 'system', outcome: 'success', detail: { keys: ['monitor.services'] } });
    auditAt(15).append({ type: 'device_added', actor: 'owner', target: 'not on a timeline', outcome: 'success' });
    auditAt(16).append({ type: 'command_run', actor: 'phone', target: '/incident status x resolved', outcome: 'success' });
    const entries = auditAt(0).entries();

    const timeline = buildTimeline(resolved, {
      audit: entries,
      alerts: [
        { id: 'alert-a', at: at(2), source: 'health', level: 'error', title: 'Service down: checkout', text: '' },
        { id: 'alert-late', at: at(90), source: 'log', level: 'error', title: 'after the window', text: '' },
      ],
      slack: [
        { at: T0 + 20 * 60_000, owner: 'slack:T1:U1', text: 'is checkout back?' },
        { at: T0 + 300 * 60_000, owner: 'slack:T1:U1', text: 'much later' },
      ],
      leadMinutes: 30,
    });

    assert.deepEqual(
      timeline.map((entry) => [entry.at, entry.source, entry.kind]),
      [
        [at(-5), 'audit', 'deploy'],
        [at(0), 'incident', 'opened'],
        [at(2), 'alert', 'alert'],
        [at(5), 'audit', 'approval'],
        [at(10), 'incident', 'severity'],
        [at(12), 'audit', 'config'],
        [at(20), 'slack', 'message'],
        [at(30), 'incident', 'status'],
      ],
    );
    for (const entry of timeline) assert.match(entry.id, /^(incident|audit|alert|slack):/);
    assert.equal(new Set(timeline.map((entry) => entry.id)).size, timeline.length);
    assert.match(formatTimeline(timeline), /Config changed: monitor.services/);
  });

  it('lists an alert once when it was both captured and is still in the live ring', () => {
    const store = new IncidentStore({ stateDir, now: () => new Date(clock) });
    const incident = store.open({ title: 'x', owner: 'x' });
    const alert = { id: 'alert-same', at: at(1), source: 'log', level: 'warning', title: 'Log warnings: app', text: '' };
    store.recordAlert(alert);
    const timeline = buildTimeline(store.get(incident.id)!, { alerts: [alert], now: new Date(T0 + 5 * 60_000) });
    assert.equal(timeline.filter((entry) => entry.source === 'alert').length, 1);
  });

  it('reads only Slack users from history.json, and nothing when the file is missing', () => {
    const file = path.join(stateDir, 'history.json');
    assert.deepEqual(loadCapturedSlackMessages(file), []);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        chats: {
          'slack:T1:U1': [{ at: T0, userMessage: 'restart api', status: 'completed' }],
          '12345': [{ at: T0, userMessage: 'telegram, not slack', status: 'completed' }],
        },
      }),
    );
    assert.deepEqual(loadCapturedSlackMessages(file), [{ at: T0, owner: 'slack:T1:U1', text: 'restart api' }]);
  });
});
