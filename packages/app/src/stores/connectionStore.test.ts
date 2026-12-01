import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_AGENTS, createConnectionStore, isAgentState, type ConnectionStatus } from './connectionStore';
import type { AgentState } from '../lib/wsClient';

const BUSY: AgentState = { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'idle' };

function connectedTo(id: string) {
  const store = createConnectionStore();
  store.getState().setWorkspace(id);
  const token = store.getState().beginConnection(id)!;
  store.getState().setStatus(token, 'connected');
  return { store, token };
}

describe('connectionStore', () => {
  it('starts idle with every agent idle', () => {
    const s = createConnectionStore().getState();
    assert.equal(s.workspaceId, null);
    assert.equal(s.status, 'idle');
    assert.equal(s.connected, false);
    assert.deepEqual(s.agentState, IDLE_AGENTS);
  });

  it('tracks status for the current connection, with connected derived from it', () => {
    const store = createConnectionStore();
    store.getState().setWorkspace('office');
    const token = store.getState().beginConnection('office')!;
    assert.equal(store.getState().status, 'connecting');
    for (const status of ['connected', 'reconnecting', 'unauthorized', 'idle'] as const) {
      store.getState().setStatus(token, status);
      assert.equal(store.getState().status, status);
      assert.equal(store.getState().connected, status === 'connected');
    }
  });

  it('only begins a connection for the active workspace', () => {
    const store = createConnectionStore();
    assert.equal(store.getState().beginConnection('office'), null);
    store.getState().setWorkspace('office');
    assert.equal(store.getState().beginConnection('home'), null);
    assert.equal(typeof store.getState().beginConnection('office'), 'number');
  });

  it('ignores status from a connection to a workspace that is no longer active', () => {
    const { store, token } = connectedTo('office');
    store.getState().setWorkspace('home');
    store.getState().setStatus(token, 'connected');
    assert.equal(store.getState().status, 'idle');
    assert.equal(store.getState().connected, false);
  });

  it('ignores a late callback from the first connection after switching office -> home -> office', () => {
    // Found in review: a workspace-id check alone lets this through.
    const store = createConnectionStore();
    store.getState().setWorkspace('office');
    const first = store.getState().beginConnection('office')!;
    store.getState().setStatus(first, 'connected');
    store.getState().setWorkspace('home');
    store.getState().setWorkspace('office');
    const second = store.getState().beginConnection('office')!;
    assert.notEqual(first, second);

    store.getState().setStatus(first, 'connected');
    store.getState().setAgentState(first, BUSY);
    assert.equal(store.getState().status, 'connecting');
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);

    store.getState().setStatus(second, 'connected');
    store.getState().setAgentState(second, BUSY);
    assert.deepEqual(store.getState().agentState, BUSY);
  });

  it('a new client for the same workspace (replaced host or secret) invalidates the old one', () => {
    const { store, token: old } = connectedTo('office');
    store.getState().setAgentState(old, BUSY);
    const replacement = store.getState().beginConnection('office')!;
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    assert.equal(store.getState().status, 'connecting');
    store.getState().setStatus(old, 'unauthorized');
    assert.equal(store.getState().status, 'connecting');
    store.getState().setStatus(replacement, 'connected');
    assert.equal(store.getState().connected, true);
  });

  it('applies agent state only while connected', () => {
    const store = createConnectionStore();
    store.getState().setWorkspace('office');
    const token = store.getState().beginConnection('office')!;
    store.getState().setAgentState(token, BUSY);
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    store.getState().setStatus(token, 'connected');
    store.getState().setAgentState(token, BUSY);
    assert.deepEqual(store.getState().agentState, BUSY);
  });

  it('drops the pipeline back to idle for every status except connected', () => {
    for (const status of ['idle', 'connecting', 'reconnecting', 'unauthorized'] as const) {
      const { store, token } = connectedTo('office');
      store.getState().setAgentState(token, BUSY);
      store.getState().setStatus(token, status);
      assert.deepEqual(store.getState().agentState, IDLE_AGENTS, status);
    }
  });

  it('shows a fresh pipeline after reconnecting from a busy one', () => {
    const { store, token } = connectedTo('office');
    store.getState().setAgentState(token, BUSY);
    store.getState().setStatus(token, 'reconnecting');
    store.getState().setStatus(token, 'connected');
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
  });

  it('ignores status values it does not know', () => {
    const { store, token } = connectedTo('office');
    store.getState().setStatus(token, 'exploding' as ConnectionStatus);
    assert.equal(store.getState().status, 'connected');
  });

  it('rejects agent states with unknown values and strips unknown fields', () => {
    const { store, token } = connectedTo('office');
    store.getState().setAgentState(token, { ...BUSY, monitor: 'dancing' } as unknown as AgentState);
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    store.getState().setAgentState(token, { ...BUSY, extra: '<script>' } as unknown as AgentState);
    assert.deepEqual(store.getState().agentState, BUSY);
    assert.equal('extra' in store.getState().agentState, false);
  });

  it('switching to the same workspace changes nothing', () => {
    const { store, token } = connectedTo('office');
    store.getState().setAgentState(token, BUSY);
    store.getState().setWorkspace('office');
    assert.equal(store.getState().status, 'connected');
    assert.deepEqual(store.getState().agentState, BUSY);
  });

  it('removing the last workspace clears the scope and refuses old updates', () => {
    const { store, token } = connectedTo('office');
    store.getState().setWorkspace(null);
    store.getState().setStatus(token, 'connected');
    const s = store.getState();
    assert.deepEqual([s.workspaceId, s.status, s.connected], [null, 'idle', false]);
    assert.equal(store.getState().beginConnection('office'), null);
  });

  it('reset clears everything and invalidates the current token', () => {
    const { store, token } = connectedTo('office');
    store.getState().setAgentState(token, BUSY);
    store.getState().reset();
    store.getState().setStatus(token, 'connected');
    const s = store.getState();
    assert.deepEqual([s.workspaceId, s.status, s.connected], [null, 'idle', false]);
    assert.deepEqual(s.agentState, IDLE_AGENTS);
  });

  it('never hands out the shared idle object, so it cannot be mutated through state', () => {
    const store = createConnectionStore();
    assert.notEqual(store.getState().agentState, IDLE_AGENTS);
    assert.ok(Object.isFrozen(IDLE_AGENTS));
  });
});

describe('isAgentState', () => {
  it('accepts exactly the guide states', () => {
    assert.equal(isAgentState(BUSY), true);
    assert.equal(isAgentState({ ...IDLE_AGENTS }), true);
    for (const bad of [null, 'idle', [], {}, { ...BUSY, mcpGuy: 'executing' }]) {
      assert.equal(isAgentState(bad), false, JSON.stringify(bad));
    }
  });
});

describe('daemon clock', () => {
  it('keeps the offset between the daemon clock and the phone clock, per connection', () => {
    const { store, token } = connectedTo('office');
    assert.equal(store.getState().clockOffsetMs, 0);
    store.getState().setServerTime(token, 1_000_000 + 90_000, 1_000_000);
    assert.equal(store.getState().clockOffsetMs, 90_000);
    assert.equal(store.getState().serverNow(1_000_000), 1_090_000);
  });

  it('ignores a server time from an older connection and resets on a new one', () => {
    const { store, token } = connectedTo('office');
    store.getState().setServerTime(token, 2_000, 1_000);
    const next = store.getState().beginConnection('office')!;
    assert.equal(store.getState().clockOffsetMs, 0);
    store.getState().setServerTime(token, 9_000, 1_000);
    assert.equal(store.getState().clockOffsetMs, 0);
    store.getState().setServerTime(next, 1_500, 1_000);
    assert.equal(store.getState().clockOffsetMs, 500);
  });

  it('refuses a server time that is not a finite number', () => {
    const { store, token } = connectedTo('office');
    store.getState().setServerTime(token, Number.NaN, 1_000);
    store.getState().setServerTime(token, Number.POSITIVE_INFINITY, 1_000);
    assert.equal(store.getState().clockOffsetMs, 0);
  });
});
