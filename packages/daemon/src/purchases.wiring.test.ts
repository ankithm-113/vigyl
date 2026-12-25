/**
 * Part 3 feature 179 through the daemon: /purchase asks, a chat can never
 * approve (not even with channels.chat_destructive_approval), the app's
 * paired device can, and only then is the provider called.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { VigylConfig } from './config';
import { VigylDaemon, type ApprovalRequiredResult } from './daemon';
import type { PaymentOrder, PaymentOutcome, PaymentProvider } from './purchases';
import { setPurchaseBudget } from './purchases';
import type { Supervisor } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;

class FakeProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly orders: PaymentOrder[] = [];
  async pay(order: PaymentOrder): Promise<PaymentOutcome> {
    this.orders.push(order);
    return { ok: true, reference: 'ref_wiring01', status: 'succeeded' };
  }
}

function config(extra: Record<string, unknown> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    purchases: {
      enabled: true,
      provider: 'stripe',
      approval_timeout_seconds: 900,
      payees: [{ name: 'certs-vendor', stripe_account: 'acct_TESTONLY01' }],
    },
    ...extra,
  } as unknown as VigylConfig;
}

async function start(extra: Record<string, unknown> = {}): Promise<{ d: VigylDaemon; provider: FakeProvider; pushed: ApprovalRequiredResult[] }> {
  const provider = new FakeProvider();
  const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: noop, refundCommand: noop };
  const supervisor = { parseCommand: async () => { throw new Error('no model in this test'); } };
  const d = new VigylDaemon(config(extra), { supervisor: supervisor as unknown as Supervisor, billing, stateDir: path.join(workspace, '.vigyl'), purchaseProvider: provider });
  const pushed: ApprovalRequiredResult[] = [];
  d.setAppApprovalRoute({ approvers: () => [{ owner: 'phone1' }], push: (result) => pushed.push(result) });
  await d.start();
  daemon = d;
  return { d, provider, pushed };
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p3-purchase-')));
  setPurchaseBudget(path.join(workspace, '.vigyl'), { currency: 'usd', monthly_minor: 10_000, per_purchase_minor: 5_000 });
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('purchases through the daemon', () => {
  it('a chat asks, the chat cannot approve even with chat_destructive_approval, the app pays', async () => {
    const { d, provider, pushed } = await start({ channels: { chat_destructive_approval: true } });
    const asked = await d.handleCommand('/purchase 12.50 usd certs-vendor wildcard certificate -- expires tonight', noop, { owner: 42 });
    assert.equal(asked.status, 'approval_required');
    if (asked.status !== 'approval_required') return;
    assert.equal(pushed.length, 1, 'shown in the app');
    assert.equal(pushed[0]!.approvalId, asked.approvalId);
    // The chat approval rule sees it as destructive, so chats only offer Deny.
    assert.equal(d.approvalRisk(asked.approvalId), 'destructive');

    for (const owner of [42, 'slack:U1', 'api:key_abcdefabcdef', 'dashboard:local']) {
      const refused = await d.approve(asked.approvalId, noop, { owner });
      assert.equal(refused.status, 'rejected', String(owner));
    }
    assert.equal(provider.orders.length, 0);

    const paid = await d.approve(asked.approvalId, noop, { owner: 'phone1' });
    assert.equal(paid.status, 'tool_result');
    assert.equal(provider.orders.length, 1);
    assert.equal(provider.orders[0]!.amountMinor, 1250);

    const listed = await d.handleCommand('/purchases', noop, { owner: 42 });
    assert.equal(listed.status, 'tool_result');
    assert.match(listed.status === 'tool_result' ? listed.text : '', /ref_wiring01/);
  });

  it('a chat may deny, and nothing is paid', async () => {
    const { d, provider } = await start();
    const asked = await d.handleCommand('/purchase 1.00 usd certs-vendor a domain renewal -- renews today', noop, { owner: 42 });
    assert.equal(asked.status, 'approval_required');
    if (asked.status !== 'approval_required') return;
    assert.equal(d.deny(asked.approvalId, { owner: 42 }), true);
    const late = await d.approve(asked.approvalId, noop, { owner: 'phone1' });
    assert.equal(late.status, 'rejected');
    assert.equal(provider.orders.length, 0);
  });

  it('is off without the purchases block', async () => {
    const { d, provider } = await start({ purchases: undefined });
    const asked = await d.handleCommand('/purchase 1.00 usd certs-vendor x -- y', noop, { owner: 42 });
    assert.equal(asked.status, 'rejected');
    assert.equal(provider.orders.length, 0);
  });

  it('scheduled jobs cannot use /purchase', async () => {
    const { d } = await start();
    const asked = await d.handleCommand('/purchase 1.00 usd certs-vendor x -- y', noop, { owner: 42, unattended: true });
    assert.equal(asked.status, 'rejected');
  });
});
