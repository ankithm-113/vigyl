import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentStateTracker, DONE_FLASH_MS, IDLE_AGENT_STATE, type AgentState } from './agent-state';

function recorder(tracker: AgentStateTracker) {
  const seen: AgentState[] = [];
  tracker.on('change', (state) => seen.push({ ...state }));
  return seen;
}

describe('AgentStateTracker', () => {
  it('starts with every agent idle', () => {
    assert.deepEqual(new AgentStateTracker().state, IDLE_AGENT_STATE);
  });

  it('emits a change only when something changed', () => {
    const tracker = new AgentStateTracker();
    const seen = recorder(tracker);
    tracker.set({ supervisor: 'parsing' });
    tracker.set({ supervisor: 'parsing' });
    tracker.set({});
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.supervisor, 'parsing');
  });

  it('hands out copies, so state cannot be changed from outside', () => {
    const tracker = new AgentStateTracker();
    const state = tracker.state as AgentState;
    state.supervisor = 'routing';
    assert.equal(tracker.state.supervisor, 'idle');
  });

  it('tracks synchronous work and resets to idle after', () => {
    const tracker = new AgentStateTracker();
    const seen = recorder(tracker);
    const value = tracker.track('monitor', 'classifying', () => {
      assert.equal(tracker.state.monitor, 'classifying');
      return 42;
    });
    assert.equal(value, 42);
    assert.deepEqual(seen.map((s) => s.monitor), ['classifying', 'idle']);
  });

  it('resets to idle when synchronous work throws', () => {
    const tracker = new AgentStateTracker();
    assert.throws(() => tracker.track('supervisor', 'parsing', () => { throw new Error('boom'); }), /boom/);
    assert.equal(tracker.state.supervisor, 'idle');
  });

  it('tracks async work and resets when it resolves or rejects', async () => {
    const tracker = new AgentStateTracker();
    const running = tracker.track('machinePeer', 'executing', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return 'ok';
    });
    assert.equal(tracker.state.machinePeer, 'executing');
    assert.equal(await running, 'ok');
    assert.equal(tracker.state.machinePeer, 'idle');

    await assert.rejects(
      tracker.track('machinePeer', 'healing', async () => {
        throw new Error('patch failed');
      }),
      /patch failed/,
    );
    assert.equal(tracker.state.machinePeer, 'idle');
  });

  it('shows MCP Guy as done briefly after a successful call, then idle', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = new AgentStateTracker();
    const seen = recorder(tracker);
    await tracker.track('mcpGuy', 'calling', async () => 'rows');
    assert.equal(tracker.state.mcpGuy, 'done');
    t.mock.timers.tick(DONE_FLASH_MS);
    assert.equal(tracker.state.mcpGuy, 'idle');
    assert.deepEqual(seen.map((s) => s.mcpGuy), ['calling', 'done', 'idle']);
  });

  it('goes straight back to idle when an MCP call fails', async () => {
    const tracker = new AgentStateTracker();
    await assert.rejects(tracker.track('mcpGuy', 'calling', async () => { throw new Error('server gone'); }));
    assert.equal(tracker.state.mcpGuy, 'idle');
  });

  it('a new MCP call cancels the previous done flash', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = new AgentStateTracker();
    await tracker.track('mcpGuy', 'calling', async () => 1);
    const second = tracker.track('mcpGuy', 'calling', () => new Promise((resolve) => setTimeout(resolve, DONE_FLASH_MS * 2)));
    t.mock.timers.tick(DONE_FLASH_MS);
    assert.equal(tracker.state.mcpGuy, 'calling', 'the old timer must not idle a call in progress');
    t.mock.timers.tick(DONE_FLASH_MS);
    await second;
    assert.equal(tracker.state.mcpGuy, 'done');
  });

  it('dispose cancels the done timer and stops emitting', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = new AgentStateTracker();
    const seen = recorder(tracker);
    await tracker.track('mcpGuy', 'calling', async () => 1);
    const before = seen.length;
    tracker.dispose();
    t.mock.timers.tick(DONE_FLASH_MS * 2);
    tracker.set({ supervisor: 'parsing' });
    assert.equal(seen.length, before);
    assert.deepEqual(tracker.state, IDLE_AGENT_STATE);
  });
});

describe('overlapping work (Codex review: concurrent Telegram and WebSocket commands)', () => {
  const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

  it('stays active until the LAST overlapping operation ends', async () => {
    const tracker = new AgentStateTracker();
    const slow = tracker.track('supervisor', 'parsing', () => later(40, 'a'));
    const fast = tracker.track('supervisor', 'parsing', () => later(5, 'b'));
    await fast;
    assert.equal(tracker.state.supervisor, 'parsing', 'one parse is still running');
    await slow;
    assert.equal(tracker.state.supervisor, 'idle');
  });

  it('shows the newest unfinished operation, and falls back to the older one', async () => {
    const tracker = new AgentStateTracker();
    const parse = tracker.track('supervisor', 'parsing', () => later(40, 'a'));
    const route = tracker.track('supervisor', 'routing', () => later(5, 'b'));
    assert.equal(tracker.state.supervisor, 'routing');
    await route;
    assert.equal(tracker.state.supervisor, 'parsing');
    await parse;
    assert.equal(tracker.state.supervisor, 'idle');
  });

  it('a release ends only its own activity, and only once', () => {
    const tracker = new AgentStateTracker();
    const first = tracker.begin('monitor', 'watching');
    const second = tracker.begin('monitor', 'watching');
    first();
    first();
    assert.equal(tracker.state.monitor, 'watching');
    second();
    assert.equal(tracker.state.monitor, 'idle');
  });

  it('overlapping MCP calls show done once, after the last one, with a single timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = new AgentStateTracker();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const a = tracker.track('mcpGuy', 'calling', () => new Promise<void>((resolve) => { releaseA = resolve; }));
    const b = tracker.track('mcpGuy', 'calling', () => new Promise<void>((resolve) => { releaseB = resolve; }));
    releaseA();
    await a;
    assert.equal(tracker.state.mcpGuy, 'calling', 'B is still calling');
    t.mock.timers.tick(DONE_FLASH_MS * 2);
    assert.equal(tracker.state.mcpGuy, 'calling', 'no stray timer idles a call in progress');
    releaseB();
    await b;
    assert.equal(tracker.state.mcpGuy, 'done');
    t.mock.timers.tick(DONE_FLASH_MS);
    assert.equal(tracker.state.mcpGuy, 'idle');
  });

  it('a result the caller marks unsuccessful goes straight to idle, not done', async () => {
    const tracker = new AgentStateTracker();
    await tracker.track('mcpGuy', 'calling', async () => ({ isError: true }), { succeeded: (r) => r.isError !== true });
    assert.equal(tracker.state.mcpGuy, 'idle');
  });

  it('work finishing after reset changes nothing and starts no timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = new AgentStateTracker();
    let finish!: () => void;
    const call = tracker.track('mcpGuy', 'calling', () => new Promise<void>((resolve) => { finish = resolve; }));
    const machine = tracker.begin('machinePeer', 'executing');
    tracker.reset();
    assert.deepEqual(tracker.state, IDLE_AGENT_STATE);
    const seen = recorder(tracker);
    finish();
    await call;
    machine();
    t.mock.timers.tick(DONE_FLASH_MS * 2);
    assert.deepEqual(seen, [], 'late completions are no-ops');
    assert.deepEqual(tracker.state, IDLE_AGENT_STATE);
  });

  it('a listener that throws cannot break the work or leave the agent active', async () => {
    const tracker = new AgentStateTracker();
    tracker.on('change', () => { throw new Error('socket exploded'); });
    const value = await tracker.track('machinePeer', 'executing', async () => 7);
    assert.equal(value, 7);
    assert.equal(tracker.state.machinePeer, 'idle');
  });
});
