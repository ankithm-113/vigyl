/**
 * Part 3 feature 122: progress of long MCP calls reaches the app's
 * agent_state, a reconnecting device sees what is still running, and a call
 * that keeps reporting is not cut off by the silence deadline.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { AgentStateTracker } from './agent-state';
import { McpHub, type McpCallOptions, type McpClientLike } from './mcp-guy';
import { McpProgressBoard, cleanProgressMessage, type McpProgressEntry } from './mcp-progress';
import { agentStateEvent } from './ws-server';

const NL = String.fromCharCode(10);

function deployClient(script: (options: McpCallOptions | undefined) => Promise<unknown>): McpClientLike {
  return {
    listTools: async () => ({ tools: [{ name: 'deploy_app', annotations: { readOnlyHint: false } }, { name: 'quick_read', annotations: { readOnlyHint: true } }] }),
    callTool: async (_request, _schema, options) => script(options),
    close: async () => undefined,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('MCP progress (feature 122)', () => {
  it('the board lists running calls, keeps the last progress, and forgets a call when it ends', () => {
    const seen: McpProgressEntry[][] = [];
    const board = new McpProgressBoard((entries) => seen.push([...entries]), () => Date.parse('2026-12-25T00:00:00Z'));
    const handle = board.begin('deploy_app', 'railway');
    assert.equal(board.list().length, 1);
    handle.update({ progress: 3, total: 10, message: 'building' + NL + 'image' });
    assert.deepEqual(board.list()[0], { id: 'call-1', tool: 'deploy_app', server: 'railway', startedAt: '2026-12-25T00:00:00.000Z', progress: 3, total: 10, message: 'building image' });
    handle.update({ progress: Number.NaN });
    assert.equal(board.list()[0]?.progress, 3, 'a bad notice changes nothing');
    handle.end();
    handle.end();
    assert.equal(board.list().length, 0);
    assert.ok(seen.length >= 3);
    assert.equal(seen[seen.length - 1]?.length, 0);
  });

  it('cleans a server message for a phone screen', () => {
    assert.equal(cleanProgressMessage('  a' + String.fromCharCode(7) + 'b  '), 'a b');
    assert.equal(cleanProgressMessage(''), undefined);
    assert.equal(cleanProgressMessage(42), undefined);
    assert.equal((cleanProgressMessage('x'.repeat(500)) ?? '').length, 160);
  });

  it('progress notices reach the agent state, and a device that connects mid-call gets them', async () => {
    const tracker = new AgentStateTracker();
    const events: unknown[] = [];
    tracker.on('change', (state) => events.push(agentStateEvent(state, tracker.mcpProgress)));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hub = new McpHub([{ name: 'railway', command: 'x' }], {
      factory: async () =>
        deployClient(async (options) => {
          options?.onprogress?.({ progress: 1, total: 4, message: 'uploading' });
          options?.onprogress?.({ progress: 2, total: 4, message: 'building' });
          await gate;
          return { content: [{ type: 'text', text: 'deployed' }] };
        }),
    });
    hub.attachAgentState(tracker);
    await hub.init();
    const running = hub.callTool('deploy_app', {});
    await wait(5);
    // What a reconnecting phone is sent right after hello:
    const snapshot = agentStateEvent(tracker.state, tracker.mcpProgress);
    assert.equal(snapshot.payload.mcpGuy, 'calling');
    assert.equal(snapshot.payload.mcpProgress?.length, 1);
    assert.equal(snapshot.payload.mcpProgress?.[0]?.progress, 2);
    assert.equal(snapshot.payload.mcpProgress?.[0]?.message, 'building');
    assert.equal(hub.runningCalls()[0]?.tool, 'deploy_app');
    release();
    const result = await running;
    assert.equal(result.content[0]?.text, 'deployed');
    assert.equal(hub.runningCalls().length, 0);
    const last = agentStateEvent(tracker.state, tracker.mcpProgress);
    assert.equal(last.payload.mcpProgress, undefined, 'nothing running: the field is left out for older apps');
    assert.ok(events.length >= 3);
    tracker.dispose();
    await hub.close();
  });

  it('a call that keeps reporting outlives the silence deadline; one that goes quiet does not', async () => {
    const hub = new McpHub([{ name: 'svc', command: 'x' }], {
      timeoutMs: 60,
      factory: async () =>
        deployClient(async (options) => {
          for (let i = 1; i <= 6; i += 1) {
            await wait(25);
            options?.onprogress?.({ progress: i, total: 6 });
          }
          return { content: [{ type: 'text', text: 'done after ~150ms' }] };
        }),
    });
    await hub.init();
    const result = await hub.callTool('deploy_app', {});
    assert.equal(result.content[0]?.text, 'done after ~150ms');
    await hub.close();

    const quiet = new McpHub([{ name: 'svc', command: 'x' }], {
      timeoutMs: 40,
      factory: async () => deployClient(async () => wait(200).then(() => ({ content: [] }))),
    });
    await quiet.init();
    await assert.rejects(quiet.callTool('deploy_app', {}), /did not answer within 40ms/);
    assert.equal(quiet.runningCalls().length, 0, 'a timed-out call is not left on the board');
    await quiet.close();
  });

  it('the hub asks the SDK for progress and a reset timeout on every call', async () => {
    let options: McpCallOptions | undefined;
    const hub = new McpHub([{ name: 'svc', command: 'x' }], {
      timeoutMs: 1000,
      factory: async () =>
        deployClient(async (given) => {
          options = given;
          return { content: [] };
        }),
    });
    await hub.init();
    await hub.callTool('quick_read', {});
    assert.equal(typeof options?.onprogress, 'function');
    assert.equal(options?.resetTimeoutOnProgress, true);
    assert.equal(options?.timeout, 1000);
    await hub.close();
  });
});
