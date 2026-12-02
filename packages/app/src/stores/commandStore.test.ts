import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandStore, MAX_COMMANDS, MAX_OUTPUT_LINES } from './commandStore';

const approval = {
  approvalId: 'approval-1',
  message: 'Confirm the requested action',
  reasons: ['Requires confirmation'],
  expiresAt: 123456789,
};

function setup() {
  const store = createCommandStore();
  store.getState().setWorkspace('office');
  return store;
}

test('commands retain caller-supplied request IDs and workspace scope', () => {
  const store = setup();
  store.getState().addCommand('build project', 'request-A');
  const entry = store.getState().commands[0]!;
  assert.equal(entry.id, 'request-A');
  assert.equal(entry.text, 'build project');
  assert.equal(entry.status, 'pending');
  assert.ok(entry.timestamp instanceof Date);
  assert.deepEqual(entry.output, []);
  const previous = store.getState();
  store.getState().setWorkspace('office');
  assert.equal(store.getState(), previous);
  store.getState().setWorkspace('home');
  assert.equal(store.getState().workspaceId, 'home');
  assert.deepEqual(store.getState().commands, []);
});

test('all event updates ignore unknown and old workspace request IDs', () => {
  const store = setup();
  store.getState().addCommand('old command', 'old-A');
  store.getState().linkRequest('old-B', 'old-A');
  store.getState().setWorkspace('home');
  store.getState().addCommand('new command', 'new-A');
  const previous = store.getState();
  for (const id of ['old-A', 'old-B', 'unknown']) {
    store.getState().appendOutput(id, 'late output');
    store.getState().markAwaitingApproval(id, approval);
    store.getState().recordApprovalDecision(id, 'approved');
    store.getState().setStatus(id, 'error', 'late error');
    store.getState().linkRequest('unknown-link', id);
  }
  store.getState().appendOutput('unknown-link', 'ignored');
  assert.equal(store.getState(), previous);
});

test('approval and linked approve-frame progress and result update the original entry', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.markAwaitingApproval('request-A', approval);
  assert.equal(store.getState().commands[0]?.status, 'awaiting_approval');
  assert.deepEqual(store.getState().commands[0]?.approval, approval);
  state.linkRequest('request-B', 'request-A');
  state.recordApprovalDecision('request-B', 'approved');
  state.appendOutput('request-B', 'Building');
  assert.equal(store.getState().commands[0]?.status, 'streaming');
  state.setStatus('request-B', 'success', 'Done');
  const entry = store.getState().commands[0]!;
  assert.equal(store.getState().commands.length, 1);
  assert.equal(entry.id, 'request-A');
  assert.equal(entry.approval?.decision, 'approved');
  assert.deepEqual(entry.output, ['Building']);
  assert.equal(entry.status, 'success');
  assert.equal(entry.message, 'Done');
});

test('linked deny request records denial and the daemon response', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.markAwaitingApproval('request-A', approval);
  state.linkRequest('request-D', 'request-A');
  state.recordApprovalDecision('request-D', 'denied');
  // What the daemon really sends for a successful deny (ws-server.ts): a
  // `success` event saying "Denied.". Found in review: the entry ended up
  // with status 'success', so a command the user refused showed a green tick.
  state.setStatus('request-D', 'success', 'Denied.');
  const entry = store.getState().commands[0]!;
  assert.equal(entry.approval?.decision, 'denied');
  assert.equal(entry.message, 'Denied.');
  assert.equal(entry.status, 'denied');
});

test('a deny the daemon could not apply is reported as an error', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.markAwaitingApproval('request-A', approval);
  state.linkRequest('request-D', 'request-A');
  state.recordApprovalDecision('request-D', 'denied');
  state.setStatus('request-D', 'error', 'That approval is not waiting any more.');
  const entry = store.getState().commands[0]!;
  assert.equal(entry.status, 'error');
  assert.equal(entry.message, 'That approval is not waiting any more.');
});

test('a second approval request received under a linked ID replaces the old metadata', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.markAwaitingApproval('request-A', approval);
  state.linkRequest('request-B', 'request-A');
  state.recordApprovalDecision('request-B', 'approved');
  const next = { ...approval, approvalId: 'approval-2' };
  state.markAwaitingApproval('request-B', next);
  assert.deepEqual(store.getState().commands[0]?.approval, next);
  assert.equal(store.getState().commands[0]?.status, 'awaiting_approval');
});

test('output keeps only the most recent lines', () => {
  const store = setup();
  store.getState().addCommand('build project', 'request-A');
  for (let i = 0; i < MAX_OUTPUT_LINES + 10; i++) {
    store.getState().appendOutput('request-A', String(i));
  }
  const output = store.getState().commands[0]!.output;
  assert.equal(output.length, MAX_OUTPUT_LINES);
  assert.equal(output[0], '10');
  assert.equal(output.at(-1), String(MAX_OUTPUT_LINES + 9));
});

test('command history retains 50 entries and evicted IDs and links stop resolving', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('old', 'old-A');
  state.linkRequest('old-B', 'old-A');
  for (let i = 0; i < MAX_COMMANDS; i++) state.addCommand('command ' + i, String(i));
  const previous = store.getState();
  assert.equal(previous.commands.length, 50);
  assert.equal(previous.commands[0]?.id, '49');
  assert.equal(previous.commands.at(-1)?.id, '0');
  state.appendOutput('old-A', 'ignored');
  state.setStatus('old-B', 'error');
  assert.equal(store.getState(), previous);
});

test('clear removes commands and request links while keeping workspace scope', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('old', 'request-A');
  state.linkRequest('request-B', 'request-A');
  state.clear();
  assert.equal(store.getState().workspaceId, 'office');
  assert.deepEqual(store.getState().commands, []);
  state.addCommand('new', 'request-A');
  const previous = store.getState();
  state.appendOutput('request-B', 'late output');
  assert.equal(store.getState(), previous);
  state.setWorkspace(null);
  assert.deepEqual(store.getState().commands, []);
  state.addCommand('no workspace', 'request-C');
  assert.deepEqual(store.getState().commands, []);
});

test('duplicate IDs and conflicting links cannot redirect an existing command', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('first', 'request-A');
  state.addCommand('second', 'request-B');
  state.linkRequest('request-B', 'request-A');
  state.linkRequest('request-C', 'request-A');
  state.linkRequest('request-C', 'request-B');
  state.addCommand('duplicate', 'request-A');
  state.addCommand('duplicate alias', 'request-C');
  state.appendOutput('request-C', 'first output');
  state.appendOutput('request-B', 'second output');
  assert.deepEqual(store.getState().commands.map(entry => [entry.text, entry.output]), [
    ['second', ['second output']],
    ['first', ['first output']],
  ]);
});

test('recording an approval decision after a terminal event preserves the result', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.markAwaitingApproval('request-A', approval);
  state.linkRequest('request-B', 'request-A');
  state.setStatus('request-B', 'success', 'Done');
  state.recordApprovalDecision('request-B', 'approved');
  assert.equal(store.getState().commands[0]?.approval?.decision, 'approved');
  assert.equal(store.getState().commands[0]?.status, 'success');
});

test('workspace switches discard request links even if a command ID is reused', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('old command', 'request-A');
  state.linkRequest('old-B', 'request-A');
  state.setWorkspace('home');
  state.addCommand('new command', 'request-A');
  const previous = store.getState();
  state.appendOutput('old-B', 'late output');
  assert.equal(store.getState(), previous);
});

test('final output retains internal blank lines and repeated lines without repeating streamed output', () => {
  const store = setup();
  const state = store.getState();
  const lf = String.fromCharCode(10);
  state.addCommand('list the files here', 'request-A');
  state.appendOutput('request-A', 'Working');
  state.appendOutput('request-A', 'alpha');
  state.appendOutput('request-A', 'beta');
  state.setStatus('request-A', 'success', 'Done', ['alpha', 'beta', '', 'beta', 'gamma', '', ''].join(lf));
  const entry = store.getState().commands[0]!;
  assert.deepEqual(entry.output, ['Working', 'alpha', 'beta', '', 'beta', 'gamma']);
  assert.equal(entry.status, 'success');
  assert.equal(entry.message, 'Done');
});

test('final output keeps the newest 500 lines and bounds a long terminal line', () => {
  const store = setup();
  const state = store.getState();
  const lf = String.fromCharCode(10);
  state.addCommand('list the files here', 'request-A');
  state.appendOutput('request-A', 'Working');
  const lines = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => String(i));
  lines.push('x'.repeat(5000));
  state.setStatus('request-A', 'success', 'Done', lines.join(lf));
  const output = store.getState().commands[0]!.output;
  assert.equal(output.length, MAX_OUTPUT_LINES);
  assert.equal(output[0], '11');
  assert.equal(output.at(-2), String(MAX_OUTPUT_LINES + 9));
  assert.equal(output.at(-1), 'x'.repeat(2000));
});

test('an absent or empty final output preserves the existing output', () => {
  const store = setup();
  const state = store.getState();
  state.addCommand('build project', 'request-A');
  state.appendOutput('request-A', 'Working');
  const previous = store.getState().commands[0]!.output;
  state.setStatus('request-A', 'success', 'Done');
  assert.equal(store.getState().commands[0]!.output, previous);
  state.setStatus('request-A', 'success', 'Done', String.fromCharCode(10, 13, 10));
  assert.equal(store.getState().commands[0]!.output, previous);
});
