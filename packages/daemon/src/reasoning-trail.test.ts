/**
 * The reasoning trail (part 3 feature 191): written for an action entry made
 * inside a request, linked by detail.trailRef, scrubbed and masked (even with
 * the data mask off), only the model's own reason fields, retention pruned.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';

import { configureObservability, observeToolCall, observedProvider, reasoningSummary, runObserved } from './agent-observe';
import { AuditLog, audit, setAuditTrailHook } from './audit-log';
import { configureDataMask } from './data-mask';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';
import { addRedactedValue } from './logger';
import { TrailStore, configureReasoningTrail, formatTrail, isTrailRef, startTrailPruning } from './reasoning-trail';

let workspace: string;
let stateDir: string;
const EMAIL = 'oncall' + '@' + 'example.com';
const RUNTIME_VALUE = 'trail-runtime-value-' + 'q'.repeat(10);

const fake: LlmProvider = {
  name: 'openai',
  model: 'gpt-test',
  async structured<S extends z.ZodType>(_req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    return {
      parsed: { description: 'Restart the api for ' + EMAIL, command: 'systemctl restart api', private_notes: 'not a reason field', nested: { explanation: 'it was stuck' } } as z.infer<S>,
      stopReason: 'stop',
      totalTokens: 3,
    };
  },
};

const Schema = z.object({ description: z.string() });

async function oneAction(type: 'command_run' | 'device_added' = 'command_run', detail: Record<string, unknown> = {}): Promise<void> {
  await runObserved({ kind: 'command', request: 'restart the api, mail ' + EMAIL, owner: '42' }, async () => {
    await observedProvider(fake, 'supervisor').structured({ schemaName: 'parsed_command', schema: Schema, system: 's', user: 'logs mention ' + EMAIL + ' and ' + RUNTIME_VALUE, maxTokens: 10, timeoutMs: 1000, what: 'parse' });
    await observeToolCall('svc_read', { risk: 'read', server: 'svc' }, { path: '/var/log/app.log', token: 'abc-not-real' }, async () => ({ content: [{ text: 'line from ' + EMAIL }] }));
    audit(stateDir, { type, actor: '42', target: 'systemctl restart api', outcome: 'success', detail });
    return { status: 'completed' };
  });
}

function lastEntry() {
  const entries = new AuditLog({ stateDir }).entries();
  return entries[entries.length - 1];
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-trail-'));
  stateDir = path.join(workspace, '.vigyl');
  addRedactedValue(RUNTIME_VALUE);
  configureObservability({ collectTrail: true });
  configureReasoningTrail({ enabled: true, retention_days: 30 });
});

afterEach(() => {
  configureObservability(undefined);
  setAuditTrailHook(undefined);
  configureDataMask(undefined);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('reasoning trail', () => {
  it('links an action entry to its trail by ref', async () => {
    await oneAction();
    const entry = lastEntry();
    const ref = entry?.detail['trailRef'];
    assert.ok(isTrailRef(ref), 'trailRef: ' + String(ref));
    const trail = new TrailStore({ stateDir }).load(ref as string);
    assert.ok(trail !== undefined);
    assert.equal(trail.auditType, 'command_run');
    assert.equal(trail.model.length, 1);
    assert.equal(trail.model[0]?.provider, 'openai');
    assert.equal(trail.tools.length, 1);
    assert.equal(trail.tools[0]?.name, 'svc_read');
    assert.equal(trail.inputs[0]?.source, 'parsed_command');
    assert.ok(formatTrail(trail).includes('Model calls and the reasons they gave'));
    // The hash chain still holds with the ref in the detail.
    assert.equal(new AuditLog({ stateDir }).verify().ok, true);
  });

  it('keeps only the model reason fields, never anything else it produced', async () => {
    await oneAction();
    const trail = new TrailStore({ stateDir }).load(lastEntry()?.detail['trailRef'] as string);
    const summary = trail?.model[0]?.summary ?? {};
    assert.deepEqual(Object.keys(summary).sort(), ['description', 'nested.explanation']);
    assert.equal(summary['nested.explanation'], 'it was stuck');
    assert.equal(reasoningSummary({ command: 'x', thinking: 'y' }), undefined);
  });

  it('is masked and scrubbed, even with the data mask switched off', async () => {
    configureDataMask({ enabled: false, emails: true, cards: true, jwts: true, phones: false, ips: false, llm: false, rules: [] });
    await oneAction();
    const ref = lastEntry()?.detail['trailRef'] as string;
    const raw = fs.readFileSync(path.join(stateDir, 'trails', ref + '.json'), 'utf8');
    assert.equal(raw.includes(EMAIL), false, 'the email is masked');
    assert.ok(raw.includes('o***@example.com'));
    assert.equal(raw.includes(RUNTIME_VALUE), false, 'a registered secret is scrubbed');
    assert.equal(raw.includes('abc-not-real'), false, 'a secret-named argument is redacted');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(stateDir, 'trails', ref + '.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(stateDir, 'trails')).mode & 0o777, 0o700);
    }
  });

  it('writes no trail for an entry that is not an action, or outside a request', async () => {
    await oneAction('device_added');
    assert.equal(lastEntry()?.detail['trailRef'], undefined);
    audit(stateDir, { type: 'command_run', actor: 'system', target: 'x', outcome: 'success' });
    assert.equal(lastEntry()?.detail['trailRef'], undefined);
  });

  it('a capped detail still carries its ref', async () => {
    await oneAction('command_run', { big: 'z'.repeat(5000) });
    const entry = lastEntry();
    assert.equal(entry?.detail['truncated'], true);
    assert.ok(isTrailRef(entry?.detail['trailRef']));
  });

  it('writes nothing when governance.trail is off', async () => {
    configureReasoningTrail({ enabled: false, retention_days: 30 });
    await oneAction();
    assert.equal(lastEntry()?.detail['trailRef'], undefined);
    assert.equal(fs.existsSync(path.join(stateDir, 'trails')), false);
  });

  it('prunes trails past retention_days and keeps the rest', async () => {
    await oneAction();
    await oneAction();
    const dir = path.join(stateDir, 'trails');
    const [old, fresh] = fs.readdirSync(dir).sort();
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(dir, old as string), longAgo, longAgo);
    const stop = startTrailPruning(stateDir);
    stop();
    assert.deepEqual(fs.readdirSync(dir), [fresh]);
    assert.equal(new TrailStore({ stateDir }).load((old as string).slice(0, -5)), undefined);
  });

  it('refuses a ref that is not one (no path tricks)', () => {
    const store = new TrailStore({ stateDir });
    assert.equal(store.load('../audit/head'), undefined);
    assert.equal(store.load('tr_' + 'g'.repeat(24)), undefined);
  });
});
