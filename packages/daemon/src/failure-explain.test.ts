import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { IDLE_AGENT_STATE } from './agent-state';
import { ApiKeyStore, type ApiScope } from './api-keys';
import { ApiServer } from './api-server';
import { explainFailure, lastLines, parseFailureExplainBody, type FailureExplainRequest } from './failure-explain';
import type { LlmProvider } from './llm';
import { SecurityLayer } from './security';
import { FENCE_OPEN } from './supervisor';

const NL = String.fromCharCode(10);

describe('the explain request body', () => {
  it('accepts a shell failure and selected text', () => {
    assert.deepEqual(parseFailureExplainBody({ command: 'npm test', exit_code: 1, client: 'zsh' }), { command: 'npm test', exitCode: 1, client: 'zsh' });
    assert.deepEqual(parseFailureExplainBody({ text: 'Error: boom', source: 'https://ci.example.com/run/1', client: 'browser' }), {
      text: 'Error: boom',
      source: 'https://ci.example.com/run/1',
      client: 'browser',
    });
  });

  it('refuses unknown fields, sources with a query string or credentials, and an empty request', () => {
    assert.ok('error' in parseFailureExplainBody({ command: 'x', approved: true }));
    assert.ok('error' in parseFailureExplainBody({ text: 'x', source: 'https://ci.example.com/run?token=abc' }));
    assert.ok('error' in parseFailureExplainBody({ text: 'x', source: 'https://ci.example.com/run#frag' }));
    assert.ok('error' in parseFailureExplainBody({ text: 'x', source: 'https://u:p@ci.example.com/' }));
    assert.ok('error' in parseFailureExplainBody({ text: 'x', source: 'file:///etc/passwd' }));
    assert.ok('error' in parseFailureExplainBody({ exit_code: 1 }));
    assert.ok('error' in parseFailureExplainBody({ command: 'x', exit_code: 999 }));
    assert.ok('error' in parseFailureExplainBody({ command: 'x', client: 'curl' }));
  });

  it('keeps only the last lines of output', () => {
    const many = Array.from({ length: 120 }, (_, i) => 'line ' + i).join(NL);
    const kept = lastLines(many);
    assert.equal(kept.split(NL).length, 50);
    assert.ok(kept.endsWith('line 119'));
  });
});

function fakeProvider(seen: string[]): LlmProvider {
  return {
    structured: async (req: { user: string }) => {
      seen.push(req.user);
      return { parsed: { summary: 'The test runner could not find a module.', likely_cause: 'A missing dependency.', suggestions: ['Run npm install', 'Check package.json'] } };
    },
  } as unknown as LlmProvider;
}

describe('explainFailure', () => {
  it('fences the request as data, runs nothing, and labels the model text', async () => {
    const seen: string[] = [];
    const request: FailureExplainRequest = { command: 'npm test', exitCode: 1, output: "Error: Cannot find module 'left-pad'" };
    const answer = await explainFailure(request, { provider: fakeProvider(seen), security: new SecurityLayer(os.tmpdir()), triggers: [] });
    assert.equal(seen.length, 1);
    assert.ok((seen[0] as string).includes(FENCE_OPEN));
    assert.match(answer.text, /Explanation [(]from the model; suggestions only[)]/);
    assert.match(answer.text, /Nothing was run[.]/);
    assert.match(answer.text, /- Run npm install/);
    assert.equal(answer.modelUsed, true);
  });

  it('still answers with the classification when there is no model', async () => {
    const answer = await explainFailure({ command: 'make', exitCode: 2 });
    assert.match(answer.text, /unavailable: no model is available/);
    assert.match(answer.text, /output capture is off/);
    assert.equal(answer.modelUsed, false);
  });
});

describe('POST /v1/commands/explain', () => {
  let workspace: string;
  let server: ApiServer | undefined;
  let base = '';
  const asked: FailureExplainRequest[] = [];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-explain-api-'));
    asked.length = 0;
  });
  afterEach(async () => {
    await server?.stop();
    server = undefined;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  async function start(withExplain = true): Promise<void> {
    server = new ApiServer({
      daemon: { handleCommand: async () => { throw new Error('must not run a command'); } },
      workspaceRoot: workspace,
      status: () => ({ version: '1', busy: false, pendingApprovals: 0, plan: 'free', agents: IDLE_AGENT_STATE }),
      metrics: async () => ({ status: 'unavailable', reason: 'not_configured', message: 'no' }) as never,
      port: 0,
      ...(withExplain
        ? { explain: async (request: FailureExplainRequest) => { asked.push(request); return { text: 'It failed because X.', failureType: 'unknown' }; } }
        : {}),
    });
    const port = await server.start();
    base = 'http://127.0.0.1:' + port;
  }

  function key(scopes: ApiScope[]): string {
    return new ApiKeyStore(workspace).create({ name: 'test ' + scopes.join(','), scopes }).key;
  }

  async function post(apiKey: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(base + '/v1/commands/explain', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it('answers a commands:read key and runs nothing', async () => {
    await start();
    const answer = await post(key(['commands:read']), { command: 'npm test', exit_code: 1, client: 'zsh' });
    assert.equal(answer.status, 200);
    assert.equal(answer.json['explanation'], 'It failed because X.');
    assert.equal(answer.json['ran'], false);
    assert.deepEqual(asked, [{ command: 'npm test', exitCode: 1, client: 'zsh' }]);
  });

  it('refuses a key without commands:read, a bad body, and GET', async () => {
    await start();
    assert.equal((await post(key(['commands:run']), { command: 'x' })).status, 403);
    assert.equal((await post(key(['status:read']), { command: 'x' })).status, 403);
    const readKey = key(['commands:read']);
    assert.equal((await post(readKey, { command: 'x', approve: true })).status, 400);
    assert.equal((await post(readKey, { text: 'x', source: 'https://a.example/?q=1' })).status, 400);
    const get = await fetch(base + '/v1/commands/explain', { headers: { Authorization: 'Bearer ' + readKey } });
    assert.equal(get.status, 405);
    assert.equal(asked.length, 0);
  });

  it('answers 503 when the daemon has no explainer', async () => {
    await start(false);
    assert.equal((await post(key(['commands:read']), { command: 'x' })).status, 503);
  });
});
