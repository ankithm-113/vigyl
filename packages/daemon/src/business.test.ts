/**
 * Part 2 features 109, 112, 113 and 114, the daemon's half: credits after the
 * free quota, expert grants only after the customer's approval, LLM spend
 * caps, and the counts an MSP client reports.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';
import { AuditLog } from './audit-log';
import { BillingManager, type BillingOptions } from './billing';
import { resolveBudgetFallback, VigylConfigSchema } from './config';
import { SupervisorError } from './errors';
import { expertGrantRequest, parseExpertCommand } from './expert-access';
import { GrantStore, type GrantRequest } from './grants';
import { ApprovalStore } from './hitl';
import type { LlmProvider, StructuredRequest } from './llm';
import { budgetedProvider, configureLlmBudget, formatSpend, LlmSpendLedger, priceFor } from './llm-budget';

const KEY = 'fixture-credits_ab12';
const URL = 'https://billing.example';
const NOW = new Date('2026-12-15T12:00:00Z');
let root: string;
let stateDir: string;
let date: Date;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p2biz-'));
  stateDir = path.join(root, '.vigyl');
  date = NOW;
});
afterEach(() => {
  configureLlmBudget(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

interface Sent { url: string; body: Record<string, unknown> }

function server(reply: Record<string, unknown>, sent: Sent[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return Response.json(reply);
  }) as typeof fetch;
}

function manager(reply: Record<string, unknown>, overrides: Partial<BillingOptions> = {}, sent: Sent[] = []): BillingManager {
  return new BillingManager({ stateDir, billingUrl: URL, now: () => date, freeLimit: 3, fetch: server(reply, sent), ...overrides });
}

const creditsReply = (total: number) => ({ valid: true, plan: 'free', validUntil: '2028-01-14T12:00:00Z', credits: { total } });

describe('credits (109)', () => {
  it('consumes in order: free quota, then credits, then blocks', async () => {
    const billing = manager(creditsReply(2));
    await billing.init();
    const activated = await billing.activateLicense(KEY);
    assert.equal(activated.success, true);
    assert.match(activated.message, /2 left/);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(billing.checkCommandAllowed().allowed, true);
      billing.recordCommand();
    }
    // The free quota is used: nothing came off the credits yet.
    assert.equal(billing.creditsRemaining(), 2);
    assert.equal(billing.getUsageSummary().credits, 2);
    assert.equal(billing.checkCommandAllowed().allowed, true);
    billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 1);
    billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 0);
    const blocked = billing.checkCommandAllowed();
    assert.equal(blocked.allowed, false);
    assert.match(blocked.allowed ? '' : blocked.message, /no command credits left/);
    // Never below zero, however many commands are recorded.
    billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 0);
  });

  it('a refunded command gives its credit back; a refund inside the free quota does not', async () => {
    const billing = manager(creditsReply(5));
    await billing.init();
    await billing.activateLicense(KEY);
    for (let i = 0; i < 4; i += 1) billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 4);
    billing.refundCommand();
    assert.equal(billing.creditsRemaining(), 5);
    billing.refundCommand();
    assert.equal(billing.creditsRemaining(), 5);
  });

  it('credits survive a new month and a restart, and the count used goes back with each check', async () => {
    const sent: Sent[] = [];
    const billing = manager(creditsReply(10), {}, sent);
    await billing.init();
    await billing.activateLicense(KEY);
    for (let i = 0; i < 5; i += 1) billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 8);
    date = new Date('2027-01-20T12:00:00Z');
    const later = manager(creditsReply(10), {}, sent);
    await later.init();
    // A new month: the free quota is back and the credits are still there.
    assert.equal(later.getUsageSummary().used, 0);
    assert.equal(later.creditsRemaining(), 8);
    assert.equal(sent.at(-1)!.body.credits_used, 2);
    assert.equal(sent.at(-1)!.body.health_summary, undefined);
    assert.equal(BillingManager.readCredits(stateDir), 8);
  });

  it('a refund on the server lowers the total; the balance stops at zero', async () => {
    const billing = manager(creditsReply(3));
    await billing.init();
    await billing.activateLicense(KEY);
    for (let i = 0; i < 5; i += 1) billing.recordCommand();
    assert.equal(billing.creditsRemaining(), 1);
    const refunded = manager(creditsReply(1));
    await refunded.init();
    await refunded.refresh();
    assert.equal(refunded.creditsRemaining(), 0);
    assert.equal(refunded.checkCommandAllowed().allowed, false);
  });

  it('a paid plan never spends credits, and a malformed credits field grants nothing', async () => {
    const pro = manager({ valid: true, plan: 'pro', validUntil: '2028-01-01T00:00:00Z', credits: { total: 50 } });
    await pro.init();
    await pro.activateLicense(KEY);
    for (let i = 0; i < 10; i += 1) pro.recordCommand();
    assert.equal(pro.creditsRemaining(), 0);
    assert.equal(pro.getUsageSummary().credits, undefined);
    assert.equal(BillingManager.readCredits(stateDir), undefined);
    fs.rmSync(stateDir, { recursive: true, force: true });
    const bad = manager({ valid: true, plan: 'free', validUntil: '2027-01-14T12:00:00Z', credits: { total: -5 } });
    await bad.init();
    assert.equal((await bad.activateLicense(KEY)).success, true);
    assert.equal(bad.creditsRemaining(), 0);
  });
});

describe('MSP health summary (114)', () => {
  it('is sent only on an MSP client licence, as two counts and nothing else', async () => {
    const sent: Sent[] = [];
    const summary = () => ({ open_incidents: 2.7, failed_checks: -1, hostname: 'db01.internal' } as never);
    const plain = manager({ valid: true, plan: 'team', validUntil: '2028-01-01T00:00:00Z' }, { healthSummary: summary }, sent);
    await plain.init();
    await plain.activateLicense(KEY);
    await plain.refresh();
    assert.equal(sent.some((entry) => entry.body.health_summary !== undefined), false);
    assert.equal(await plain.reportHealth(), 'skipped');

    const org = { valid: true, plan: 'team', validUntil: '2028-01-01T00:00:00Z', seats: 3, org: { id: 'org_1', name: 'Acme' } };
    const client = manager(org, { healthSummary: summary }, sent);
    await client.init();
    await client.activateLicense(KEY);
    assert.equal(await client.reportHealth(), 'valid');
    const last = sent.at(-1)!.body;
    assert.deepEqual(last.health_summary, { open_incidents: 2, failed_checks: 0 });
    assert.doesNotMatch(JSON.stringify(last), /db01|hostname/);
  });

  it('a failing count never stops the licence check', async () => {
    const org = { valid: true, plan: 'team', validUntil: '2028-01-01T00:00:00Z', org: { id: 'org_1', name: 'Acme' } };
    const client = manager(org, { healthSummary: () => { throw new Error('boom'); } });
    await client.init();
    await client.activateLicense(KEY);
    assert.equal(await client.refresh(), 'valid');
  });
});

describe('expert sessions (112)', () => {
  const request = { id: 'xr_0123456789abcdef', expert: { id: 'ana', name: 'Ana Ops' }, scope: 'prod:write', minutes: 30 };

  it('parses /expert commands and builds a grant for expert:<id> from the request', async () => {
    assert.deepEqual(parseExpertCommand('/expert'), { action: 'list' });
    assert.deepEqual(parseExpertCommand('/experts list'), { action: 'list' });
    assert.deepEqual(parseExpertCommand('/expert allow xr_0123456789abcdef'), { action: 'allow', id: 'xr_0123456789abcdef' });
    assert.deepEqual(parseExpertCommand('/expert revoke g_0123456789ab'), { action: 'revoke', id: 'g_0123456789ab' });
    assert.equal(parseExpertCommand('/expert allow nope')?.action, 'usage');
    assert.equal(parseExpertCommand('/grant prod:write 5 x'), undefined);
    const built = expertGrantRequest(request);
    assert.ok(built.ok);
    assert.equal(built.grant.user, 'expert:ana');
    assert.equal(built.grant.scope, 'prod:write');
    assert.equal(expertGrantRequest({ ...request, scope: 'root:all' }).ok, false);
    assert.equal(expertGrantRequest({ ...request, minutes: 900 }).ok, false);

    // The request arrives with the licence check, and only for a paid licence.
    const billing = manager({ valid: true, plan: 'pro', validUntil: '2028-01-01T00:00:00Z', expert_requests: [request] });
    await billing.init();
    await billing.activateLicense(KEY);
    assert.deepEqual(billing.expertRequests(), [request]);
    const junk = manager({ valid: true, plan: 'pro', validUntil: '2028-01-01T00:00:00Z', expert_requests: [{ id: 'bad' }] });
    await junk.init();
    assert.equal((await junk.activateLicense(KEY)).success, true);
    assert.deepEqual(junk.expertRequests(), []);
  });

  it('no grant exists until the customer approves; it then expires on its own, can be revoked, and every step is audited', () => {
    let clock = NOW;
    const grants = new GrantStore({ stateDir, now: () => clock });
    const approvals = new ApprovalStore<GrantRequest>(300);
    const built = expertGrantRequest(request);
    assert.ok(built.ok);
    const owner = 'chat:1';
    const approval = approvals.create(built.grant, ['expert access'], owner, [], (claimer) => claimer === owner);
    // Asked, not granted.
    assert.equal(grants.active('expert:ana', 'prod:write'), undefined);
    assert.equal(approvals.claim(approval.id, 'chat:2').ok, false);
    assert.equal(grants.active('expert:ana', 'prod:write'), undefined);
    const claim = approvals.claim(approval.id, owner);
    assert.ok(claim.ok);
    const grant = grants.create(claim.approval.subject, owner);
    assert.equal(grants.active('expert:ana', 'prod:write')?.id, grant.id);
    // A replayed approval token grants nothing more.
    assert.equal(approvals.claim(approval.id, owner).ok, false);

    clock = new Date(NOW.getTime() + 31 * 60_000);
    assert.equal(grants.active('expert:ana', 'prod:write'), undefined);
    assert.equal(grants.sweep().length, 1);

    clock = new Date(NOW.getTime() + 40 * 60_000);
    const second = grants.create(built.grant, owner);
    assert.equal(grants.revoke(second.id, owner, true).ok, true);
    assert.equal(grants.active('expert:ana', 'prod:write'), undefined);

    const steps = new AuditLog({ stateDir }).entries().filter((entry) => entry.type === 'grant')
      .map((entry) => String((entry.detail as Record<string, unknown> | undefined)?.step));
    assert.deepEqual(steps.filter((step) => ['created', 'expired', 'revoked'].includes(step)).sort(), ['created', 'created', 'expired', 'revoked']);
  });
});

describe('LLM spend caps (113)', () => {
  function fakeProvider(name: 'openai' | 'ollama', model: string, tokens: number, calls: string[]): LlmProvider {
    return {
      name, model,
      async structured<S extends z.ZodType>(req: StructuredRequest<S>) {
        calls.push(name);
        return { parsed: req.schema.parse({ ok: true }) as z.infer<S>, stopReason: 'stop', totalTokens: tokens };
      },
    };
  }
  const req = { schemaName: 'x', schema: z.object({ ok: z.boolean() }), system: 's', user: 'u', maxTokens: 10, timeoutMs: 1000, what: 'answer' };

  it('prices known models as labelled estimates, local models at zero, config first', () => {
    assert.deepEqual(priceFor('openai', 'gpt-4o-mini-2024-07-18'), { usdPerMillion: 0.3, source: 'estimate' });
    assert.deepEqual(priceFor('openai', 'gpt-4o'), { usdPerMillion: 5, source: 'estimate' });
    assert.equal(priceFor('ollama', 'llama3.1').usdPerMillion, 0);
    assert.equal(priceFor('openai', 'mystery-model').source, 'unknown');
    assert.deepEqual(priceFor('openai', 'gpt-4o', { 'gpt-4o': 2.5 }), { usdPerMillion: 2.5, source: 'config' });
  });

  it('tracks spend per agent, warns once at warn_at, and at the cap refuses with a clear message (stop)', async () => {
    const alerts: string[] = [];
    const ledger = new LlmSpendLedger({ stateDir, now: () => date, budget: { monthly_usd: 1, warn_at: 0.5, on_cap: 'stop' },
      alert: (title) => alerts.push(title) });
    configureLlmBudget({ ledger });
    const calls: string[] = [];
    // gpt-4o at an estimated USD 5 per million: 40k tokens is USD 0.20 a call.
    const provider = budgetedProvider(fakeProvider('openai', 'gpt-4o', 40_000, calls), 'supervisor');
    for (let i = 0; i < 2; i += 1) await provider.structured(req);
    assert.deepEqual(alerts, []);
    await provider.structured(req);
    assert.deepEqual(alerts, ['LLM spend warning']);
    await provider.structured(req);
    await provider.structured(req);
    assert.deepEqual(alerts, ['LLM spend warning', 'LLM budget reached']);
    await assert.rejects(provider.structured(req), (err: unknown) =>
      err instanceof SupervisorError && err.kind === 'budget' && /monthly LLM budget/.test(err.message));
    assert.equal(calls.length, 5);
    const report = ledger.report();
    assert.equal(report.agents[0]!.agent, 'supervisor');
    assert.equal(report.agents[0]!.calls, 5);
    assert.ok(Math.abs(report.totalUsd - 1) < 1e-9);
    assert.equal(report.capped, true);
    assert.match(formatSpend(report), /estimates/);
    // A new month starts at zero with fresh alerts.
    date = new Date('2027-01-02T00:00:00Z');
    await provider.structured(req);
    assert.equal(ledger.capped(), false);
  });

  it('at the cap, on_cap local switches to the local model when it answers, and refuses when it does not', async () => {
    const calls: string[] = [];
    const ledger = new LlmSpendLedger({ stateDir, now: () => date, budget: { monthly_usd: 0.1, warn_at: 0.8, on_cap: 'local' } });
    let up = true;
    configureLlmBudget({ ledger, fallback: () => fakeProvider('ollama', 'llama3.1', 500, calls), reachable: async () => up });
    const provider = budgetedProvider(fakeProvider('openai', 'gpt-4o', 40_000, calls), 'analyzer');
    await provider.structured(req);
    await provider.structured(req);
    assert.deepEqual(calls, ['openai', 'ollama']);
    up = false;
    await assert.rejects(provider.structured(req), /did not answer/);
    assert.deepEqual(calls, ['openai', 'ollama']);
    // Without a local model configured, local behaves as stop.
    configureLlmBudget({ ledger });
    await assert.rejects(provider.structured(req), /no local model is configured/);
  });

  it('config: llm.budget is validated, and the fallback is llm.budget.local or the ollama block', () => {
    const base = { workspace_root: root, telegram: { bot_token: 'test-bot-token', allowed_chat_ids: [42] },
      openai: { api_key: 'test-openai-key' } };
    const load = (extra: object) => {
      const result = VigylConfigSchema.safeParse({ ...base, ...extra });
      if (!result.success) throw new Error('refused');
      return result.data;
    };
    const local = load({ llm: { budget: { monthly_usd: 20, on_cap: 'local', local: 'lmstudio:qwen' } } });
    assert.equal(local.llm?.budget?.warn_at, 0.8);
    assert.equal(resolveBudgetFallback(local)?.provider, 'lmstudio');
    const ollama = load({ ollama: { base_url: 'http://127.0.0.1:11434', model: 'llama3.1' }, llm: { budget: { monthly_usd: 20, on_cap: 'local' } } });
    assert.equal(resolveBudgetFallback(ollama)?.provider, 'ollama');
    assert.equal(resolveBudgetFallback(load({ llm: { budget: { monthly_usd: 20 } } })), undefined);
    assert.throws(() => load({ llm: { budget: { monthly_usd: 20, local: 'openai:gpt-4o' } } }), /refused/);
    assert.throws(() => load({ llm: { budget: { monthly_usd: 0 } } }), /refused/);
    assert.throws(() => load({ llm: { budget: { monthly_usd: 5, on_cap: 'spend-more' } } }), /refused/);
  });
});
