import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

import { ChannelRegistry } from './registry';
import { TEAMS_APPROVE_VERB, TEAMS_DENY_VERB, TEAMS_MESSAGES_PATH, TeamsChannel, parseTeamsText, teamsOwnerKey } from './teams';
import { BOT_FRAMEWORK_ISSUER, BotFrameworkKeys, verifyBotFrameworkJwt, type BotFrameworkJwk, type SigningKeySource } from './teams-auth';
import { WebhookServer } from '../webhook-server';
import { FakeChannelDaemon, approvalResult, recordingFetch, waitFor } from '../../tests/channel-fakes';

const APP_ID = randomUUID();
const OWNER = randomUUID();
const STRANGER = randomUUID();
const SERVICE_URL = 'https://smba.example.test/emea/';
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

function keyPair(): { privateKey: KeyObject; jwk: BotFrameworkJwk } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const exported = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
  return { privateKey, jwk: { kty: 'RSA', kid: 'kid-' + randomUUID(), n: exported.n, e: exported.e, endorsements: ['msteams'] } };
}

const SIGNER = keyPair();
const OTHER = keyPair();

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(claims: Record<string, unknown> = {}, options: { kid?: string; key?: KeyObject; alg?: string } = {}): string {
  const header = b64({ alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? SIGNER.jwk.kid });
  const payload = b64({
    iss: BOT_FRAMEWORK_ISSUER,
    aud: APP_ID,
    exp: Math.floor(NOW / 1000) + 3600,
    nbf: Math.floor(NOW / 1000) - 60,
    serviceurl: SERVICE_URL,
    ...claims,
  });
  const signature = sign('RSA-SHA256', Buffer.from(header + '.' + payload), options.key ?? SIGNER.privateKey).toString('base64url');
  return 'Bearer ' + header + '.' + payload + '.' + signature;
}

const keys: SigningKeySource = { getKey: async (kid) => (kid === SIGNER.jwk.kid ? SIGNER.jwk : undefined) };

function verify(header: string | undefined, serviceUrl = SERVICE_URL) {
  return verifyBotFrameworkJwt(header, { appId: APP_ID, keys, serviceUrl, channelId: 'msteams', now: () => NOW });
}

describe('Bot Framework JWT', () => {
  it('accepts a valid token', async () => {
    const verdict = await verify(jwt());
    assert.equal(verdict.ok, true);
  });

  it('refuses a wrong audience, an expired token, a wrong signature and an unknown kid', async () => {
    assert.deepEqual(await verify(jwt({ aud: randomUUID() })), { ok: false, failure: 'audience' });
    assert.deepEqual(await verify(jwt({ exp: Math.floor(NOW / 1000) - 3600 })), { ok: false, failure: 'expired' });
    assert.deepEqual(await verify(jwt({}, { key: OTHER.privateKey })), { ok: false, failure: 'signature' });
    assert.deepEqual(await verify(jwt({}, { kid: OTHER.jwk.kid, key: OTHER.privateKey })), { ok: false, failure: 'unknown_kid' });
  });

  it('refuses a wrong issuer, alg none, a missing header, a not-yet-valid token and another service URL', async () => {
    assert.deepEqual(await verify(jwt({ iss: 'https://evil.example' })), { ok: false, failure: 'issuer' });
    assert.deepEqual(await verify(jwt({}, { alg: 'none' })), { ok: false, failure: 'alg' });
    assert.deepEqual(await verify(undefined), { ok: false, failure: 'missing' });
    assert.deepEqual(await verify('Bearer not-a-jwt'), { ok: false, failure: 'malformed' });
    assert.deepEqual(await verify(jwt({ nbf: Math.floor(NOW / 1000) + 3600 })), { ok: false, failure: 'not_yet_valid' });
    assert.deepEqual(await verify(jwt(), 'https://evil.example/'), { ok: false, failure: 'service_url' });
  });

  it('refuses a key whose endorsements do not include the channel', async () => {
    const verdict = await verifyBotFrameworkJwt(jwt(), { appId: APP_ID, keys, serviceUrl: SERVICE_URL, channelId: 'webchat', now: () => NOW });
    assert.deepEqual(verdict, { ok: false, failure: 'endorsement' });
  });

  it('fetches keys from the OpenID metadata and caches them', async () => {
    const rest = recordingFetch((request) => {
      if (request.url.endsWith('openidconfiguration')) return { status: 200, text: JSON.stringify({ jwks_uri: 'https://keys.example.test/keys' }) };
      return { status: 200, text: JSON.stringify({ keys: [SIGNER.jwk] }) };
    });
    const source = new BotFrameworkKeys({ fetch: rest.fetch, openIdUrl: 'https://meta.example.test/openidconfiguration', now: () => NOW });
    assert.equal((await source.getKey(SIGNER.jwk.kid))?.n, SIGNER.jwk.n);
    assert.equal(await source.getKey('unknown'), undefined);
    assert.equal(rest.requests.length, 2, 'an unknown kid does not refetch within 5 minutes');
  });
});

describe('parseTeamsText', () => {
  it('strips the mention and an optional run', () => {
    assert.deepEqual(parseTeamsText('<at>Vigyl</at> run check disk'), { kind: 'run', text: 'check disk' });
    assert.deepEqual(parseTeamsText('<at>Vigyl</at> status'), { kind: 'status', text: '' });
    assert.deepEqual(parseTeamsText('restart the api'), { kind: 'run', text: 'restart the api' });
    assert.equal(parseTeamsText('<at>Vigyl</at>'), undefined);
  });
});

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function setup(options: { chatDestructiveApproval?: boolean } = {}) {
  const daemon = new FakeChannelDaemon();
  const registry = new ChannelRegistry(daemon, options);
  const rest = recordingFetch();
  const channel = new TeamsChannel(
    { appId: APP_ID, appPassword: ['test', 'app', 'secret'].join('-'), tenantId: '', allowedAadObjectIds: [OWNER] },
    registry.decider,
    { keys, fetch: rest.fetch, tokens: { getToken: async () => 'outbound-test' }, now: () => NOW },
  );
  await registry.register(channel);
  await registry.startAll();
  cleanup.push(() => registry.stopAll());
  return { daemon, registry, rest, channel };
}

function activity(from: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'message',
    id: 'act-' + randomUUID(),
    channelId: 'msteams',
    serviceUrl: SERVICE_URL,
    from: { id: '29:x', aadObjectId: from },
    conversation: { id: 'conv-1', tenantId: randomUUID() },
    ...extra,
  };
}

function request(body: unknown, authorization: string | null = jwt()) {
  return {
    headers: authorization === null ? {} : { authorization },
    body: Buffer.from(JSON.stringify(body)),
  };
}

function cardAction(approve: boolean, approvalId: string, from = OWNER): Record<string, unknown> {
  return activity(from, {
    type: 'invoke',
    name: 'adaptiveCard/action',
    value: { action: { type: 'Action.Execute', verb: approve ? TEAMS_APPROVE_VERB : TEAMS_DENY_VERB, data: { approvalId } } },
  });
}

function invokeText(response: { body?: unknown }): string {
  return String((response.body as Record<string, unknown>)['value']);
}

describe('Teams channel', () => {
  it('answers 401 to an unverified request and never reads it', async () => {
    const { channel, daemon } = await setup();
    const response = await channel.handleHttp(request(activity(OWNER, { text: 'rm -rf /' }), null));
    assert.equal(response.status, 401);
    const forged = await channel.handleHttp(request(activity(OWNER, { text: 'rm -rf /' }), jwt({}, { key: OTHER.privateKey })));
    assert.equal(forged.status, 401);
    assert.equal(daemon.calls.length, 0);
  });

  it('runs an allowed user message as teams:<aad id> and replies in the thread', async () => {
    const { channel, daemon, registry, rest } = await setup();
    const response = await channel.handleHttp(request(activity(OWNER, { text: '<at>Vigyl</at> run check disk usage' })));
    assert.equal(response.status, 200);
    await registry.whenIdle();
    assert.deepEqual(daemon.of('handle')[0], { kind: 'handle', text: 'check disk usage', owner: teamsOwnerKey(OWNER) });
    const reply = rest.requests[0];
    assert.match(reply?.url ?? '', new RegExp('^https://smba[.]example[.]test/emea/v3/conversations/conv-1/activities/act-'));
    assert.equal(reply?.headers['Authorization'], 'Bearer outbound-test');
  });

  it('refuses a user who is not allowed', async () => {
    const { channel, daemon, rest } = await setup();
    await channel.handleHttp(request(activity(STRANGER, { text: 'status' })));
    assert.equal(daemon.calls.length, 0);
    assert.match(JSON.stringify(rest.requests[0]?.body), new RegExp('not allowed'));
  });

  async function prompt(isDestructive: boolean, chatDestructiveApproval = false) {
    const ctx = await setup({ chatDestructiveApproval });
    const approval = approvalResult(isDestructive ? { isDestructive: true, command: 'rm -rf build' } : {});
    ctx.daemon.queue.push(approval);
    await ctx.channel.handleHttp(request(activity(OWNER, { text: 'do it' })));
    await ctx.registry.whenIdle();
    const card = JSON.stringify(ctx.rest.requests[0]?.body);
    return { ...ctx, approval, card };
  }

  it('approves a write request from the card as teams:<aad id>', async () => {
    const { channel, daemon, rest, approval, card } = await prompt(false);
    assert.match(card, new RegExp(TEAMS_APPROVE_VERB));
    assert.match(card, new RegExp(approval.approvalId));
    const response = await channel.handleHttp(request(cardAction(true, approval.approvalId)));
    assert.equal(response.status, 200);
    assert.match(invokeText(response), new RegExp('Approved'));
    await channel.whenIdle();
    assert.deepEqual(daemon.of('approve')[0], { kind: 'approve', approvalId: approval.approvalId, owner: teamsOwnerKey(OWNER) });
    assert.match(JSON.stringify(rest.requests.at(-1)?.body), new RegExp('Done'));
  });

  it('refuses a destructive approval in Teams and leaves it pending; deny still works', async () => {
    const { channel, daemon, approval, card } = await prompt(true);
    assert.doesNotMatch(card, new RegExp(TEAMS_APPROVE_VERB), 'no Approve button is drawn');
    const response = await channel.handleHttp(request(cardAction(true, approval.approvalId)));
    assert.match(invokeText(response), new RegExp('approve it in the Vigyl app'));
    await channel.whenIdle();
    assert.equal(daemon.of('approve').length, 0);
    assert.equal(daemon.approvalRisk(approval.approvalId), 'destructive');

    const denied = await channel.handleHttp(request(cardAction(false, approval.approvalId)));
    assert.match(invokeText(denied), new RegExp('Denied'));
    assert.equal(daemon.of('deny')[0]?.owner, teamsOwnerKey(OWNER));
  });

  it('approves a destructive request when chat_destructive_approval is on', async () => {
    const { channel, daemon, approval } = await prompt(true, true);
    await channel.handleHttp(request(cardAction(true, approval.approvalId)));
    await waitFor(() => daemon.of('approve').length === 1, 3_000, 'daemon.approve');
  });

  it('lets nobody but the requester decide', async () => {
    const { channel, daemon, approval } = await prompt(false);
    const response = await channel.handleHttp(request(cardAction(true, approval.approvalId, STRANGER)));
    assert.match(invokeText(response), new RegExp('not allowed'));
    assert.equal(daemon.of('approve').length, 0);
  });

  it('is served on the webhook listener at POST /teams/messages, 401 without a token', async () => {
    const { channel } = await setup();
    const noDaemon = {
      handleCommand: async () => { throw new Error('not used'); },
      approve: async () => { throw new Error('not used'); },
      deny: () => false,
    };
    const server = new WebhookServer({ daemon: noDaemon, store: { find: () => undefined }, port: 0, routes: { [TEAMS_MESSAGES_PATH]: channel.handleHttp } });
    const port = await server.start();
    cleanup.push(() => server.stop());
    const response = await fetch('http://127.0.0.1:' + port + TEAMS_MESSAGES_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(activity(OWNER, { text: 'status' })),
    });
    assert.equal(response.status, 401);
    const other = await fetch('http://127.0.0.1:' + port + '/teams/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(other.status, 404);
  });
});
