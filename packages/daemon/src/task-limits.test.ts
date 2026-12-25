import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';

import { LimitExceededError, assertWithinLimits, limitHit, limitedProvider, runTask, type LimitHit } from './task-limits';
import { LimitsConfigSchema, limitsFor, type TaskLimitValues } from './safe-config';
import type { LlmProvider, StructuredRequest } from './llm';
import { SelfHealingLoop } from './self-heal';
import type { Executor } from './executor';
import type { Supervisor } from './supervisor';
import { runRunbook, type Runbook, type RunbookRunDeps } from './runbooks';
import { runWorkflow, type Workflow, type WorkflowRunDeps } from './workflows';
import { SecurityLayer } from './security';
import { BUILD_FAILURE, FakeExecutor, baseConfig } from './safe-fixtures.helper.test';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-limits-')));
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'const broken = foo;');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const LIMITS: TaskLimitValues = { retries: 3, modelCalls: 3, tokens: 1_000_000, wallMs: 60_000, usd: 100 };

/** A provider that answers every call with `tokens` tokens. */
function provider(tokens: number): LlmProvider & { calls: number } {
  const out = {
    name: 'anthropic' as const,
    model: 'claude-sonnet-4-5',
    calls: 0,
    async structured<S extends z.ZodType>(_req: StructuredRequest<S>) {
      out.calls++;
      return { parsed: { ok: true } as never, stopReason: 'end_turn', totalTokens: tokens };
    },
  };
  return out;
}

const REQ = { schemaName: 'x', schema: z.object({}), system: '', user: '', maxTokens: 10, timeoutMs: 1000, what: 'answer' } as StructuredRequest<z.ZodType>;

describe('limits config', () => {
  it('has the sensible defaults and keeps retries at most 3', () => {
    const limits = limitsFor(undefined, 'command');
    assert.deepEqual(limits, { retries: 3, modelCalls: 20, tokens: 200_000, wallMs: 15 * 60_000, usd: 1 });
    assert.equal(LimitsConfigSchema.safeParse({ retries: 5 }).success, false);
    const heal = limitsFor(LimitsConfigSchema.parse({ per_kind: { heal: { model_calls: 5 } } }), 'heal');
    assert.equal(heal.modelCalls, 5);
    assert.equal(heal.tokens, 200_000);
  });
});

describe('caps on model calls, tokens, money and time', () => {
  it('model calls: the call past the cap is refused, and the person is told once', async () => {
    const inner = provider(10);
    const llm = limitedProvider(inner);
    const told: LimitHit[] = [];
    await runTask('command', 'test', LIMITS, async () => {
      for (let i = 0; i < 3; i++) await llm.structured(REQ);
      await assert.rejects(llm.structured(REQ), LimitExceededError);
      await assert.rejects(llm.structured(REQ), LimitExceededError);
    }, { notify: (_task, hit) => told.push(hit) });
    assert.equal(inner.calls, 3);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.limit, 'model_calls');
  });

  it('tokens: the call that crosses runs, nothing after it does', async () => {
    const inner = provider(600);
    const llm = limitedProvider(inner);
    await runTask('heal', 'test', { ...LIMITS, modelCalls: 100, tokens: 1000 }, async (task) => {
      await llm.structured(REQ);
      await llm.structured(REQ);
      assert.equal(task.hit?.limit, 'tokens');
      await assert.rejects(llm.structured(REQ), LimitExceededError);
    });
    assert.equal(inner.calls, 2);
  });

  it('estimated dollars', async () => {
    const inner = provider(500_000);
    const llm = limitedProvider(inner);
    await runTask('investigation', 'test', { ...LIMITS, modelCalls: 100, tokens: 100_000_000, usd: 0.5 }, async (task) => {
      await llm.structured(REQ);
      await assert.rejects(llm.structured(REQ), LimitExceededError);
      assert.equal(task.hit?.limit, 'usd');
    });
  });

  it('wall time, with a clock', async () => {
    let now = 0;
    const llm = limitedProvider(provider(1));
    await runTask('workflow', 'test', { ...LIMITS, wallMs: 1000 }, async () => {
      await llm.structured(REQ);
      now = 2000;
      assert.equal(limitHit()?.limit, 'minutes');
      assert.throws(() => assertWithinLimits(), LimitExceededError);
      await assert.rejects(llm.structured(REQ), LimitExceededError);
    }, { now: () => now });
  });

  it('a nested task counts against the one around it too', async () => {
    const llm = limitedProvider(provider(1));
    await runTask('workflow', 'outer', { ...LIMITS, modelCalls: 2 }, async (outer) => {
      await runTask('command', 'inner', { ...LIMITS, modelCalls: 50 }, async () => {
        await llm.structured(REQ);
        await llm.structured(REQ);
        await assert.rejects(llm.structured(REQ), LimitExceededError);
      });
      assert.equal(outer.hit?.limit, 'model_calls');
    });
  });

  it('outside any task nothing is counted or refused', async () => {
    const inner = provider(1_000_000_000);
    const llm = limitedProvider(inner);
    await llm.structured(REQ);
    await llm.structured(REQ);
    assert.equal(inner.calls, 2);
  });

  it('wrapping twice does not count twice', async () => {
    const llm = limitedProvider(limitedProvider(provider(1)));
    await runTask('command', 'x', { ...LIMITS, modelCalls: 1 }, async (task) => {
      await llm.structured(REQ);
      assert.equal(task.usage.modelCalls, 1);
    });
  });
});

describe('each kind of task stops cleanly at a cap', () => {
  it('heal: the loop stops with limit_reached and never asks again', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    executor.enqueue(2, 'src/app.ts(2,1): error TS2322: other.');
    executor.enqueue(2, 'src/app.ts(3,1): error TS2322: third.');
    let asks = 0;
    const supervisor = {
      async generatePatch() {
        asks++;
        // As if each patch request used a model call.
        await limitedProvider(provider(1)).structured(REQ);
        return { filePath: 'src/app.ts', contents: 'try ' + asks, explanation: 'x' };
      },
    };
    const loop = new SelfHealingLoop(executor as unknown as Executor, supervisor as unknown as Supervisor, baseConfig(workspace));
    const result = await runTask('heal', 'npm run build', { ...LIMITS, modelCalls: 1 }, () => loop.runWithHealing('npm run build', () => undefined));
    assert.equal(result.success, false);
    assert.equal(result.stoppedBecause, 'limit_reached');
    assert.equal(result.limit?.limit, 'model_calls');
    assert.equal(asks, 1);
  });

  it('runbook: no further step runs once the time is up', async () => {
    let now = 0;
    const ran: string[] = [];
    const runbook = {
      id: 'rb', title: 'rb', triggers: [],
      steps: [
        { n: 1, line: 1, tag: 'read', text: 'one', action: { kind: 'shell', command: 'echo one' } },
        { n: 2, line: 2, tag: 'read', text: 'two', action: { kind: 'shell', command: 'echo two' } },
      ],
    } as unknown as Runbook;
    const deps = {
      findTool: () => undefined, triggers: [], security: new SecurityLayer(workspace),
      runShell: async (command: string) => {
        ran.push(command);
        now = 5000;
        return { exitCode: 0, output: '' };
      },
      callTool: async () => ({ isError: false, text: '' }),
      requestApproval: async () => 'denied' as const,
      audit: () => undefined,
      actor: 'test',
    } as RunbookRunDeps;
    const result = await runTask('runbook', 'rb', { ...LIMITS, wallMs: 1000 }, () => runRunbook(runbook, deps), { now: () => now });
    assert.equal(result.status, 'failed');
    assert.deepEqual(ran, ['echo one']);
    assert.match(result.steps[1]?.output ?? '', /time limit/);
  });

  it('workflow: no further step runs once the budget is spent', async () => {
    const calls: string[] = [];
    const workflow = {
      name: 'wf', trigger: { kind: 'manual' },
      steps: [
        { index: 0, run: 'tool:a', action: { kind: 'tool', name: 'a', args: {} } },
        { index: 1, run: 'tool:b', action: { kind: 'tool', name: 'b', args: {} } },
      ],
    } as unknown as Workflow;
    const tool = (name: string) => ({ name, serverId: 's', description: '', inputSchema: {}, readOnly: true, destructive: false });
    const deps = {
      findTool: tool, triggers: [], security: new SecurityLayer(workspace), loadRunbook: () => undefined,
      runShell: async () => ({ exitCode: 0, output: '' }),
      callTool: async (c: { tool: string }) => {
        calls.push(c.tool);
        await limitedProvider(provider(5000)).structured(REQ);
        return { isError: false, text: 'ok' };
      },
      notifySlack: async () => true, notifyApp: () => undefined,
      requestApproval: async () => 'denied' as const,
      audit: () => undefined, actor: 'test', runId: 'r-1', sleep: async () => undefined,
    } as unknown as WorkflowRunDeps;
    const result = await runTask('workflow', 'wf', { ...LIMITS, tokens: 1000 }, () => runWorkflow(workflow, deps));
    assert.equal(result.status, 'refused');
    assert.deepEqual(calls, ['a']);
    assert.match(result.results[1]?.output ?? '', /token limit/);
  });

  it('command and investigation: every model call after the cap is refused', async () => {
    for (const kind of ['command', 'investigation'] as const) {
      const inner = provider(1);
      const llm = limitedProvider(inner);
      await runTask(kind, kind, { ...LIMITS, modelCalls: 1 }, async () => {
        await llm.structured(REQ);
        await assert.rejects(llm.structured(REQ), (err: unknown) => err instanceof LimitExceededError && err.message.includes(kind));
      });
      assert.equal(inner.calls, 1);
    }
  });
});
