import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatIncidentLine, formatTimeline } from '@vigylx/daemon';
import {
  CHECK_IDS, DEFAULT_SAVED_CHECKS, DYNAMIC_PREFIX, READ_CHECKS, createShortcutHandler, dynamicShortcutItems,
  normalizeSavedChecks, parseQuickAction, parseShortcutUrl, shortcutUrl,
} from './shortcuts';
import { REDACTED, redactText } from './redact';
import { MAX_BODY_CHARS, MAX_COMMAND_CHARS, formatApprovalNotification, oneLine, truncate } from './approvalText';
import { logsCommand, parseLogsReply, parseResultSummary, wantsLowBandwidth } from './lowBandwidth';
import {
  deriveIncidentView, incidentText, isRollback, latestTimeline, openIncidents, parseIncidentList, parseTimeline, timelineCommand,
  type TimelineItem,
} from './incidentMode';
import { DEFAULT_MOBILE_SETTINGS, MOBILE_SETTINGS_KEY, parseMobileSettings, serializeMobileSettings } from './mobileSettings';
import { createMobileSettingsStore } from '../stores/mobileSettingsStore';
import { createIncidentStore } from '../stores/incidentStore';
import { createCommandStore } from '../stores/commandStore';

const NL = String.fromCharCode(10);

// --- shortcuts (feature 68) -------------------------------------------------

test('the shortcut handler runs only allow-listed read-only checks and refuses every other id', () => {
  const ran: string[] = [];
  const opened: string[] = [];
  const handler = createShortcutHandler({ run: a => ran.push(a.command), open: s => opened.push(s) });
  assert.equal(handler.handle('health'), 'ran');
  assert.equal(handler.handle('incidents'), 'ran');
  assert.equal(handler.handle('alerts'), 'opened');
  assert.equal(handler.handle('agents'), 'opened');
  assert.deepEqual(ran, ['/health', '/incident list']);
  assert.deepEqual(opened, ['Alerts', 'Pipeline']);
  for (const id of ['deploy', 'restart', 'rm -rf /', '/health; rm -rf /', 'Health', 'health ', '__proto__', 'constructor',
    'toString', '', null, undefined, 42, { id: 'health' }, ['health'], 'approve']) {
    assert.equal(handler.handle(id), 'refused', String(id));
  }
  assert.deepEqual(ran, ['/health', '/incident list'], 'nothing else ran');
});

test('every allow-listed command is a read: no shell text, no write words', () => {
  for (const check of READ_CHECKS) {
    if (check.action.kind !== 'command') continue;
    assert.ok(['/health', '/incident list'].includes(check.action.command), check.id);
  }
  assert.ok(Object.isFrozen(READ_CHECKS));
  assert.ok(READ_CHECKS.every(check => Object.isFrozen(check) && Object.isFrozen(check.action)));
});

test('deep links and dynamic shortcuts carry only an id', () => {
  assert.equal(parseShortcutUrl(shortcutUrl('health')), 'health');
  assert.equal(parseShortcutUrl('vigyl://shortcut/health?x=1'), 'health');
  for (const url of ['vigyl://shortcut/', 'vigyl://shortcut/rm%20-rf', 'https://shortcut/health', 'vigyl://other/health',
    'vigyl://shortcut/health/extra', 'vigyl://shortcut/HEALTH', 42, null]) {
    assert.equal(parseShortcutUrl(url), null, String(url));
  }
  // An unknown id still parses: the handler is what refuses it.
  assert.equal(parseShortcutUrl('vigyl://shortcut/deploy'), 'deploy');
  assert.equal(parseQuickAction({ id: DYNAMIC_PREFIX + 'health', title: 'x' }), 'health');
  assert.equal(parseQuickAction({ id: 'health' }), null);
  assert.equal(parseQuickAction(null), null);
});

test('saved checks: allow-listed ids only, no repeats, at most four, health by default', () => {
  assert.deepEqual(normalizeSavedChecks(['health', 'deploy', 'health', 'alerts', 'incidents', 'agents', 'x']),
    ['health', 'alerts', 'incidents', 'agents']);
  assert.deepEqual(normalizeSavedChecks('nope'), [...DEFAULT_SAVED_CHECKS]);
  assert.deepEqual(dynamicShortcutItems(['alerts', 'rm']), [
    { id: DYNAMIC_PREFIX + 'alerts', title: 'Recent alerts', icon: null, params: { check: 'alerts' } },
  ]);
  assert.deepEqual([...CHECK_IDS], ['health', 'incidents', 'alerts', 'agents']);
});

// --- notification text (feature 70) -----------------------------------------

test('redaction catches the usual secret shapes', () => {
  const cases: Array<[string, string]> = [
    ['mysql --password hunter2 -e "drop"', 'hunter2'],
    ['PGPASSWORD=s3cr3tvalue psql', 's3cr3tvalue'],
    ['curl -H "Authorization: Bearer abcdefghijklmnop" x', 'abcdefghijklmnop'],
    ['git clone https://bob:pa55word@example.com/r.git', 'pa55word'],
    ['export API_KEY=' + 'k'.repeat(24), 'k'.repeat(24)],
    ['deploy --token=' + 'z'.repeat(30), 'z'.repeat(30)],
    ['echo ' + 'sk-' + 'proj-' + 'A'.repeat(30), 'A'.repeat(30)],
    ['use ' + 'gh' + 'p_' + 'B'.repeat(30), 'B'.repeat(30)],
    ['aws ' + 'AK' + 'IA' + 'C'.repeat(16), 'C'.repeat(16)],
  ];
  for (const [input, secret] of cases) {
    const out = redactText(input);
    assert.ok(!out.includes(secret), input + ' -> ' + out);
    assert.ok(out.includes(REDACTED), out);
  }
  assert.equal(redactText('restart nginx on web-1'), 'restart nginx on web-1');
  assert.equal(redactText('kubectl rollout undo deployment/api'), 'kubectl rollout undo deployment/api');
});

test('the approval notification shows the command, server and risk, redacted, one line each', () => {
  const { title, body } = formatApprovalNotification({
    command: 'psql -c "DROP TABLE users"' + NL + 'PGPASSWORD=abc12345 x',
    message: 'Drop the users table',
    reasons: ['the action is destructive', 'matches rule: DROP TABLE'],
    server: 'prod-db',
  });
  assert.equal(title, 'Approve on prod-db?');
  const lines = body.split(NL);
  assert.equal(lines.length, 3);
  assert.ok((lines[0] ?? '').startsWith('Run: psql -c "DROP TABLE users" PGPASSWORD=' + REDACTED), lines[0]);
  assert.equal(lines[1], 'Server: prod-db');
  assert.equal(lines[2], 'Risk: the action is destructive; matches rule: DROP TABLE');
  assert.ok(!body.includes('abc12345'));
});

test('redacted before truncation: a cut never leaves the start of a secret', () => {
  const secret = 'Q'.repeat(40);
  const command = 'x'.repeat(MAX_COMMAND_CHARS - 20) + ' --password ' + secret;
  const { body } = formatApprovalNotification({ command, message: '' });
  assert.ok(!body.includes('QQQQ'), body);
  assert.ok(body.length <= MAX_BODY_CHARS);
});

test('truncation is by code point and control or direction characters never reach the shade', () => {
  const emoji = String.fromCodePoint(0x1f525);
  const cut = truncate(emoji.repeat(50), 10);
  assert.equal([...cut].length, 10);
  assert.ok(cut.endsWith('...'));
  assert.ok(!cut.includes(String.fromCharCode(0xd83d) + '.'));
  const tricky = 'rm' + String.fromCharCode(0x202e) + ' -rf' + String.fromCharCode(27) + '[31m /' + String.fromCharCode(9) + 'tmp';
  assert.equal(oneLine(tricky), 'rm -rf [31m / tmp');
  const { title } = formatApprovalNotification({ message: 'x', server: 'a'.repeat(100) });
  assert.ok(title.length <= 60);
  const noCommand = formatApprovalNotification({ message: 'Restart the API' });
  assert.equal(noCommand.title, 'Vigyl: approval needed');
  assert.equal(noCommand.body, 'Request: Restart the API' + NL + 'Risk: needs your approval');
});

// --- low bandwidth (feature 71) ---------------------------------------------

test('low bandwidth: the hint only when asked and offered; summaries and /logs replies checked exactly', () => {
  assert.equal(wantsLowBandwidth(true, ['alerts', 'low_bandwidth']), true);
  assert.equal(wantsLowBandwidth(true, ['alerts']), false);
  assert.equal(wantsLowBandwidth(false, ['low_bandwidth']), false);
  assert.deepEqual(parseResultSummary({ totalLines: 200, omittedLines: 190 }), { totalLines: 200, omittedLines: 190 });
  for (const junk of [null, {}, { totalLines: 1, omittedLines: 2 }, { totalLines: -1, omittedLines: 0 }, { totalLines: 1, omittedLines: 0, x: 1 }, { totalLines: 1.5, omittedLines: 0 }]) {
    assert.equal(parseResultSummary(junk), null);
  }
  assert.equal(logsCommand('abc-1'), '/logs abc-1');
  assert.equal(logsCommand('a b'), null);
  assert.equal(logsCommand(''), null);
  assert.deepEqual(parseLogsReply({ status: 'logs', id: 'r1', output: 'all', truncated: false }, 'r1'), { output: 'all', truncated: false });
  assert.equal(parseLogsReply({ status: 'logs', id: 'r2', output: 'all', truncated: false }, 'r1'), null);
  assert.equal(parseLogsReply({ status: 'logs', id: 'r1', output: 1, truncated: false }, 'r1'), null);
});

test('the command store swaps a summary for the full log', () => {
  const store = createCommandStore();
  store.getState().setWorkspace('office');
  store.getState().addCommand('build', 'r1');
  store.getState().setStatus('r1', 'success', 'Done', 'l1' + NL + '... 90 more lines (full output: /logs) ...' + NL + 'l100');
  store.getState().markSummarized('r1', { totalLines: 100, omittedLines: 90 });
  assert.deepEqual(store.getState().commands[0]?.summarized, { totalLines: 100, omittedLines: 90 });
  const full = Array.from({ length: 100 }, (_, i) => 'l' + (i + 1)).join(NL);
  store.getState().replaceOutput('r1', full, false);
  const entry = store.getState().commands[0]!;
  assert.equal(entry.summarized, undefined);
  assert.equal(entry.output.length, 100);
  assert.deepEqual(entry.fullLog, { truncated: false });
  assert.equal(entry.status, 'success');
});

// --- incident mode (feature 72) ---------------------------------------------

type IncidentArg = Parameters<typeof formatIncidentLine>[0];

function incident(fields: Partial<IncidentArg>): IncidentArg {
  return {
    id: 'inc-20261224-3fa2c1', title: 'Checkout returns 502', severity: 'SEV2', status: 'investigating',
    startedAt: '2026-12-24T10:05:00.000Z', owner: 'phone', events: [], ...fields,
  } as IncidentArg;
}

test('the incident list is parsed from the output of the daemon formatter, open ones worst first', () => {
  const text = [
    formatIncidentLine(incident({ id: 'inc-20261224-000001', severity: 'SEV3', service: 'web', title: 'Slow pages' })),
    formatIncidentLine(incident({ id: 'inc-20261224-000002', severity: 'SEV1', title: 'Checkout down' })),
    formatIncidentLine(incident({ id: 'inc-20261223-000003', severity: 'SEV1', status: 'resolved', title: 'Old one' })),
    'not an incident line',
  ].join(NL);
  const list = parseIncidentList(text);
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], {
    id: 'inc-20261224-000001', severity: 'SEV3', status: 'investigating', startedAt: '2026-12-24 10:05', service: 'web', title: 'Slow pages',
  });
  assert.deepEqual(openIncidents(list).map(i => i.id), ['inc-20261224-000002', 'inc-20261224-000001']);
  assert.deepEqual(parseIncidentList('No incidents yet.'), []);
});

test('the timeline is parsed from formatTimeline, and incident mode shows the latest 10, newest first', () => {
  const entries = Array.from({ length: 14 }, (_, i) => ({
    id: 'e' + i, at: '2026-12-24T10:' + String(10 + i).padStart(2, '0') + ':00.000Z', source: i % 2 ? 'audit' : 'incident',
    kind: i === 13 ? 'deploy' : 'note', text: 'step ' + i,
  }));
  const items = parseTimeline(formatTimeline(entries as Parameters<typeof formatTimeline>[0]));
  assert.equal(items.length, 14);
  assert.deepEqual(items[13], { at: '2026-12-24 10:23:00', source: 'audit', kind: 'deploy', text: 'step 13' });
  const latest = latestTimeline(items);
  assert.equal(latest.length, 10);
  assert.equal(latest[0]?.text, 'step 13');
  assert.equal(latest[9]?.text, 'step 4');
  assert.equal(timelineCommand('inc-20261224-3fa2c1'), '/incident timeline inc-20261224-3fa2c1');
  assert.equal(timelineCommand('inc-1; rm'), null);
});

test('only an incident tool result is read', () => {
  assert.equal(incidentText({ status: 'tool_result', tool: 'incident', text: 'x' }), 'x');
  assert.equal(incidentText({ status: 'tool_result', tool: 'shell', text: 'x' }), null);
  assert.equal(incidentText({ status: 'completed', text: 'x' }), null);
});

test('incident view: pending approval and rollback proposal are told apart, last actions newest first', () => {
  const store = createCommandStore();
  store.getState().setWorkspace('office');
  store.getState().addCommand('restart checkout', 'r1');
  store.getState().markAwaitingApproval('r1', { approvalId: 'ap-1', message: 'Restart', reasons: ['x'], command: 'systemctl restart checkout' });
  store.getState().addCommand('roll back the deploy', 'r2');
  store.getState().markAwaitingApproval('r2', { approvalId: 'ap-2', message: 'Roll back to v41', reasons: ['x'], command: 'kubectl rollout undo deployment/checkout' });
  store.getState().addCommand('show logs', 'r3');
  const timeline: TimelineItem[] = [{ at: '2026-12-24 10:00:00', source: 'incident', kind: 'opened', text: 'Opened' }];
  const view = deriveIncidentView(parseIncidentList(formatIncidentLine(incident({})))[0]!, timeline, store.getState().commands);
  assert.deepEqual(view.pending, { entryId: 'r1', approvalId: 'ap-1', label: 'systemctl restart checkout' });
  assert.deepEqual(view.rollback, { entryId: 'r2', approvalId: 'ap-2', label: 'kubectl rollout undo deployment/checkout' });
  assert.equal(view.pendingCount, 2);
  assert.deepEqual(view.lastActions.map(a => a.text), ['show logs', 'roll back the deploy', 'restart checkout']);
  assert.equal(isRollback('git revert HEAD'), true);
  assert.equal(isRollback('restart nginx'), false);
  assert.equal(isRollback('controlled'), false);
});

test('the incident store keeps the incidents of one server', () => {
  const store = createIncidentStore();
  store.getState().setWorkspace('office');
  const list = parseIncidentList(formatIncidentLine(incident({})));
  store.getState().setIncidents('home', list);
  assert.deepEqual(store.getState().open, []);
  store.getState().setIncidents('office', list);
  assert.equal(store.getState().open.length, 1);
  store.getState().setTimeline('office', list[0]!.id, [{ at: 'a', source: 's', kind: 'k', text: 't' }]);
  store.getState().setIncidents('office', []);
  assert.deepEqual(store.getState().timelines, {});
  store.getState().setWorkspace('home');
  assert.deepEqual(store.getState().open, []);
});

// --- settings defaults -------------------------------------------------------

test('mobile settings: low bandwidth off and the health check saved by default; junk falls back', async () => {
  assert.deepEqual({ ...DEFAULT_MOBILE_SETTINGS, savedChecks: [...DEFAULT_MOBILE_SETTINGS.savedChecks] }, { lowBandwidth: false, savedChecks: ['health'] });
  assert.deepEqual(parseMobileSettings(null), { lowBandwidth: false, savedChecks: ['health'] });
  assert.deepEqual(parseMobileSettings('{"lowBandwidth":true,"savedChecks":["alerts","deploy"]}'), { lowBandwidth: true, savedChecks: ['alerts'] });
  for (const junk of ['', 'x', '[]', '{"lowBandwidth":"yes"}']) assert.deepEqual(parseMobileSettings(junk), { lowBandwidth: false, savedChecks: ['health'] });
  assert.deepEqual(JSON.parse(serializeMobileSettings({ lowBandwidth: true, savedChecks: ['rm', 'agents'] })), { lowBandwidth: true, savedChecks: ['agents'] });

  const values = new Map<string, string>();
  const store = createMobileSettingsStore({
    getItemAsync: async key => values.get(key) ?? null,
    setItemAsync: async (key, value) => { values.set(key, value); },
  });
  assert.equal(store.getState().lowBandwidth, false);
  await store.getState().load();
  await store.getState().setLowBandwidth(true);
  await store.getState().setSavedChecks(['incidents', 'health', 'nope']);
  assert.deepEqual(JSON.parse(values.get(MOBILE_SETTINGS_KEY)!), { lowBandwidth: true, savedChecks: ['incidents', 'health'] });
});
