import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_AGENTS, createConnectionStore, isAgentState } from './connectionStore';
import type { AgentState } from '../lib/wsClient';

const BUSY: AgentState = { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'idle' };

function connectedTo(id: string) {
  const store = createConnectionStore();
  store.getState().setWorkspace(id);
  store.getState().setStatus(id, 'connected');
  return store;
}

describe('connectionStore', () => {
  it('starts idle with every agent idle', () => {
    const s = createConnectionStore().getState();
    assert.equal(s.workspaceId, null);
    assert.equal(s.status, 'idle');
    assert.equal(s.connected, false);
    assert.deepEqual(s.agentState, IDLE_AGENTS);
  });

  it('tracks status for the active workspace, with connected derived from it', () => {
    const store = createConnectionStore();
    store.getState().setWorkspace('office');
    for (const status of ['connecting', 'connected', 'reconnecting', 'unauthorized'] as const) {
      store.getState().setStatus('office', status);
      assert.equal(store.getState().status, status);
      assert.equal(store.getState().connected, status === 'connected');
    }
  });

  it('ignores status from a workspace that is no longer active', () => {
    const store = connectedTo('office');
    store.getState().setWorkspace('home');
    store.getState().setStatus('office', 'connected');
    assert.equal(store.getState().status, 'idle');
    assert.equal(store.getState().connected, false);
  });

  it('ignores a late agent_state from the previous workspace after a switch', () => {
    const store = connectedTo('office');
    store.getState().setAgentState('office', BUSY);
    store.getState().setWorkspace('home');
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    store.getState().setStatus('home', 'connected');
    store.getState().setAgentState('office', BUSY);
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
  });

  it('applies agent state only while connected', () => {
    const store = createConnectionStore();
    store.getState().setWorkspace('office');
    store.getState().setAgentState('office', BUSY);
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    store.getState().setStatus('office', 'connected');
    store.getState().setAgentState('office', BUSY);
    assert.deepEqual(store.getState().agentState, BUSY);
  });

  it('drops the pipeline back to idle when the connection is lost', () => {
    const store = connectedTo('office');
    store.getState().setAgentState('office', BUSY);
    store.getState().setStatus('office', 'reconnecting');
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
  });

  it('rejects agent states with unknown values and strips unknown fields', () => {
    const store = connectedTo('office');
    store.getState().setAgentState('office', { ...BUSY, monitor: 'dancing' } as unknown as AgentState);
    assert.deepEqual(store.getState().agentState, IDLE_AGENTS);
    store.getState().setAgentState('office', { ...BUSY, extra: '<script>' } as unknown as AgentState);
    assert.deepEqual(store.getState().agentState, BUSY);
    assert.equal('extra' in store.getState().agentState, false);
  });

  it('switching to the same workspace changes nothing', () => {
    const store = connectedTo('office');
    store.getState().setAgentState('office', BUSY);
    store.getState().setWorkspace('office');
    assert.equal(store.getState().status, 'connected');
    assert.deepEqual(store.getState().agentState, BUSY);
  });

  it('reset clears everything', () => {
    const store = connectedTo('office');
    store.getState().setAgentState('office', BUSY);
    store.getState().reset();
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
