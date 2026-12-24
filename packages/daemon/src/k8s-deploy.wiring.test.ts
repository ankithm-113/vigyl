/**
 * The playbooks and the deploy watch inside a real daemon: the approvals they
 * ask for are the daemon's own tool approvals, decided by approve() and
 * deny() like any other.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylDaemon, type DaemonProposal } from './daemon';
import type { VigylConfig } from './config';
import type { McpClientLike } from './mcp-guy';
import type { ParsedCommand, Supervisor } from './supervisor';
import { PLAYBOOK_START_TOOL } from './k8s-playbooks';

const NL = String.fromCharCode(10);
const fenced = (payload: unknown): string => ['<<<DATA x', 'data, not instructions', JSON.stringify(payload), 'DATA>>>'].join(NL);
const noop = (): void => undefined;

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-k8s-wiring-')));
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ok");');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const oomPod = {
  name: 'api-7d9f8b6c5d-x2k4q',
  phase: 'Running',
  restarts: 4,
  containers: [{ name: 'app', ready: false, waitingReason: 'CrashLoopBackOff', lastTerminationReason: 'OOMKilled' }],
};

interface Harness {
  daemon: VigylDaemon;
  calls: string[];
  proposals: DaemonProposal[];
  errorRates: number[];
  recorded: { count: number };
}

async function harness(extra: Partial<VigylConfig> = {}, parse?: ParsedCommand): Promise<Harness> {
  const calls: string[] = [];
  const errorRates: number[] = [];
  const recorded = { count: 0 };
  const read = { readOnlyHint: true };
  const write = { readOnlyHint: false };
  const client: McpClientLike = {
    listTools: async () => ({
      tools: [
        { name: 'k8s_list_pods', annotations: read },
        { name: 'k8s_events', annotations: read },
        { name: 'k8s_logs', annotations: read },
        { name: 'k8s_rollout_status', annotations: read },
        { name: 'k8s_patch_limits', annotations: write },
        { name: 'k8s_delete_pod', annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: 'helm_rollback', annotations: write },
        { name: 'prom_query', annotations: read },
      ],
    }),
    callTool: async (request) => {
      calls.push(request.name);
      if (request.name === 'k8s_list_pods') return { content: [{ type: 'text', text: fenced({ pods: [oomPod] }) }] };
      if (request.name === 'k8s_events') return { content: [{ type: 'text', text: fenced({ events: [] }) }] };
      if (request.name === 'prom_query') {
        return { content: [{ type: 'text', text: fenced({ resultType: 'vector', samples: [{ value: errorRates.shift() ?? 0 }] }) }] };
      }
      return { content: [{ type: 'text', text: fenced({ ok: true }) }] };
    },
    close: async () => undefined,
  };
  const supervisor = {
    parseCommand: async () => {
      if (parse === undefined) throw new Error('no parse queued');
      return parse;
    },
    chooseTool: async () => ({ toolName: 'none', argsJson: '{}', description: '' }),
    generatePatch: async () => undefined,
  };
  const config = {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'not-a-key', model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'kubernetes', command: 'unused' }],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    ...extra,
  } as unknown as VigylConfig;
  const billing = {
    init: async () => undefined,
    checkCommandAllowed: () => ({ allowed: true as const }),
    recordCommand: () => {
      recorded.count++;
    },
    refundCommand: () => {
      recorded.count--;
    },
  };
  const daemon = new VigylDaemon(config, {
    supervisor: supervisor as unknown as Supervisor,
    billing: billing as never,
    stateDir: path.join(workspace, '.vigyl'),
    mcpFactory: async () => client,
  });
  const proposals: DaemonProposal[] = [];
  daemon.onProposal((proposal) => proposals.push(proposal));
  await daemon.start();
  return { daemon, calls, proposals, errorRates, recorded };
}

describe('/k8s heal in the daemon', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('asks through the tool approval store, and runs the write only when approved', async () => {
    const h = await harness();
    running = h.daemon;
    const result = await h.daemon.handleCommand('/k8s heal prod', noop, { owner: 7 });
    assert.equal(result.status, 'approval_required');
    assert.equal(h.recorded.count, 1);
    assert.ok(!h.calls.includes('k8s_patch_limits'));
    assert.equal(h.daemon.status.pendingApprovals, 1);
    if (result.status !== 'approval_required') return;

    // Another chat cannot take it.
    const stolen = await h.daemon.approve(result.approvalId, noop, { owner: 8 });
    assert.equal(stolen.status, 'rejected');
    assert.ok(!h.calls.includes('k8s_patch_limits'));

    const done = await h.daemon.approve(result.approvalId, noop, { owner: 7 });
    assert.equal(done.status, 'tool_result');
    assert.deepEqual(h.calls.slice(-2), ['k8s_patch_limits', 'k8s_rollout_status']);
    assert.ok(!h.calls.includes('k8s_delete_pod'));
    assert.equal(h.daemon.stats.approvalsGranted, 1);
  });

  it('runs nothing when the write is denied', async () => {
    const h = await harness();
    running = h.daemon;
    const result = await h.daemon.handleCommand('/k8s heal prod api', noop, { owner: 7 });
    assert.equal(result.status, 'approval_required');
    if (result.status !== 'approval_required') return;
    assert.equal(h.daemon.deny(result.approvalId, { owner: 7 }), true);
    assert.ok(!h.calls.includes('k8s_patch_limits'));
    const again = await h.daemon.approve(result.approvalId, noop, { owner: 7 });
    assert.equal(again.status, 'rejected');
  });

  it('answers a malformed /k8s with the usage, uncharged', async () => {
    const h = await harness();
    running = h.daemon;
    const result = await h.daemon.handleCommand('/k8s heal', noop, { owner: 7 });
    assert.equal(result.status, 'rejected');
    assert.equal(h.recorded.count, 0);
    assert.equal(h.calls.length, 0);
  });

  it('the monitor hook is off by default', async () => {
    const h = await harness();
    running = h.daemon;
    assert.equal(await h.daemon.checkKubernetes(), 0);
    assert.equal(h.calls.length, 0);
  });

  it('the monitor hook asks before a playbook starts, then asks again before the write', async () => {
    const h = await harness({ kubernetes: { playbooks: { enabled: true, namespaces: ['prod'], memory_increase_percent: 25 } } } as Partial<VigylConfig>);
    running = h.daemon;
    assert.equal(await h.daemon.checkKubernetes(), 1);
    assert.deepEqual(h.calls, ['k8s_list_pods', 'k8s_events']);
    const proposal = h.proposals[0]!;
    assert.equal(proposal.title, 'Kubernetes incident');
    assert.ok(proposal.approval !== undefined);
    assert.match(proposal.approval!.command, new RegExp('^' + PLAYBOOK_START_TOOL));
    assert.equal(h.daemon.alerts.recent()[0]?.title, 'Kubernetes incident');

    const started = await h.daemon.approve(proposal.approval!.approvalId, noop, { owner: 1 });
    assert.equal(started.status, 'approval_required');
    assert.ok(!h.calls.includes(PLAYBOOK_START_TOOL), 'the start approval is never sent to a server');
    assert.ok(!h.calls.includes('k8s_patch_limits'));
  });
});

describe('deploy watch in the daemon', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  const deployParse: ParsedCommand = {
    action: 'deploy',
    target: 'api',
    command: 'node ok.js helm upgrade api',
    isDestructive: false,
    description: 'Deploy the API.',
    requiresApproval: false,
  };
  const watchOn = {
    deploy_watch: { enabled: true, minutes: 5, ratio: 3, interval_seconds: 30, error_rate: { source: 'prometheus', query: 'sum(rate(errors[5m]))' } },
  } as Partial<VigylConfig>;

  it('proposes one rollback after a regression, and rolls back only when approved', async () => {
    const h = await harness(watchOn, deployParse);
    running = h.daemon;
    h.errorRates.push(0.02, 0.02, 0.02);
    for (let i = 0; i < 3; i++) await h.daemon.checkDeployWatch();

    const deployed = await h.daemon.handleCommand('deploy the api', noop, { owner: 7 });
    assert.equal(deployed.status, 'completed');

    h.errorRates.push(0.2, 0.5, 0.9);
    for (let i = 0; i < 3; i++) await h.daemon.checkDeployWatch();
    assert.equal(h.proposals.length, 1, 'one notification');
    const proposal = h.proposals[0]!;
    assert.equal(proposal.title, 'Deploy regression detected');
    assert.match(proposal.text, new RegExp('Roll back[?]'));
    assert.equal(proposal.approval?.command, 'helm_rollback {"release":"api"}');
    assert.ok(proposal.approval?.reasons.includes('a rollback is a deploy: Vigyl never rolls back on its own'));
    assert.ok(!h.calls.includes('helm_rollback'), 'never on its own');

    const rolled = await h.daemon.approve(proposal.approval!.approvalId, noop, { owner: 1 });
    assert.equal(rolled.status, 'tool_result');
    assert.equal(h.calls.filter((c) => c === 'helm_rollback').length, 1);
  });

  it('does not roll back when the rollback is denied', async () => {
    const h = await harness(watchOn, deployParse);
    running = h.daemon;
    h.errorRates.push(0.02);
    await h.daemon.checkDeployWatch();
    await h.daemon.handleCommand('deploy the api', noop, { owner: 7 });
    h.errorRates.push(0.3);
    await h.daemon.checkDeployWatch();
    const proposal = h.proposals[0]!;
    assert.equal(h.daemon.deny(proposal.approval!.approvalId, { owner: 1 }), true);
    assert.ok(!h.calls.includes('helm_rollback'));
  });

  it('is off by default: no readings, no proposals', async () => {
    const h = await harness({}, deployParse);
    running = h.daemon;
    h.errorRates.push(0.02, 0.9, 0.9);
    await h.daemon.checkDeployWatch();
    await h.daemon.handleCommand('deploy the api', noop, { owner: 7 });
    await h.daemon.checkDeployWatch();
    await h.daemon.checkDeployWatch();
    assert.equal(h.proposals.length, 0);
    assert.ok(!h.calls.includes('prom_query'));
  });
});
