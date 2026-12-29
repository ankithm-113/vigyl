import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { GoogleChatChannel } from './google-chat';
import { googleTransport, validToken } from './google-chat-auth';
import type { ApprovalRequest, IncomingCommand } from './types';

const target = { conversationId: 'spaces/abc', userId: 'users/123' };
const event = {
  type: 'MESSAGE', user: { type: 'HUMAN', name: target.userId },
  space: { spaceType: 'DIRECT_MESSAGE', name: target.conversationId },
  message: { name: 'spaces/abc/messages/1', sender: { name: target.userId }, text: 'check logs' },
};

async function setup() {
  const commands: IncomingCommand[] = [];
  const decisions: boolean[] = [];
  const messages: object[] = [];
  const channel = new GoogleChatChannel(new Set([target.userId, 'users/456']), {
    assess: () => ({ risk: 'write', pending: true, allowed: true }),
    decide: async input => {
      decisions.push(input.approve);
      return { kind: 'denied', denied: true };
    },
  }, {
    authenticate: async token => token === 'valid',
    post: async (space, body) => {
      assert.equal(space, target.conversationId);
      messages.push(body);
      return true;
    },
  });
  channel.onCommand(cmd => { commands.push(cmd); });
  await channel.start();
  const send = (data: object, token = 'valid') => channel.handleHttp({
    headers: { authorization: 'Bearer ' + token }, body: Buffer.from(JSON.stringify(data)),
  });
  return { channel, commands, decisions, messages, send };
}

test('authenticates before dispatch, accepts only allowlisted humans in DMs and deduplicates', async () => {
  const { channel, commands, send } = await setup();
  assert.equal((await send(event, 'bad')).status, 401);
  assert.equal((await send({ ...event, user: { ...event.user, name: 'users/789' } })).status, 403);
  assert.equal((await send({ ...event, user: { ...event.user, type: 'BOT' } })).status, 403);
  assert.equal((await send({ ...event, space: { ...event.space, spaceType: 'SPACE' } })).status, 403);
  await Promise.all([send(event), send(event)]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.owner, 'google-chat:users/123');
  assert.deepEqual(commands[0]?.target, target);
  await channel.stop();
  assert.equal((await send(event)).status, 503);
});

for (const destructive of [true, false]) {
  test('binds one-time buttons to user and DM, destructive=' + destructive, async () => {
    const { channel, decisions, messages, send } = await setup();
    const req: ApprovalRequest = { status: 'approval_required', approvalId: 'a', command: 'run',
      description: 'test', reasons: [], isDestructive: destructive, expiresAt: Date.now() + 60000,
      risk: destructive ? 'destructive' : 'write', chatMayApprove: true };
    assert.ok(await channel.requestApproval(target, req));
    const card = JSON.parse(JSON.stringify(messages[0])).cardsV2[0];
    const buttons = card.card.sections[0].widgets[1].buttonList.buttons;
    assert.equal(buttons.length, destructive ? 1 : 2);
    const common = { invokedFunction: 'approve', parameters: { nonce: buttons[0].onClick.action.parameters[0].value } };
    const click = { ...event, type: 'CARD_CLICKED', common };
    assert.equal((await send({ ...click, user: { ...event.user, name: 'users/456' } })).status, 403);
    assert.equal((await send({ ...click, space: { ...event.space, name: 'spaces/other' } })).status, 403);
    if (destructive) {
      assert.equal((await send(click)).status, 403);
      common.invokedFunction = 'deny';
    }
    assert.equal((await send(click)).status, 200);
    assert.equal((await send(click)).status, 403);
    assert.deepEqual(decisions, [!destructive]);
  });
}

test('Google ID token checks signature, audience, sender and expiry', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = new Map([['test', publicKey]]);
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  function token(exp: number) {
    const data = encode({ kid: 'test', alg: 'RS256' }) + '.' + encode({
      iss: 'https://accounts.google.com', aud: 'endpoint', email: 'sender', email_verified: true, exp, iat: now - 20,
    });
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  }
  const jwt = token(now + 300);
  assert.ok(validToken(jwt, keys, 'endpoint', 'sender'));
  assert.ok(!validToken(jwt + 'xx', keys, 'endpoint', 'sender'));
  assert.ok(!validToken(jwt, keys, 'other', 'sender'));
  assert.ok(!validToken(jwt, keys, 'endpoint', 'other'));
  assert.ok(!validToken(token(now - 10), keys, 'endpoint', 'sender'));
});

test('app authentication caches the bearer and sends only to the Chat API', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const transport = googleTransport('endpoint', 'sender', JSON.stringify({
    type: 'service_account', client_email: 'app@example.org',
    private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'test', expires_in: 3600 });
    }
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test');
    return Response.json({});
  });
  assert.equal(await transport.post('spaces/../other', {}), false);
  for (let i = 0; i < 2; i++) assert.ok(await transport.post('spaces/abc', { text: 'ok' }));
  assert.deepEqual(calls, ['https://oauth2.googleapis.com/token',
    'https://chat.googleapis.com/v1/spaces/abc/messages', 'https://chat.googleapis.com/v1/spaces/abc/messages']);
});
