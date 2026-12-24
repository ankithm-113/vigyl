/**
 * Team analytics on fixture audit logs and incidents: the median/p90 maths,
 * pairing approvals with their decisions, "not enough data" under five
 * points, and no invented numbers by default.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  analyticsJson,
  channelOf,
  computeAnalytics,
  formatAnalytics,
  formatDuration,
  median,
  percentile,
  renderAnalyticsSection,
} from './analytics';
import { approvalRef, type AuditEntry } from './audit-log';
import type { Incident } from './incidents';
import { renderTeamUsageBody } from './team-usage';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const MIN = 60_000;
const label = (owner: string): string => 'L:' + owner.slice(0, 12);

let seq = 0;
function entry(type: AuditEntry['type'], atMs: number, actor: string, target: string, outcome: AuditEntry['outcome'], detail: Record<string, unknown> = {}): AuditEntry {
  seq += 1;
  return { seq, at: new Date(atMs).toISOString(), type, actor, target, outcome, detail, prev: '', hash: '' };
}

function incident(id: string, startedMs: number, resolvedMs: number | undefined, service?: string, events: Incident['events'] = []): Incident {
  return {
    version: 1,
    id,
    title: 'Something broke',
    severity: 'SEV3',
    status: resolvedMs === undefined ? 'investigating' : 'resolved',
    ...(service === undefined ? {} : { service }),
    startedAt: new Date(startedMs).toISOString(),
    ...(resolvedMs === undefined ? {} : { resolvedAt: new Date(resolvedMs).toISOString() }),
    owner: 'system',
    events,
  };
}

describe('median and p90', () => {
  it('uses the middle value, the mean of the two middle values, and nearest rank', () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), undefined);
    assert.equal(percentile([1, 2, 3, 4, 100], 0.9), 100);
    assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9), 90);
    assert.equal(percentile([7], 0.9), 7);
    assert.equal(percentile([], 0.9), undefined);
  });

  it('formats durations', () => {
    assert.equal(formatDuration(95_000), '95 s');
    assert.equal(formatDuration(12.5 * MIN), '12.5 min');
    assert.equal(formatDuration(3 * 60 * MIN), '3.0 h');
    assert.equal(formatDuration(3 * 24 * 60 * MIN), '3.0 d');
  });
});

describe('MTTR', () => {
  it('is incident opened to resolved, for incidents resolved in the window', () => {
    const incidents = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((minutes, i) =>
      incident('inc-20261220-00000' + i, NOW - 200 * MIN, NOW - 200 * MIN + minutes * MIN),
    );
    // Resolved before the window and still open: neither counts.
    incidents.push(incident('inc-20261001-aaaaaa', NOW - 90 * 24 * 60 * MIN, NOW - 89 * 24 * 60 * MIN));
    incidents.push(incident('inc-20261220-bbbbbb', NOW - 5 * MIN, undefined));
    const result = computeAnalytics({ audit: [], incidents, now: NOW, days: 30, label });
    assert.equal(result.mttr.points, 10);
    assert.equal(result.mttr.enough, true);
    assert.equal(result.mttr.medianMs, 55 * MIN);
    assert.equal(result.mttr.p90Ms, 90 * MIN);
  });

  it('says "not enough data" with fewer than five, and shows no number', () => {
    const incidents = [10, 20, 30, 40].map((minutes, i) => incident('inc-20261220-11111' + i, NOW - 100 * MIN, NOW - 100 * MIN + minutes * MIN));
    const result = computeAnalytics({ audit: [], incidents, now: NOW, label });
    assert.equal(result.mttr.points, 4);
    assert.equal(result.mttr.enough, false);
    assert.equal(result.mttr.medianMs, undefined);
    assert.equal(result.mttr.p90Ms, undefined);
    const text = formatAnalytics(result);
    assert.ok(text.includes('MTTR (incident opened to resolved): not enough data (4 data points; 5 needed)'));
    assert.equal(text.includes('median'), false);
  });
});

describe('self-heal success', () => {
  it('counts runs with more than one attempt: completed healed, failed gave up', () => {
    const audit = [
      ...[1, 2, 3, 4].map((i) => entry('command_run', NOW - i * MIN, '42', 'npm test', 'success', { status: 'completed', attempts: 2 })),
      ...[5, 6].map((i) => entry('command_run', NOW - i * MIN, '42', 'npm test', 'failure', { status: 'failed', attempts: 3 })),
      // One attempt: no heal was tried, so it is not a data point.
      entry('command_run', NOW - 7 * MIN, '42', 'ls', 'success', { status: 'completed', attempts: 1 }),
    ];
    const result = computeAnalytics({ audit, incidents: [], now: NOW, label });
    assert.equal(result.selfHeal.points, 6);
    assert.equal(result.selfHeal.healed, 4);
    assert.equal(result.selfHeal.gaveUp, 2);
    assert.equal(result.selfHeal.rate, 4 / 6);
    assert.ok(formatAnalytics(result).includes('67% healed (4 healed, 2 gave up; 6 data points)'));
  });
});

describe('approval latency', () => {
  it('pairs each request with its decision and splits by channel', () => {
    const audit: AuditEntry[] = [];
    // Telegram: four paired by ref, one deny whose target is the approval id.
    [10, 20, 30, 40].forEach((seconds, i) => {
      const ref = approvalRef('tg-' + i);
      const at = NOW - 60 * MIN + i * MIN;
      audit.push(entry('approval_requested', at, '123', 'deploy', 'pending', { approvalRef: ref }));
      audit.push(entry('approval_granted', at + seconds * 1000, '123', 'deploy', 'success', { approvalRef: ref }));
    });
    const denyAt = NOW - 30 * MIN;
    audit.push(entry('approval_requested', denyAt, '123', 'drop table', 'pending', { approvalRef: approvalRef('tg-deny') }));
    audit.push(entry('approval_denied', denyAt + 50_000, '123', 'tg-deny', 'denied'));
    // Slack: one by ref, one older entry without refs (paired by actor and target).
    const slackAt = NOW - 20 * MIN;
    audit.push(entry('approval_requested', slackAt, 'slack:T1:U1', 'restart api', 'pending', { approvalRef: approvalRef('sl-1') }));
    audit.push(entry('approval_granted', slackAt + 60_000, 'slack:T1:U1', 'restart api', 'success', { approvalRef: approvalRef('sl-1') }));
    audit.push(entry('approval_requested', slackAt + MIN, 'slack:T1:U1', 'restart db', 'pending', {}));
    audit.push(entry('approval_granted', slackAt + MIN + 70_000, 'slack:T1:U1', 'restart db', 'success', {}));
    // An expired claim is not a decision.
    audit.push(entry('approval_granted', NOW - MIN, '123', 'zzz', 'denied', { failure: 'expired' }));

    const result = computeAnalytics({ audit, incidents: [], now: NOW, label });
    assert.equal(result.approvalLatency.points, 7);
    assert.equal(result.approvalLatency.medianMs, 40_000);
    assert.equal(result.approvalLatency.p90Ms, 70_000);
    const telegram = result.approvalLatency.byChannel.find((row) => row.channel === 'telegram');
    assert.ok(telegram);
    assert.equal(telegram.points, 5);
    assert.equal(telegram.medianMs, 30_000);
    assert.equal(telegram.p90Ms, 50_000);
    const slack = result.approvalLatency.byChannel.find((row) => row.channel === 'slack');
    assert.ok(slack);
    assert.equal(slack.points, 2);
    assert.equal(slack.enough, false);
    assert.equal(slack.medianMs, undefined);
    assert.ok(formatAnalytics(result).includes('  slack: not enough data (2 data points; 5 needed)'));

    const people = new Map(result.perPerson.map((row) => [row.owner, row]));
    assert.equal(people.get('123')?.approvalsRequested, 5);
    assert.equal(people.get('123')?.approvalsGranted, 4);
    assert.equal(people.get('123')?.approvalsDenied, 1);
    assert.equal(people.get('123')?.approvalsDecided, 5, 'the expired claim is not counted');
  });

  it('names channels only from what the owner prefix shows', () => {
    assert.equal(channelOf('-100123'), 'telegram');
    assert.equal(channelOf('slack:T1:U1'), 'slack');
    assert.equal(channelOf('saml:a@b.test'), 'dashboard (SSO)');
    assert.equal(channelOf('dashboard:local'), 'dashboard');
    assert.equal(channelOf('webhook:abc'), 'webhook');
    assert.equal(channelOf('0123456789abcdef0123'), 'app');
    assert.equal(channelOf('someone'), 'other');
  });
});

describe('top failing services', () => {
  it('counts incidents per service and alerts once each', () => {
    const alert = (id: string, text: string, alertId: string): Incident['events'][number] => ({ id, at: new Date(NOW - 10 * MIN).toISOString(), kind: 'alert', by: 'system', text, alertId });
    const incidents = [
      incident('inc-20261220-a00001', NOW - 50 * MIN, undefined, 'api', [alert('ev-2', 'error: Service down: api - timeout', 'al-1')]),
      incident('inc-20261220-a00002', NOW - 40 * MIN, undefined, 'api', [alert('ev-2', 'error: Service down: api - timeout', 'al-1')]),
      incident('inc-20261220-a00003', NOW - 30 * MIN, undefined, 'api'),
      incident('inc-20261220-a00004', NOW - 20 * MIN, undefined, 'db', [alert('ev-2', 'warning: Disk almost full', 'al-2')]),
    ];
    const result = computeAnalytics({ audit: [], incidents, now: NOW, label });
    // 4 incidents with a service + 2 distinct alerts (al-1 seen twice, counted once).
    assert.equal(result.topFailingServices.points, 6);
    assert.deepEqual(result.topFailingServices.services, [
      { service: 'api', incidents: 3, alerts: 1 },
      { service: 'db', incidents: 1, alerts: 1 },
    ]);
  });

  it('lists none with too few data points', () => {
    const result = computeAnalytics({ audit: [], incidents: [incident('inc-20261220-c00001', NOW - MIN, undefined, 'api')], now: NOW, label });
    assert.equal(result.topFailingServices.enough, false);
    assert.deepEqual(result.topFailingServices.services, []);
  });
});

describe('no invented numbers', () => {
  const heals = [1, 2, 3].map((i) => entry('command_run', NOW - i * MIN, '42', 'npm test', 'success', { status: 'completed', attempts: 2 }));

  it('has no time saved by default, on any output', () => {
    const result = computeAnalytics({ audit: heals, incidents: [], now: NOW, label });
    assert.equal(result.timeSaved, undefined);
    assert.equal(/saved/i.test(formatAnalytics(result)), false);
    assert.equal(/saved/i.test(JSON.stringify(analyticsJson(result))), false);
    assert.equal(/saved/i.test(renderAnalyticsSection(result)), false);
  });

  it('labels time saved as the operator assumption when minutes_per_heal is set', () => {
    const result = computeAnalytics({ audit: heals, incidents: [], now: NOW, minutesPerHeal: 15, label });
    assert.deepEqual(result.timeSaved, { assumption: true, minutesPerHeal: 15, heals: 3, minutes: 45 });
    const text = formatAnalytics(result);
    assert.ok(text.includes('Estimated time saved (an assumption, not a measurement): 3 successful heals x 15 min each'));
  });

  it('shows "not enough data" everywhere on an empty log, and an empty window has no people', () => {
    const result = computeAnalytics({ audit: [], incidents: [], now: NOW, label });
    const text = formatAnalytics(result);
    assert.equal(text.split('not enough data (0 data points; 5 needed)').length - 1, 4);
    assert.ok(text.includes('Per person: no commands or approvals in the window.'));
  });

  it('keeps owner keys out of JSON, labels only', () => {
    const result = computeAnalytics({ audit: heals, incidents: [], now: NOW, label });
    const json = analyticsJson(result) as { perPerson: Array<Record<string, unknown>> };
    assert.equal(json.perPerson[0]?.['owner'], undefined);
    assert.equal(json.perPerson[0]?.['label'], 'L:42');
  });

  it('honours the window', () => {
    const old = entry('command_run', NOW - 40 * 24 * 60 * MIN, '42', 'npm test', 'success', { status: 'completed', attempts: 2 });
    assert.equal(computeAnalytics({ audit: [old], incidents: [], now: NOW, days: 30, label }).selfHeal.points, 0);
    assert.equal(computeAnalytics({ audit: [old], incidents: [], now: NOW, days: 60, label }).selfHeal.points, 1);
  });
});

describe('the Team usage page', () => {
  it('fills the approval columns and adds the analytics section when analytics is wired', () => {
    const ref = approvalRef('x-1');
    const audit = [
      entry('approval_requested', NOW - 10 * MIN, 'dashboard:local', 'deploy', 'pending', { approvalRef: ref }),
      entry('approval_granted', NOW - 9 * MIN, 'dashboard:local', 'deploy', 'success', { approvalRef: ref }),
    ];
    const analytics = computeAnalytics({ audit, incidents: [], now: NOW, label });
    const rows = [{ owner: 'dashboard:local', entry: { at: NOW - 10 * MIN, userMessage: 'deploy', status: 'completed', command: 'deploy' } }];
    const html = renderTeamUsageBody(rows as never, [], { plan: () => 'enterprise', adminEmails: [], now: () => NOW, analytics: () => analytics });
    assert.ok(html.includes('<h2>Analytics</h2>'));
    assert.equal(html.includes('not recorded'), false);
    assert.ok(html.includes('<td>1</td><td>1</td><td>0</td>'));
    const without = renderTeamUsageBody(rows as never, [], { plan: () => 'enterprise', adminEmails: [], now: () => NOW });
    assert.ok(without.includes('not recorded'));
    assert.equal(without.includes('Analytics'), false);
  });
});
