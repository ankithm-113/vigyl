import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AgentKeyStore } from './agent-identity';
import { ApiCredentials, MAX_TOKEN_TTL_SECONDS, TOKEN_AUDIENCE, TokenService, signJwt, verifyJwt, type TokenClaims } from './agent-tokens';
import { IDLE_AGENT_STATE } from './agent-state';
import { ApiKeyStore, type ApiScope, type AuthenticatedKey } from './api-keys';
import { ApiServer, type ApiCommands } from './api-server';
import type { CommandResult } from './daemon';

let workspace: string;
let now: number;
let keys: ApiKeyStore;
let agentKeys: AgentKeyStore;
let tokens: TokenService;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-tokens-'));
  now = Date.parse('2026-12-25T10:00:00.000Z');
  keys = new ApiKeyStore(workspace, { now: () => new Date(now) });
  agentKeys = new AgentKeyStore(workspace);
  tokens = new TokenService({ keys, issuer: () => agentKeys.issuer(), now: () => now });
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function parentOf(scopes: ApiScope[]): { key: string; parent: AuthenticatedKey } {
  const created = keys.create({ name: 'ci', scopes });
  const parent = keys.authenticate(created.key);
  assert.ok(parent);
  return { key: created.key, parent: { ...parent, via: 'key' } };
}

function decodeClaims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1] as string, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('minting', () => {
  it('narrows the scopes, never widens them', () => {
    const { parent } = parentOf(['commands:run', 'status:read']);
    const minted = tokens.mint(parent, { scopes: ['status:read'], ttlSeconds: 60, task: 'deploy-42' });
    assert.ok(minted.ok);
    if (!minted.ok) return;
    const claims = decodeClaims(minted.token);
    assert.equal(claims['scope'], 'status:read');
    assert.equal(claims['aud'], TOKEN_AUDIENCE);
    assert.equal(claims['client_id'], parent.id);
    assert.equal(claims['task'], 'deploy-42');
    assert.equal((claims['exp'] as number) - (claims['iat'] as number), 60);

    const wider = tokens.mint(parent, { scopes: ['status:read', 'metrics:read'] });
    assert.equal(wider.ok, false);
    const unknown = tokens.mint(parent, { scopes: ['admin'] });
    assert.equal(unknown.ok, false);
  });

  it('defaults to the scopes of the key and refuses a lifetime over 15 minutes', () => {
    const { parent } = parentOf(['commands:read', 'status:read']);
    const minted = tokens.mint(parent);
    assert.ok(minted.ok && minted.scopes.join(' ') === 'commands:read status:read');
    assert.equal(tokens.mint(parent, { ttlSeconds: MAX_TOKEN_TTL_SECONDS + 1 }).ok, false);
    assert.equal(tokens.mint(parent, { ttlSeconds: 0 }).ok, false);
    assert.equal(tokens.mint(parent, { ttlSeconds: 1.5 }).ok, false);
    assert.ok(tokens.mint(parent, { ttlSeconds: MAX_TOKEN_TTL_SECONDS }).ok);
  });

  it('will not mint from a token', () => {
    const { parent } = parentOf(['status:read']);
    const minted = tokens.mint(parent);
    assert.ok(minted.ok);
    if (!minted.ok) return;
    const asToken = tokens.authenticate(minted.token);
    assert.ok(asToken);
    assert.equal(asToken?.via, 'token');
    assert.equal(tokens.mint(asToken as AuthenticatedKey).ok, false);
  });
});

describe('accepting a token', () => {
  it('works until it expires', () => {
    const { parent } = parentOf(['status:read']);
    const minted = tokens.mint(parent, { ttlSeconds: 120 });
    assert.ok(minted.ok);
    if (!minted.ok) return;
    assert.deepEqual(tokens.authenticate(minted.token)?.scopes, ['status:read']);
    now += 119_000;
    assert.ok(tokens.authenticate(minted.token));
    now += 1_000;
    assert.equal(tokens.authenticate(minted.token), undefined);
  });

  it('stops working when its key is revoked', () => {
    const { parent } = parentOf(['status:read']);
    const minted = tokens.mint(parent);
    assert.ok(minted.ok);
    if (!minted.ok) return;
    assert.ok(tokens.authenticate(minted.token));
    assert.ok(keys.revoke(parent.id));
    assert.equal(tokens.authenticate(minted.token), undefined);
  });

  it('stops working when its key expires', () => {
    const created = keys.create({ name: 'short', scopes: ['status:read'], expiresInDays: 1 });
    const parent = keys.authenticate(created.key) as AuthenticatedKey;
    // Two minutes before the key expires, a five-minute token.
    now += 86_400_000 - 120_000;
    const minted = tokens.mint({ ...parent, via: 'key' }, { ttlSeconds: 300 });
    assert.ok(minted.ok);
    if (!minted.ok) return;
    assert.ok(tokens.authenticate(minted.token));
    now += 120_000;
    // The token has three minutes left, but its key is gone.
    assert.equal(tokens.authenticate(minted.token), undefined);
  });

  it('refuses a tampered, re-signed, unsigned or foreign token', () => {
    const { parent } = parentOf(['status:read']);
    const minted = tokens.mint(parent);
    assert.ok(minted.ok);
    if (!minted.ok) return;
    const [h, c, s] = minted.token.split('.') as [string, string, string];
    // Widen the scope without re-signing.
    const wider = Buffer.from(JSON.stringify({ ...decodeClaims(minted.token), scope: 'status:read commands:run' })).toString('base64url');
    assert.equal(tokens.authenticate(h + '.' + wider + '.' + s), undefined);
    // alg "none".
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: agentKeys.issuer().keyId })).toString('base64url');
    assert.equal(tokens.authenticate(none + '.' + c + '.' + s), undefined);
    // Signed by another daemon's issuer key.
    const other = new AgentKeyStore(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-tokens-other-')));
    const forged = signJwt(other.issuer(), decodeClaims(minted.token) as unknown as TokenClaims);
    assert.equal(tokens.authenticate(forged), undefined);
    // A claim the key never had, signed properly (an insider with the issuer key cannot exceed the key either).
    const insider = signJwt(agentKeys.issuer(), { ...(decodeClaims(minted.token) as unknown as TokenClaims), scope: 'commands:run' });
    assert.equal(tokens.authenticate(insider), undefined);
    // A lifetime over the maximum, signed properly.
    const claims = decodeClaims(minted.token) as unknown as TokenClaims;
    const long = signJwt(agentKeys.issuer(), { ...claims, exp: claims.iat + MAX_TOKEN_TTL_SECONDS + 1 });
    assert.equal(tokens.authenticate(long), undefined);
  });
});

describe('delegation (RFC 8693 act)', () => {
  it('names the human as sub and the agent as act.sub, for a third party only', () => {
    const token = tokens.delegation({ approver: '42', agent: 'agent:custom.deployer', audience: 'mcp:github', scope: 'repo:write' });
    const claims = decodeClaims(token);
    assert.equal(claims['sub'], '42');
    assert.deepEqual(claims['act'], { sub: 'agent:custom.deployer' });
    assert.equal(claims['aud'], 'mcp:github');
    const issuer = agentKeys.issuer();
    const checked = verifyJwt(token, issuer, { nowMs: now, audience: 'mcp:github' });
    assert.ok(checked.ok && checked.claims.act?.sub === 'agent:custom.deployer');
    // Never usable against Vigyl's own API.
    assert.equal(tokens.authenticate(token), undefined);
  });

  it('refuses an API key as the approver, a non-agent actor, or Vigyl as the audience', () => {
    assert.throws(() => tokens.delegation({ approver: 'api:key_x', agent: 'agent:mcp-guy', audience: 'mcp:github' }));
    assert.throws(() => tokens.delegation({ approver: '42', agent: 'root', audience: 'mcp:github' }));
    assert.throws(() => tokens.delegation({ approver: '42', agent: 'agent:mcp-guy', audience: TOKEN_AUDIENCE }));
  });
});

describe('POST /v1/tokens', () => {
  class FakeDaemon implements ApiCommands {
    async handleCommand(): Promise<CommandResult> {
      return { status: 'completed', command: 'echo ok', description: 'ok', attempts: 1, exitCode: 0, output: 'ok', patches: [] };
    }
  }

  it('mints a token that works like the key, then not once the key is revoked', async () => {
    // The server's own clock: real time, so its rate window works.
    const live = new ApiKeyStore(workspace);
    const service = new TokenService({ keys: live, issuer: () => agentKeys.issuer() });
    const credentials = new ApiCredentials(live, service);
    const server = new ApiServer({
      daemon: new FakeDaemon(),
      keys: credentials,
      tokens: credentials,
      status: () => ({ version: '9.9.9', busy: false, pendingApprovals: 0, plan: 'pro', agents: IDLE_AGENT_STATE }),
      metrics: async () => ({ status: 'unavailable', reason: 'not_configured', message: 'no' }) as never,
      port: 0,
    });
    const port = await server.start();
    const base = 'http://127.0.0.1:' + port + '/v1';
    try {
      const created = live.create({ name: 'ci', scopes: ['status:read', 'commands:run'] });
      const mint = await fetch(base + '/tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + created.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes: ['status:read'], ttl_seconds: 300 }),
      });
      assert.equal(mint.status, 201);
      const body = (await mint.json()) as { token: string; scope: string; expires_in: number; token_type: string };
      assert.equal(body.scope, 'status:read');
      assert.equal(body.token_type, 'Bearer');
      assert.equal(body.expires_in, 300);

      const status = await fetch(base + '/status', { headers: { Authorization: 'Bearer ' + body.token } });
      assert.equal(status.status, 200);
      // The token lacks commands:run although its key has it.
      const run = await fetch(base + '/commands', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + body.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'echo ok' }),
      });
      assert.equal(run.status, 403);
      // A token cannot mint another.
      const again = await fetch(base + '/tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + body.token, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(again.status, 403);
      // Asking for more than the key has.
      const wider = await fetch(base + '/tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + created.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes: ['metrics:read'] }),
      });
      assert.equal(wider.status, 400);

      live.revoke(created.record.id);
      const after = await fetch(base + '/status', { headers: { Authorization: 'Bearer ' + body.token } });
      assert.equal(after.status, 401);
    } finally {
      await server.stop();
    }
  });

  it('is not there without a minter', async () => {
    const server = new ApiServer({
      daemon: new FakeDaemon(),
      workspaceRoot: workspace,
      status: () => ({ version: '9.9.9', busy: false, pendingApprovals: 0, plan: 'pro', agents: IDLE_AGENT_STATE }),
      metrics: async () => ({ status: 'unavailable', reason: 'not_configured', message: 'no' }) as never,
      port: 0,
    });
    const port = await server.start();
    try {
      const created = new ApiKeyStore(workspace).create({ name: 'ci', scopes: ['status:read'] });
      const response = await fetch('http://127.0.0.1:' + port + '/v1/tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + created.key, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(response.status, 404);
    } finally {
      await server.stop();
    }
  });
});
