import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Incident, IncidentEvent } from './incidents';
import { countFollowUps, formatScorecard, formatTrends, median, scorecard, teamTrends } from './scorecards';

const MIN = 60_000;
const OPENED = Date.parse('2026-12-20T10:00:00.000Z');

function at(offsetMin: number): string {
  return new Date(OPENED + offsetMin * MIN).toISOString();
}

function event(n: number, offsetMin: number, kind: IncidentEvent['kind'], by: string, extra: Partial<IncidentEvent> = {}): IncidentEvent {
  return { id: 'ev-' + n, at: at(offsetMin), kind, by, text: kind, ...extra };
}

function incident(id: string, severity: Incident['severity'], events: IncidentEvent[], resolvedMin?: number, startedAt = at(0)): Incident {
  return {
    version: 1,
    id,
    title: 'Something broke',
    severity,
    status: resolvedMin === undefined ? 'monitoring' : 'resolved',
    startedAt,
    ...(resolvedMin === undefined ? {} : { resolvedAt: at(resolvedMin) }),
    owner: 'Asha Rao',
    events,
  };
}

const PEOPLE = ['Asha Rao', 'Bo Chen', 'dev-1234', '987654321'];

const FULL = incident('inc-20261220-aaaaaa', 'SEV1', [
  event(1, 0, 'opened', 'Asha Rao', { status: 'investigating' }),
  event(2, 1, 'alert', 'system'),
  event(3, 4, 'note', 'Bo Chen'),
  event(4, 20, 'status', 'dev-1234', { status: 'identified' }),
  event(5, 30, 'status', '987654321', { status: 'monitoring' }),
  event(6, 90, 'status', 'Asha Rao', { status: 'resolved' }),
], 90);

describe('scorecard', () => {
  it('works out detect, acknowledge, mitigate and resolve from the incident', () => {
    const card = scorecard(FULL, { alerts: [{ at: at(-7) }, { at: at(-30 * 60) }], followUps: { done: 1, total: 3 } });
    assert.equal(card.timeToDetectMs, 7 * MIN, 'first alert within the lookback, before opening');
    assert.equal(card.timeToAcknowledgeMs, 4 * MIN, 'the first person action, not the alert');
    assert.equal(card.timeToMitigateMs, 30 * MIN);
    assert.equal(card.timeToResolveMs, 90 * MIN);
    assert.deepEqual(card.followUps, { done: 1, total: 3 });
  });

  it('says "not known" rather than guessing', () => {
    const card = scorecard(incident('inc-20261220-bbbbbb', 'SEV3', [event(1, 0, 'opened', 'x')]));
    assert.equal(card.timeToDetectMs, undefined);
    assert.equal(card.timeToAcknowledgeMs, undefined);
    assert.equal(card.timeToResolveMs, undefined);
    assert.match(formatScorecard(card), /time to detect: +not known/);
  });

  it('counts postmortem checkboxes', () => {
    const md = ['# Postmortem', '- [x] add an alert', '- [ ] write a runbook', '* [X] fix the retry', '- not a box', '- [?] odd'].join(String.fromCharCode(10));
    assert.deepEqual(countFollowUps(md), { done: 2, total: 3 });
  });
});

describe('team trends', () => {
  const now = Date.parse('2026-12-25T00:00:00.000Z');
  const cards = [
    { ...scorecard(FULL, { followUps: { done: 1, total: 2 } }), startedAt: FULL.startedAt },
    { ...scorecard(incident('inc-20261221-cccccc', 'SEV1', [event(1, 0, 'opened', 'x'), event(2, 10, 'note', 'Bo Chen')], 60), { followUps: { done: 2, total: 2 } }), startedAt: at(0) },
    { ...scorecard(incident('inc-20260101-dddddd', 'SEV2', [], 5, '2026-01-01T00:00:00.000Z')), startedAt: '2026-01-01T00:00:00.000Z' },
  ];

  it('takes medians over the last 90 days and the follow-up rate', () => {
    const trends = teamTrends(cards, now);
    assert.equal(trends.total.incidents, 2, 'the January incident is outside 90 days');
    assert.equal(trends.total.medianAcknowledgeMs, 7 * MIN);
    assert.equal(trends.total.medianResolveMs, 75 * MIN);
    assert.equal(trends.total.followUpCompletion, 0.75);
    assert.deepEqual(Object.keys(trends.bySeverity), ['SEV1']);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([]), undefined);
  });

  it('holds no person-level metric anywhere in its output', () => {
    const trends = teamTrends(cards, now);
    const outputs = [
      JSON.stringify(trends),
      formatTrends(trends),
      ...cards.map((card) => JSON.stringify(card)),
      ...cards.map((card) => formatScorecard(card)),
    ];
    for (const text of outputs) {
      for (const person of PEOPLE) assert.ok(!text.includes(person), 'no ' + person + ' in ' + text.slice(0, 80));
      for (const key of ['"by"', '"owner"', '"actor"', '"person"', '"people"', '"responder"', '"rank"', '"leaderboard"']) {
        assert.ok(!text.includes(key), 'no ' + key + ' key');
      }
    }
  });
});
