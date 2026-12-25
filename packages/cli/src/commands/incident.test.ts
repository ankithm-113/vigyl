import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema } from '@vigylx/daemon';
import {
  incidentList,
  incidentOpen,
  incidentPostmortem,
  incidentResolve,
  incidentShow,
  incidentSimilar,
  incidentStatus,
  incidentTimeline,
  incidentUpdate,
  statusPageBuild,
} from './incident';
import { closedTerminal, setPromptTerminal } from '../prompt';

const NL = String.fromCharCode(10);
let workspace: string;

function options(extra: Record<string, unknown> = {}, webhook = '') {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
        incidents: { status_updates: { webhook_url: webhook } },
        status_page: { services: [{ name: 'API', incident_services: ['api'] }] },
        monitor: { services: [{ name: 'db', host: 'db-07.corp.internal', port: 5432 }] },
      }),
    // No model in these tests: a command that would use one gets none.
    llm: () => undefined,
    ...extra,
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function lastId(text: string): string {
  const all = text.match(/inc-[0-9]{8}-[0-9a-f]{6}/g) ?? [];
  assert.ok(all.length > 0, 'no id in: ' + text);
  return all[all.length - 1] ?? '';
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-incident-')));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl incident', () => {
  it('opens, shows, lists, sets status, resolves and finds it again', async (t) => {
    const read = output(t);
    assert.equal(await incidentList(options()), 0);
    assert.match(read(), /No incidents yet/);
    assert.equal(await incidentOpen('Postgres pool exhausted on api', { severity: 'sev2', service: 'api' }, options()), 0);
    const id = lastId(read());
    assert.equal(await incidentShow(id, options()), 0);
    assert.equal(await incidentStatus(id, 'identified', 'leaked client', options()), 0);
    assert.equal(await incidentResolve(id, { cause: 'a leaked client', fix: 'fixed the leak' }, options()), 0);
    assert.equal(await incidentList(options()), 0);
    assert.match(read(), /SEV2  resolved/);
    assert.equal(await incidentTimeline(id, options()), 0);
    assert.match(read(), /investigating -> identified: leaked client/);
    assert.equal(await incidentSimilar('postgres pool exhausted again', options()), 0);
    assert.match(read(), /score/);
  });

  it('refuses bad input with exit 1', async (t) => {
    output(t);
    assert.equal(await incidentOpen('x', { severity: 'SEV9' }, options()), 1);
    assert.equal(await incidentOpen('x', { service: 'not a service' }, options()), 1);
    assert.equal(await incidentStatus('inc-20261224-aaaaaa', 'resolved', undefined, options()), 1);
    assert.equal(await incidentStatus('inc-20261224-aaaaaa', 'done', undefined, options()), 1);
    assert.equal(await incidentShow('../x', options()), 1);
  });

  it('writes an offline postmortem with an empty Lessons learned', async (t) => {
    const read = output(t);
    await incidentOpen('API down', { severity: 'SEV1', service: 'api' }, options());
    const id = lastId(read());
    const out = path.join(workspace, 'pm.md');
    assert.equal(await incidentPostmortem(id, { offline: true, out }, options()), 0);
    const md = fs.readFileSync(out, 'utf8');
    assert.ok(md.trimEnd().endsWith('## Lessons learned'));
  });

  it('shows an update and sends nothing unless the person says yes', async (t) => {
    const read = output(t);
    const posts: string[] = [];
    const poster = async (_url: string, body: string) => {
      posts.push(body);
      return { ok: true, status: 200 };
    };
    await incidentOpen('API errors', { service: 'api' }, options());
    const id = lastId(read());
    assert.equal(await incidentUpdate(id, 'investigating', {}, options()), 0);
    assert.match(read(), /We are investigating issues with api/);
    assert.equal(await incidentUpdate(id, 'investigating', { send: 'webhook' }, options({ poster })), 1, 'no webhook configured');
    const questions: string[] = [];
    const no = options({ poster, confirm: async (q: string) => { questions.push(q); return false; } }, 'https://status-hook.example/in');
    assert.equal(await incidentUpdate(id, 'identified', { send: 'webhook' }, no), 1);
    assert.equal(posts.length, 0);
    assert.equal(questions.length, 1);
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await incidentUpdate(id, 'identified', { send: 'webhook' }, options({ poster }, 'https://status-hook.example/in')), 1);
    } finally {
      setPromptTerminal();
    }
    assert.equal(posts.length, 0, 'no answer sends nothing');
    const yes = options({ poster, confirm: async () => true }, 'https://status-hook.example/in');
    assert.equal(await incidentUpdate(id, 'identified', { send: 'webhook' }, yes), 0);
    assert.equal(posts.length, 1);
    assert.ok(read().includes(JSON.parse(posts[0] ?? '{}').text), 'what was sent was printed first');
  });

  it('builds the status page without the internal hostname', async (t) => {
    const read = output(t);
    await incidentOpen('db-07.corp.internal refuses connections', { severity: 'SEV1', service: 'api', publicTitle: 'API down (db-07.corp.internal)' }, options());
    assert.equal(await statusPageBuild(options()), 0);
    assert.match(read(), /1 services, 1 incidents/);
    const dir = path.join(workspace, '.vigyl', 'status-page');
    for (const name of ['index.html', 'status.json']) {
      assert.ok(!fs.readFileSync(path.join(dir, name), 'utf8').includes('db-07.corp.internal'), name);
    }
  });
});
