import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod';

import type { AuditEntry } from './audit-log';
import {
  HANDOVER_DRAFT_LABEL,
  HandoverConfigSchema,
  HandoverService,
  buildHandoverFacts,
  parseHandoverCommand,
  polishSummary,
  renderFacts,
  type HandoverShift,
} from './handover';
import type { Incident } from './incidents';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';

const OUT = 'a'.repeat(24);
const IN = 'b'.repeat(24);
const NAMES: Record<string, string> = { [OUT]: 'Asha', [IN]: 'Bo' };

const SHIFT: HandoverShift = { id: 'shift-1', deviceId: OUT, start: '2026-12-24T08:00:00.000Z', end: '2026-12-24T16:00:00.000Z' };
const NEXT: HandoverShift = { id: 'shift-2', deviceId: IN, start: '2026-12-24T16:00:00.000Z', end: '2026-12-25T00:00:00.000Z' };

function incident(id: string, status: Incident['status']): Incident {
  return { version: 1, id, title: 'Checkout slow', severity: 'SEV2', status, startedAt: '2026-12-24T09:00:00.000Z', owner: OUT, events: [] };
}

function entry(type: AuditEntry['type'], at: string, target: string, outcome: AuditEntry['outcome'], detail: Record<string, unknown> = {}): AuditEntry {
  return { seq: 1, at, type, actor: OUT, target, outcome, detail, prev: '0', hash: '0' };
}

const AUDIT: AuditEntry[] = [
  entry('command_run', '2026-12-24T10:00:00.000Z', 'npm run build', 'success', { attempts: 2 }),
  entry('command_run', '2026-12-24T11:00:00.000Z', 'npm test', 'failure'),
  entry('command_run', '2026-12-23T11:00:00.000Z', 'before the shift', 'success'),
  entry('ci_heal', '2026-12-24T12:00:00.000Z', 'o/r#12', 'success', { step: 'retried' }),
  entry('runbook_step', '2026-12-24T13:00:00.000Z', 'disk-full#1', 'success', { runbook: 'disk-full' }),
  entry('runbook_step', '2026-12-24T13:05:00.000Z', 'disk-full#2', 'success', { runbook: 'disk-full' }),
];

const ALERTS = [
  { at: '2026-12-24T14:00:00.000Z', level: 'warning', title: 'disk 85%' },
  { at: '2026-12-24T14:30:00.000Z', level: 'warning', title: 'disk 85%' },
  { at: '2026-12-24T15:00:00.000Z', level: 'info', title: 'deploy done' },
  { at: '2026-12-23T15:00:00.000Z', level: 'error', title: 'old' },
];

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-handover-')));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function service(options: { now?: string; llm?: LlmProvider; polish?: boolean; notes?: Array<[string, string]> } = {}): HandoverService {
  const notes = options.notes ?? [];
  return new HandoverService({
    stateDir: dir,
    settings: HandoverConfigSchema.parse({ polish: options.polish ?? false }),
    shifts: () => [SHIFT, NEXT],
    person: (deviceId) => ({ deviceId, name: NAMES[deviceId] ?? deviceId }),
    incidents: () => [incident('inc-20261224-aaaaaa', 'investigating'), incident('inc-20261224-bbbbbb', 'resolved')],
    audit: () => AUDIT,
    pending: () => [{ ref: '0123456789abcdef', what: 'kubectl rollout restart deploy/api', requestedAt: Date.parse('2026-12-24T15:30:00.000Z') }],
    alerts: () => ALERTS,
    isAdmin: (owner) => owner === 'admin-1',
    notify: (deviceId, text) => notes.push([deviceId, text]),
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    now: () => new Date(options.now ?? '2026-12-24T16:01:00.000Z'),
  });
}

describe('handover facts', () => {
  it('come from the fixtures only, inside the shift', () => {
    const facts = buildHandoverFacts({
      shift: SHIFT,
      outgoing: { deviceId: OUT, name: 'Asha' },
      incoming: { deviceId: IN, name: 'Bo' },
      incidents: [incident('inc-20261224-aaaaaa', 'investigating'), incident('inc-20261224-bbbbbb', 'resolved')],
      audit: AUDIT,
      pending: [{ ref: '0123456789abcdef', what: 'kubectl rollout restart deploy/api', requestedAt: Date.parse('2026-12-24T15:30:00.000Z') }],
      alerts: ALERTS,
    });
    assert.deepEqual(facts.openIncidents.map((i) => i.id), ['inc-20261224-aaaaaa']);
    assert.deepEqual(facts.fixes.map((f) => [f.what, f.how]), [
      ['npm run build', 'self-healed after 2 attempts'],
      ['o/r#12', 'CI heal (retried)'],
    ]);
    assert.deepEqual(facts.pendingApprovals.map((p) => p.ref), ['0123456789abcdef']);
    assert.deepEqual(facts.alerts.map((a) => [a.title, a.count]), [['disk 85%', 2]]);
    assert.deepEqual(facts.runbooks, [{ id: 'disk-full', steps: 2, last: '2026-12-24T13:05:00.000Z' }]);
    const text = renderFacts(facts);
    assert.ok(text.includes('inc-20261224-aaaaaa'));
    assert.ok(!text.includes('before the shift'));
    assert.ok(!text.includes('inc-20261224-bbbbbb'));
  });
});

describe('HandoverService', () => {
  it('drafts when the shift ends, once, and tells only the outgoing person', async () => {
    const notes: Array<[string, string]> = [];
    const handovers = service({ notes });
    const drafted = await handovers.tick();
    assert.equal(drafted.length, 1);
    assert.equal(drafted[0]!.status, 'draft');
    assert.equal(drafted[0]!.facts.incoming?.name, 'Bo');
    assert.equal((await handovers.tick()).length, 0, 'not drafted twice');
    assert.deepEqual(notes.map(([to]) => to), [OUT]);
    assert.ok(!notes[0]![1].includes('kubectl'), 'the notice carries no facts');
  });

  it('is not sent before the outgoing person approves, and only they may edit or send', async () => {
    const notes: Array<[string, string]> = [];
    const handovers = service({ notes });
    const record = await handovers.draft(SHIFT);

    // The incoming person cannot read a draft; a stranger never can.
    assert.equal(handovers.show(record.id, IN).kind === 'text' && (handovers.show(record.id, IN) as { ok: boolean }).ok, false);
    assert.equal((handovers.show(record.id, 'someone') as { ok: boolean }).ok, false);
    assert.equal((handovers.show(record.id, 'admin-1') as { ok: boolean }).ok, true);
    assert.equal((handovers.edit(record.id, 'watch the disk', IN) as { ok: boolean }).ok, false);
    assert.equal(handovers.requestSend(record.id, IN).kind, 'text');

    const edited = handovers.edit(record.id, 'Watch the disk on db-2.', OUT);
    assert.ok(edited.kind === 'text' && edited.ok && edited.text.includes('Watch the disk on db-2.'));
    const send = handovers.requestSend(record.id, OUT);
    assert.equal(send.kind, 'approval');
    if (send.kind !== 'approval') return;
    assert.equal(handovers.get(record.id)?.status, 'pending');
    assert.equal(notes.length, 1, 'only the draft notice so far: nothing went to Bo');

    // The incoming person cannot approve the send.
    assert.equal(handovers.approvals.claim(send.approval.id, IN).ok, false);
    const claim = handovers.approvals.claim(send.approval.id, OUT);
    assert.ok(claim.ok);
    if (!claim.ok) return;
    const sent = handovers.finishSend(claim, OUT);
    assert.ok(sent.kind === 'text' && sent.ok);
    assert.equal(handovers.get(record.id)?.status, 'sent');
    assert.deepEqual(notes[1]![0], IN);
    assert.equal((handovers.show(record.id, IN) as { ok: boolean }).ok, true, 'now the incoming person may read it');
  });

  it('cancels a send request when the text is edited after it', async () => {
    const handovers = service();
    const record = await handovers.draft(SHIFT);
    const send = handovers.requestSend(record.id, OUT);
    assert.equal(send.kind, 'approval');
    if (send.kind !== 'approval') return;
    handovers.edit(record.id, 'one more thing', OUT);
    assert.equal(handovers.approvals.peek(send.approval.id), undefined, 'the old request is gone');
    assert.equal(handovers.get(record.id)?.status, 'draft');
  });

  it('refuses to send text that changed under an approval', async () => {
    const handovers = service();
    const record = await handovers.draft(SHIFT);
    const send = handovers.requestSend(record.id, OUT);
    if (send.kind !== 'approval') throw new Error('expected an approval');
    // Changed on disk behind the service's back.
    const file = path.join(dir, 'handovers', record.id + '.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { notes?: string };
    stored.notes = 'swapped';
    fs.writeFileSync(file, JSON.stringify(stored));
    const claim = handovers.approvals.claim(send.approval.id, OUT);
    if (!claim.ok) throw new Error('expected a claim');
    const result = handovers.finishSend(claim, OUT);
    assert.ok(result.kind === 'text' && !result.ok);
    assert.notEqual(handovers.get(record.id)?.status, 'sent');
  });

  it('withdraws a send request on deny', async () => {
    const handovers = service();
    const record = await handovers.draft(SHIFT);
    const send = handovers.requestSend(record.id, OUT);
    if (send.kind !== 'approval') throw new Error('expected an approval');
    assert.equal(handovers.denySend(send.approval.id, OUT), true);
    assert.equal(handovers.get(record.id)?.status, 'draft');
  });

  it('does not catch up on shifts that ended long before the first check', async () => {
    const handovers = service({ now: '2026-12-26T00:00:00.000Z' });
    assert.equal((await handovers.tick()).length, 0);
  });
});

class FakeLlm implements LlmProvider {
  readonly name = 'anthropic' as const;
  readonly model = 'fake';
  constructor(private readonly summary: string) {}
  async structured<S extends z.ZodType>(_req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    return { parsed: { summary: this.summary } as z.infer<S>, stopReason: 'end_turn' } as StructuredResponse<z.infer<S>>;
  }
}

describe('model polish', () => {
  it('polishes only the summary, labels it a draft, and keeps the facts from data', async () => {
    const handovers = service({ polish: true, llm: new FakeLlm('A calm shift with one open incident, inc-20261224-aaaaaa.') });
    const record = await handovers.draft(SHIFT);
    assert.equal(record.polished, true);
    const shown = handovers.show(record.id, OUT);
    assert.ok(shown.kind === 'text' && shown.text.includes(HANDOVER_DRAFT_LABEL));
    assert.ok(shown.kind === 'text' && shown.text.includes('self-healed after 2 attempts'));
  });

  it('throws away a summary that names an incident the facts do not hold', async () => {
    const facts = buildHandoverFacts({ shift: SHIFT, outgoing: { deviceId: OUT, name: 'Asha' }, incidents: [], audit: [], pending: [], alerts: [] });
    assert.equal(await polishSummary(new FakeLlm('Still fighting inc-20261224-ffffff.'), facts), undefined);
    assert.equal(await polishSummary(new FakeLlm('A quiet shift.'), facts), 'A quiet shift.');
  });
});

describe('parseHandoverCommand', () => {
  it('reads the forms', () => {
    assert.deepEqual(parseHandoverCommand('/handover'), { action: 'list' });
    assert.deepEqual(parseHandoverCommand('/handover show ho-0123456789abcdef'), { action: 'show', id: 'ho-0123456789abcdef' });
    assert.deepEqual(parseHandoverCommand('/handover edit ho-0123456789abcdef watch db-2'), { action: 'edit', id: 'ho-0123456789abcdef', notes: 'watch db-2' });
    assert.deepEqual(parseHandoverCommand('/handover send ho-0123456789abcdef'), { action: 'send', id: 'ho-0123456789abcdef' });
    assert.equal(parseHandoverCommand('/handover send')?.action, 'usage');
    assert.equal(parseHandoverCommand('/handoverx'), undefined);
  });
});
