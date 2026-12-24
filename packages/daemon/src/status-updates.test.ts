import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { IncidentStore } from './incidents';
import type { LlmProvider } from './llm';
import { DRAFT_LABEL, StatusUpdateSender, allTemplateUpdates, draftStatusUpdate, templateUpdate, type StatusUpdatePoster } from './status-updates';

let stateDir: string;
const SLACK_URL = 'https://hooks.slack.com/services/' + 'T0/B0/' + 'example';
const HOOK_URL = 'https://status-hook.example/updates';

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-updates-'));
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function setup(poster: StatusUpdatePoster, targets = { slackWebhookUrl: SLACK_URL, webhookUrl: HOOK_URL }) {
  const store = new IncidentStore({ stateDir, now: () => new Date('2026-12-24T10:00:00Z') });
  const incident = store.open({ title: 'db-07 primary is down', owner: 'chat-1', severity: 'SEV1', service: 'checkout' });
  const sender = new StatusUpdateSender({ targets, store, stateDir, poster });
  return { store, incident, sender };
}

function recorder(): { poster: StatusUpdatePoster; posts: Array<{ url: string; body: string }> } {
  const posts: Array<{ url: string; body: string }> = [];
  return {
    posts,
    poster: async (url, body) => {
      posts.push({ url, body });
      return { ok: true, status: 200 };
    },
  };
}

describe('status update drafts', () => {
  it('has a template for each of the four phases, from the incident', () => {
    const { incident } = setup(recorder().poster);
    const drafts = allTemplateUpdates(incident, 20, new Date('2026-12-24T10:30:00Z'));
    assert.deepEqual(drafts.map((draft) => draft.phase), ['investigating', 'identified', 'monitoring', 'resolved']);
    assert.ok((drafts[0]?.text ?? '').startsWith('[Investigating] SEV1: issues with checkout'));
    assert.match(drafts[0]?.text ?? '', /Next update within 20 minutes/);
    assert.match(drafts[3]?.text ?? '', /resolved as of 2026-12-24 10:30 UTC/);
    assert.ok(drafts.every((draft) => !draft.polished));
    // The public title, when set, is what stakeholders read.
    assert.match(templateUpdate({ ...incident, publicTitle: 'Payments are slow' }, 'identified'), /Payments are slow/);
  });

  it('labels a model polish as a draft and fences what it was given', async () => {
    const { incident } = setup(recorder().poster);
    let user = '';
    const llm: LlmProvider = {
      name: 'openai',
      model: 'fake',
      async structured(req) {
        user = req.user;
        return { parsed: { text: 'We are looking into checkout errors.' } as never, stopReason: 'stop', totalTokens: 1 };
      },
    };
    const draft = await draftStatusUpdate(incident, 'investigating', { llm });
    assert.equal(draft.polished, true);
    assert.equal(draft.label, DRAFT_LABEL);
    assert.match(user, /VIGYL_UNTRUSTED_DATA/);
    const plain = await draftStatusUpdate(incident, 'investigating');
    assert.equal(plain.polished, false);
    assert.equal(plain.label, undefined);
  });
});

describe('sending a status update', () => {
  it('posts nothing until its owner approves, then posts exactly the text shown, once', async () => {
    const { posts, poster } = recorder();
    const { incident, sender, store } = setup(poster);
    const proposed = sender.propose({ incidentId: incident.id, phase: 'investigating', target: 'slack', text: 'We are investigating.' }, 'chat-1');
    assert.ok(!('error' in proposed));
    if ('error' in proposed) return;
    assert.equal(posts.length, 0, 'proposing sends nothing');

    assert.equal((await sender.confirm(proposed.approvalId, 'chat-2')).ok, false, 'another owner cannot approve');
    assert.equal(posts.length, 0);
    const outcome = await sender.confirm(proposed.approvalId, 'chat-1');
    assert.equal(outcome.ok, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, SLACK_URL);
    assert.deepEqual(JSON.parse(posts[0]?.body ?? '{}'), { text: proposed.text });

    const replay = await sender.confirm(proposed.approvalId, 'chat-1');
    assert.equal(replay.ok, false, 'an approval is used once');
    assert.equal(posts.length, 1);
    assert.ok(store.get(incident.id)?.events.some((event) => event.kind === 'update_sent'));
    const types = new AuditLog({ stateDir }).entries().map((entry) => entry.type);
    assert.ok(types.includes('approval_requested'));
    assert.ok(types.includes('status_update_sent'));
    assert.ok(!JSON.stringify(new AuditLog({ stateDir }).entries()).includes('hooks.slack.com/services/T0'), 'the URL is a secret');
  });

  it('API keys and webhooks can neither propose nor approve, and a denied send is gone', async () => {
    const { posts, poster } = recorder();
    const { incident, sender } = setup(poster);
    const send = { incidentId: incident.id, phase: 'resolved' as const, target: 'webhook' as const, text: 'Resolved.' };
    assert.ok('error' in sender.propose(send, 'api:key1'));
    assert.ok('error' in sender.propose(send, 'webhook:abc'));
    assert.ok('error' in sender.propose(send, undefined));
    const proposed = sender.propose(send, 'chat-1');
    if ('error' in proposed) throw new Error(proposed.error);
    assert.equal((await sender.confirm(proposed.approvalId, 'api:key1')).ok, false);
    assert.equal(sender.deny(proposed.approvalId, 'chat-1'), true);
    assert.equal((await sender.confirm(proposed.approvalId, 'chat-1')).ok, false);
    assert.equal(posts.length, 0);
  });

  it('refuses a target that is not configured, and reports a failed post without the URL', async () => {
    const failing: StatusUpdatePoster = async () => ({ ok: false, status: 500 });
    const { incident, sender } = setup(failing, { slackWebhookUrl: '', webhookUrl: HOOK_URL });
    const refused = sender.propose({ incidentId: incident.id, phase: 'identified', target: 'slack', text: 'x' }, 'chat-1');
    assert.ok('error' in refused && /VIGYL_STATUS_SLACK_WEBHOOK_URL/.test(refused.error));
    const proposed = sender.propose({ incidentId: incident.id, phase: 'identified', target: 'webhook', text: 'x' }, 'chat-1');
    if ('error' in proposed) throw new Error(proposed.error);
    const outcome = await sender.confirm(proposed.approvalId, 'chat-1');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.reason, /HTTP 500/);
      assert.ok(!outcome.reason.includes('status-hook.example'));
    }
  });
});
