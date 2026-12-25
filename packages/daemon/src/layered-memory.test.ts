import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Incident } from './incidents';
import { ServerMemory } from './server-memory';
import {
  LayeredMemory,
  SERVER_SCOPE,
  formatMemoryItems,
  layerOfId,
  resolveScope,
  scopeDir,
  teamScope,
  type MemoryTeam,
} from './layered-memory';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-layered-'));
}

const TEAMS: MemoryTeam[] = [
  { id: 'payments', members: ['app:alice', '1001'], services: ['billing-api'] },
  { id: 'search', members: ['app:bob'] },
];

function incident(id: string, extra: Partial<Incident> = {}): Incident {
  return {
    version: 1,
    id,
    title: 'Checkout returns 502',
    severity: 'sev2',
    status: 'resolved',
    startedAt: '2026-12-01T10:00:00.000Z',
    resolvedAt: '2026-12-01T11:00:00.000Z',
    owner: 'app:carol',
    symptoms: 'nginx 502 on /checkout',
    rootCause: 'the billing pool ran out of connections',
    fix: 'raised the pool size',
    events: [],
    ...extra,
  } as Incident;
}

test('with no teams configured everyone shares the server scope, as before', () => {
  assert.equal(resolveScope('app:alice', []).key, 'server');
  assert.equal(resolveScope(undefined, TEAMS).key, 'server');
  assert.equal(scopeDir('/x/.vigyl', SERVER_SCOPE), '/x/.vigyl');
});

test('members get their team; anyone else a private scope, never the server', () => {
  assert.equal(resolveScope('app:alice', TEAMS).key, 'team:payments');
  assert.equal(resolveScope(1001, TEAMS).key, 'team:payments');
  assert.equal(resolveScope('app:bob', TEAMS).key, 'team:search');
  const stranger = resolveScope('app:mallory', TEAMS);
  assert.equal(stranger.kind, 'owner');
  assert.ok(!stranger.key.includes('mallory'), 'the scope name does not say who it is');
});

test('a member cannot read or forget another team\'s semantic memory', () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir, teams: TEAMS });
  const payments = memory.scopeFor('app:alice');
  const search = memory.scopeFor('app:bob');
  const remembered = memory.semantic(payments).remember('the billing api runs under pm2 as billing');
  assert.ok(remembered.ok);
  const id = remembered.ok ? remembered.fact.id : '';
  assert.equal(memory.list(search, 'semantic').length, 0);
  assert.equal(memory.show(search, id), undefined);
  assert.equal(memory.forget(search, id), false, 'another team cannot delete it');
  assert.equal(memory.edit(search, id, 'changed').ok, false, 'or edit it');
  assert.equal(memory.contextFor('restart billing', search), undefined);
  assert.equal(memory.contextFor('restart billing', SERVER_SCOPE), undefined, 'not in the server scope either');
  assert.equal(memory.list(payments, 'semantic').length, 1);
  assert.match(memory.contextFor('restart billing', payments) ?? '', new RegExp('pm2 as billing'));
});

test('retrieval gives only relevant facts, and nothing for an unrelated request', () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir });
  memory.semantic(SERVER_SCOPE).remember('the api runs under pm2 as "api"');
  memory.semantic(SERVER_SCOPE).remember('backups are written to /var/backups nightly');
  const context = memory.contextFor('show the api logs', SERVER_SCOPE) ?? '';
  assert.match(context, new RegExp('pm2'));
  assert.doesNotMatch(context, new RegExp('backups'));
  assert.equal(memory.contextFor('where am I', SERVER_SCOPE), undefined);
  // The unified API gives exactly what ServerMemory gave before.
  assert.equal(memory.contextFor('show the api logs', SERVER_SCOPE), new ServerMemory({ stateDir }).contextText('show the api logs'));
});

test('short-term notes are relevant-only, per session, never in the Supervisor context, and cleared when the incident resolves', async () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir, teams: TEAMS });
  const scope = memory.scopeFor('app:alice');
  const added = memory.short.add(scope, 'inc-1', 'the billing pool was raised to 40 during this incident');
  assert.ok(added.ok);
  memory.short.add(scope, 'inc-2', 'unrelated note for search reindex');
  assert.deepEqual(memory.relevantNotes('check the billing pool', scope, 'inc-1'), ['- the billing pool was raised to 40 during this incident']);
  assert.deepEqual(memory.relevantNotes('check the billing pool', scope, 'inc-2'), []);
  assert.deepEqual(memory.relevantNotes('where am I', scope, 'inc-1'), []);
  // Measured on the real model: notes in the Supervisor block turned deletes into refusals.
  assert.equal(memory.contextFor('check the billing pool', scope), undefined);
  // Nothing written to disk for the short layer.
  assert.equal(fs.existsSync(path.join(stateDir, 'memory-scopes')), false);
  const result = await memory.onIncidentResolved(incident('inc-1', { service: 'billing-api' }));
  assert.equal(result.cleared, 1);
  assert.deepEqual(result.teams, ['payments']);
  assert.equal(memory.short.list(scope, 'inc-1').length, 0);
  assert.equal(memory.short.list(scope, 'inc-2').length, 1);
});

test('a short-term note with a secret is refused', () => {
  const memory = new LayeredMemory({ stateDir: tmp() });
  const result = memory.short.add(SERVER_SCOPE, 'inc-1', 'db password=hunter2hunter2');
  assert.equal(result.ok, false);
});

test('episodic memory is routed to the incident\'s teams, and can be corrected and forgotten', async () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir, teams: TEAMS });
  await memory.onIncidentResolved(incident('inc-7', { service: 'billing-api' }));
  await memory.onIncidentResolved(incident('inc-8', { owner: 'app:bob', service: 'search-api', title: 'Search is slow' }));
  const payments = teamScope('payments');
  const search = teamScope('search');
  assert.deepEqual(memory.list(payments, 'episodic').map((item) => item.id), ['inc-7']);
  assert.deepEqual(memory.list(search, 'episodic').map((item) => item.id), ['inc-8']);
  assert.equal(memory.show(search, 'inc-7', 'episodic'), undefined);
  const edited = memory.edit(payments, 'inc-7', 'raised the billing pool to 40 and added an alert', { layer: 'episodic', field: 'fix' });
  assert.ok(edited.ok);
  const matches = await memory.episodic(payments).search('billing alert pool');
  assert.equal(matches[0]?.id, 'inc-7');
  assert.match(matches[0]?.fix ?? '', new RegExp('added an alert'));
  assert.equal(memory.forget(search, 'inc-7', 'episodic'), false);
  assert.equal(memory.forget(payments, 'inc-7', 'episodic'), true);
  assert.equal(memory.list(payments, 'episodic').length, 0);
});

test('editing a learned fact makes it a person\'s note and keeps the secret checks', () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir });
  const learned = memory.semantic(SERVER_SCOPE).learnCommand({ command: 'pm2 restart api', description: 'restarts the api', destructive: false });
  assert.ok(learned);
  const id = learned?.id ?? '';
  assert.equal(layerOfId(id), 'semantic');
  const edited = memory.edit(SERVER_SCOPE, id, 'the api restarts with pm2 restart api --update-env');
  assert.ok(edited.ok);
  assert.match(memory.show(SERVER_SCOPE, id)?.detail ?? '', new RegExp('^note'));
  assert.equal(memory.edit(SERVER_SCOPE, id, 'token=abcdefabcdefabcdef').ok, false);
  assert.match(formatMemoryItems(memory.list(SERVER_SCOPE), SERVER_SCOPE), new RegExp('[[]semantic. ' + id));
});

test('team scopes are files of their own, 0600', { skip: process.platform === 'win32' }, () => {
  const stateDir = tmp();
  const memory = new LayeredMemory({ stateDir, teams: TEAMS });
  memory.semantic(teamScope('payments')).remember('payments deploys from the release branch');
  const file = path.join(stateDir, 'memory-scopes', 'team-payments', 'memory.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
