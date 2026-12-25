/**
 * Part 3 feature 126: vigyl-mcp-self can never approve. The checks are
 * structural (no tool that approves, no request that could) and behavioural
 * (approval_required is reported as waiting for a person).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TOOL_RISKS,
  WAITING_FOR_A_PERSON,
  apiBase,
  commandOutcome,
  createSelfApi,
  registerSelfTools,
  requestProblem,
  type SelfApi,
  type SelfRequest,
} from './index';

type Handler = (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function register(api: SelfApi): Map<string, { config: { description: string; inputSchema: Record<string, unknown> }; handler: Handler }> {
  const tools = new Map<string, { config: { description: string; inputSchema: Record<string, unknown> }; handler: Handler }>();
  registerSelfTools({ registerTool: (name: string, config: never, handler: Handler) => tools.set(name, { config, handler }) } as never, api);
  return tools;
}

function recording(answer: { status: number; body: Record<string, unknown> }): { api: SelfApi; sent: SelfRequest[] } {
  const sent: SelfRequest[] = [];
  return { sent, api: async (request) => { sent.push(request); return answer; } };
}

describe('vigyl-mcp-self (feature 126)', () => {
  it('has no tool that approves, denies or takes an approval id', () => {
    const tools = register(recording({ status: 200, body: {} }).api);
    assert.deepEqual([...tools.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of tools) {
      assert.ok(!/approv|deny|confirm|grant/i.test(name), name);
      assert.ok(!Object.keys(tool.config.inputSchema).some((key) => /approv/i.test(key)), name + ' takes an approval id');
    }
    assert.equal(TOOL_RISKS['vigyl_run_request'], 'write');
    assert.equal(TOOL_RISKS['vigyl_run_runbook'], 'write');
  });

  it('approval_required comes back as waiting for a person, never as done', async () => {
    const { api } = recording({ status: 202, body: { id: 'cmd_abcdefghijklmnop', status: 'approval_required', approval: { description: 'restart api', reasons: ['not read-only'] } } });
    const tools = register(api);
    for (const name of ['vigyl_run_request', 'vigyl_run_runbook']) {
      const result = await tools.get(name)!.handler(name === 'vigyl_run_request' ? { request: 'restart the api' } : { id: 'restart-api' });
      const text = result.content[0]!.text;
      assert.ok(text.includes('waiting_for_a_person'), text);
      assert.ok(text.includes(WAITING_FOR_A_PERSON));
      assert.ok(!/"status": "(completed|approved|finished)"/.test(text));
    }
    const plain = commandOutcome('x', { status: 202, body: { status: 'approval_required' } });
    assert.ok(plain.content[0]!.text.includes('cannot approve'));
  });

  it('sends only status, a poll, or { command } with fixed or checked text', async () => {
    const { api, sent } = recording({ status: 200, body: { status: 'completed' } });
    const tools = register(api);
    await tools.get('vigyl_status')!.handler({});
    await tools.get('vigyl_list_runbooks')!.handler({});
    await tools.get('vigyl_runbook_dry_run')!.handler({ id: 'restart-api' });
    await tools.get('vigyl_run_runbook')!.handler({ id: 'restart-api' });
    await tools.get('vigyl_incidents')!.handler({});
    await tools.get('vigyl_check_request')!.handler({ id: 'cmd_abcdefghijklmnop' });
    await tools.get('vigyl_run_request')!.handler({ request: 'why is checkout slow' });
    assert.deepEqual(sent, [
      { method: 'GET', path: '/v1/status' },
      { method: 'POST', path: '/v1/commands', command: '/runbook list' },
      { method: 'POST', path: '/v1/commands', command: '/runbook run restart-api --dry-run' },
      { method: 'POST', path: '/v1/commands', command: '/runbook run restart-api' },
      { method: 'POST', path: '/v1/commands', command: '/incident list' },
      { method: 'GET', path: '/v1/commands/cmd_abcdefghijklmnop' },
      { method: 'POST', path: '/v1/commands', command: 'why is checkout slow' },
    ]);
  });

  it('refuses slash commands and smuggled runbook ids before anything is sent', async () => {
    const { api, sent } = recording({ status: 200, body: {} });
    const tools = register(api);
    for (const request of ['/approve appr_1', '  /deny x', '/grant prod 1h', 'two' + String.fromCharCode(10) + 'lines']) {
      const result = await tools.get('vigyl_run_request')!.handler({ request });
      assert.equal(result.isError, true, request);
    }
    for (const id of ['restart-api --dry-run', 'x; rm -rf /', '../x', 'A']) {
      assert.equal((await tools.get('vigyl_run_runbook')!.handler({ id })).isError, true, id);
    }
    assert.equal((await tools.get('vigyl_check_request')!.handler({ id: '../../v1/status' })).isError, true);
    assert.deepEqual(sent, []);
    assert.equal(requestProblem('restart the api'), undefined);
  });

  it('the HTTP client sends exactly { command }, only to https or loopback', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = createSelfApi({ VIGYL_API_KEY: 'self-test-key-value' }, fetcher);
    await api({ method: 'POST', path: '/v1/commands', command: 'status please' });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:8475/v1/commands');
    assert.equal(seen[0]?.init.body, JSON.stringify({ command: 'status please' }));
    assert.equal((seen[0]?.init.headers as Record<string, string>)['Authorization'], 'Bearer self-test-key-value');
    assert.throws(() => apiBase('http://vigyl.example:8475'), /https/);
    assert.throws(() => apiBase('https://user:pw@vigyl.example'), /user name/);
    assert.equal(apiBase('https://vigyl.example').protocol, 'https:');
    assert.throws(() => createSelfApi({}, fetcher), /VIGYL_API_KEY/);
  });
});
