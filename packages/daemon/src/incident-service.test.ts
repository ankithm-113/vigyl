import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IncidentsConfigSchema, StatusPageConfigSchema, VigylConfigSchema, loadConfig } from './config';
import { IncidentService, isIncidentCommand, runIncidentCommand } from './incident-service';
import type { StatusUpdatePoster } from './status-updates';

let workspace: string;
beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-incident-service-')));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

function service(poster?: StatusUpdatePoster): IncidentService {
  return new IncidentService({
    workspaceRoot: workspace,
    incidents: IncidentsConfigSchema.parse({ status_updates: { webhook_url: 'https://status-hook.example/in' } }),
    statusPage: StatusPageConfigSchema.parse({ services: [{ name: 'API', incident_services: ['api'] }] }),
    ...(poster === undefined ? {} : { poster }),
  });
}

function idFrom(text: string): string {
  const match = /inc-[0-9]{8}-[0-9a-f]{6}/.exec(text);
  assert.ok(match, 'no incident id in: ' + text);
  return match[0];
}

describe('the /incident command', () => {
  it('recognises /incident and /seen-before, and nothing else', () => {
    assert.equal(isIncidentCommand('/incident list'), true);
    assert.equal(isIncidentCommand('/incident'), true);
    assert.equal(isIncidentCommand('/seen-before redis'), true);
    assert.equal(isIncidentCommand('/seen_before@viglyx_bot redis'), true);
    assert.equal(isIncidentCommand('/incidents'), false);
    assert.equal(isIncidentCommand('restart the incident service'), false);
  });

  it('opens, lists, changes status and resolves into incident memory, which /seen-before finds', async () => {
    const s = service();
    const opened = await runIncidentCommand(s, '/incident open SEV2 service=api Redis eviction storm on cache nodes', 'chat-1');
    assert.equal(opened.ok, true);
    const id = idFrom(opened.text);
    assert.equal(s.get(id)?.severity, 'SEV2');
    assert.equal(s.get(id)?.service, 'api');
    assert.match((await runIncidentCommand(s, '/incident list', 'chat-1')).text, /Redis eviction storm/);
    assert.equal((await runIncidentCommand(s, '/incident status ' + id + ' identified maxmemory too low', 'chat-1')).ok, true);
    await runIncidentCommand(s, '/incident fix ' + id + ' raised maxmemory and set an eviction policy', 'chat-1');
    const resolved = await runIncidentCommand(s, '/incident status ' + id + ' resolved', 'chat-1');
    assert.match(resolved.text, /Added to incident memory/);
    const seen = await runIncidentCommand(s, '/seen-before keys evicted from redis again', 'chat-2');
    assert.equal(seen.ok, true);
    assert.ok(seen.text.includes(id));
    assert.match(seen.text, /why: matched/);
    const timeline = await runIncidentCommand(s, '/incident timeline ' + id, 'chat-1');
    assert.match(timeline.text, /investigating -> identified/);
  });

  it('answers mistakes with usage, never a throw', async () => {
    const s = service();
    assert.equal((await runIncidentCommand(s, '/incident open', 'x')).ok, false);
    assert.equal((await runIncidentCommand(s, '/incident status inc-20261224-aaaaaa resolved', 'x')).ok, false);
    assert.equal((await runIncidentCommand(s, '/incident status ../../x resolved', 'x')).ok, false);
    assert.equal((await runIncidentCommand(s, '/incident bogus', 'x')).ok, false);
    assert.match((await runIncidentCommand(s, '/incident', 'x')).text, /incident open/);
    assert.equal((await runIncidentCommand(s, '/seen-before', 'x')).ok, false);
  });

  it('shows the exact text and sends it only after /incident approve by the same chat', async () => {
    const posts: string[] = [];
    const s = service(async (_url, body) => {
      posts.push(body);
      return { ok: true, status: 200 };
    });
    const id = idFrom((await runIncidentCommand(s, '/incident open service=api API errors', 'chat-1')).text);
    const asked = await runIncidentCommand(s, '/incident send ' + id + ' investigating webhook', 'chat-1');
    assert.equal(asked.ok, true);
    assert.match(asked.text, /exactly as shown/);
    assert.match(asked.text, /We are investigating issues with api/);
    assert.equal(posts.length, 0);
    const approvalId = /approve ([0-9a-f-]{36})/.exec(asked.text)?.[1] ?? '';
    assert.notEqual(approvalId, '');
    assert.equal((await runIncidentCommand(s, '/incident approve ' + approvalId, 'chat-2')).ok, false);
    assert.equal(posts.length, 0);
    assert.equal((await runIncidentCommand(s, '/incident approve ' + approvalId, 'chat-1')).ok, true);
    assert.equal(posts.length, 1);
    assert.ok((posts[0] ?? '').includes('We are investigating issues with api'));
    assert.ok(asked.text.includes(JSON.parse(posts[0] ?? '{}').text), 'what was sent is what was shown');
  });

  it('hides the same private strings in update drafts as on the status page', async () => {
    const s = new IncidentService({
      workspaceRoot: workspace,
      incidents: IncidentsConfigSchema.parse({}),
      statusPage: StatusPageConfigSchema.parse({}),
      privateSource: { monitor: { services: [{ name: 'db', host: 'db-07.corp.internal' }] } },
    });
    const id = idFrom((await runIncidentCommand(s, '/incident open service=api x', 'chat-1')).text);
    await runIncidentCommand(s, '/incident public ' + id + ' Slow pages (db-07.corp.internal)', 'chat-1');
    const draft = await s.draft(id, 'investigating');
    assert.ok(!draft.text.includes('db-07.corp.internal'), draft.text);
    assert.match(draft.text, /Slow pages/);
  });

  it('writes a postmortem file and a status page from the service', async () => {
    const s = service();
    const id = idFrom((await runIncidentCommand(s, '/incident open SEV1 service=api API down', 'chat-1')).text);
    const result = await s.postmortem(id);
    assert.equal(result.drafted, false, 'no model configured here');
    assert.ok(fs.readFileSync(result.file, 'utf8').includes('## Lessons learned'));
    const { dir, data } = s.buildStatusPage();
    assert.equal(data.services[0]?.state, 'major_outage');
    assert.ok(fs.existsSync(path.join(dir, 'index.html')));
  });
});

describe('incident config', () => {
  it('has offline, safe defaults', () => {
    const config = VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
    });
    assert.equal(config.incidents.memory.embeddings, false);
    assert.equal(config.incidents.default_severity, 'SEV3');
    assert.equal(config.incidents.status_updates.slack_webhook_url, '');
    assert.deepEqual(config.status_page.services, []);
    assert.equal(config.status_page.history_days, 90);
  });

  it('refuses status-update URLs in the config file and takes them from the environment', (t) => {
    const file = path.join(workspace, 'vigyl.config.json');
    const base = { workspace_root: workspace, telegram: { bot_token: '1:test', allowed_chat_ids: [1] }, openai: { api_key: 'sk-test' } };
    fs.writeFileSync(file, JSON.stringify({ ...base, incidents: { status_updates: { webhook_url: 'https://x.example' } } }));
    assert.throws(() => loadConfig(file), /must not be in vigyl.config.json/);
    fs.writeFileSync(file, JSON.stringify(base));
    const previous = process.env['VIGYL_STATUS_WEBHOOK_URL'];
    t.after(() => {
      if (previous === undefined) delete process.env['VIGYL_STATUS_WEBHOOK_URL'];
      else process.env['VIGYL_STATUS_WEBHOOK_URL'] = previous;
    });
    process.env['VIGYL_STATUS_WEBHOOK_URL'] = 'https://status-hook.example/in';
    assert.equal(loadConfig(file).incidents.status_updates.webhook_url, 'https://status-hook.example/in');
    process.env['VIGYL_STATUS_WEBHOOK_URL'] = 'http://plain.example/in';
    assert.throws(() => loadConfig(file), /https/);
  });
});
