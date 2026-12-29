import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixChannel } from './matrix.js';

test('MatrixChannel filters out wrong rooms and unallowlisted senders', async () => {
  let handled = false;
  const channel = new MatrixChannel({
    homeserverUrl: 'https://matrix.example.com',
    accessToken: 'syt_test_token',
    roomId: '!room:example.com',
    allowlist: ['@alice:example.com'],
  });

  await channel.start(async () => {
    handled = true;
  });

  // Wrong room
  await channel.handleEvent({
    event_id: '$1',
    sender: '@alice:example.com',
    room_id: '!wrongroom:example.com',
    type: 'm.room.message',
    content: { body: '!help' },
  });
  assert.equal(handled, false);

  // Unallowlisted sender
  await channel.handleEvent({
    event_id: '$2',
    sender: '@bob:example.com',
    room_id: '!room:example.com',
    type: 'm.room.message',
    content: { body: '!help' },
  });
  assert.equal(handled, false);

  // Valid message
  await channel.handleEvent({
    event_id: '$3',
    sender: '@alice:example.com',
    room_id: '!room:example.com',
    type: 'm.room.message',
    content: { body: '!help' },
  });
  assert.equal(handled, true);

  await channel.stop();
});

test('MatrixChannel deduplicates events on reconnect/sync replay', async () => {
  let count = 0;
  const channel = new MatrixChannel({
    homeserverUrl: 'https://matrix.example.com',
    accessToken: 'syt_test_token',
    roomId: '!room:example.com',
    allowlist: ['@alice:example.com'],
  });

  await channel.start(async () => {
    count++;
  });

  const event = {
    event_id: '$replayed',
    sender: '@alice:example.com',
    room_id: '!room:example.com',
    type: 'm.room.message',
    content: { body: '!status' },
  };

  // Send twice to simulate sync replay
  await channel.handleEvent(event);
  await channel.handleEvent(event);

  assert.equal(count, 1);
  await channel.stop();
});

test('MatrixChannel rejects invalid tokens or missing config', async () => {
  const channel = new MatrixChannel({
    homeserverUrl: '',
    accessToken: '',
    roomId: '!room:example.com',
    allowlist: [],
  });

  await assert.rejects(async () => {
    await channel.start(async () => {});
  }, /Invalid Matrix token/);
});
