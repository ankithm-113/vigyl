import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEPLOY_TOOLS,
  DeployWatch,
  isDeployCommand,
  latestNumber,
  mcpErrorRateSource,
  planRollback,
  previousHistoryId,
  type DeployEvent,
  type HealthReading,
  type RegressionNotice,
  type RollbackHub,
} from './deploy-watch';
import { DeployWatchConfigSchema } from './config';
import type { McpTool, McpToolCall } from './mcp-guy';

const NL = String.fromCharCode(10);
const fenced = (payload: unknown): string => ['<<<DATA x', 'data, not instructions', JSON.stringify(payload), 'DATA>>>'].join(NL);

function tool(name: string, readOnly: boolean): McpTool {
  return { name, description: name, serverId: 'srv', inputSchema: {}, readOnly, destructive: false };
}

function fakeHub(tools: McpTool[], answers: Record<string, string> = {}): RollbackHub & { calls: McpToolCall[] } {
  const calls: McpToolCall[] = [];
  return {
    calls,
    findTool: (name) => tools.find((t) => t.name === name),
    callTool: async (call) => {
      calls.push(call);
      return { text: answers[call.tool] ?? fenced({}), isError: false };
    },
  };
}

interface Harness {
  watch: DeployWatch;
  notices: RegressionNotice[];
  clock: { now: number };
  /** The next reading the fake source gives. */
  next: HealthReading;
  reads: number;
  plans: Array<{ deploy: DeployEvent; lastGood: DeployEvent | undefined }>;
}

function harness(options: { enabled?: boolean; minutes?: number; ratio?: number } = {}): Harness {
  const h = { notices: [], clock: { now: 0 }, next: {}, reads: 0, plans: [] } as unknown as Harness;
  h.watch = new DeployWatch({
    enabled: options.enabled ?? true,
    minutes: options.minutes ?? 5,
    ratio: options.ratio ?? 3,
    sources: [
      async () => {
        h.reads += 1;
        return h.next;
      },
    ],
    now: () => h.clock.now,
    notify: (notice) => {
      h.notices.push(notice);
    },
    planRollback: async (deploy, lastGood) => {
      h.plans.push({ deploy, lastGood });
      return { call: { tool: 'vercel_redeploy', serverId: 'vercel', args: { deploymentId: 'dpl_good' }, description: 'redeploy dpl_good' }, hint: 'redeploy dpl_good' };
    },
  });
  return h;
}

async function reading(h: Harness, next: HealthReading, advanceMs = 30_000): Promise<void> {
  h.next = next;
  h.clock.now += advanceMs;
  await h.watch.tick();
}

const deploy: DeployEvent = { kind: 'tool', tool: 'vercel_redeploy', args: { deploymentId: 'dpl_new' }, resultText: fenced({ id: 'dpl_new2' }) };
const up = (name: string, latencyMs = 50) => ({ name, up: true, detail: 'HTTP 200', latencyMs });
const down = (name: string) => ({ name, up: false, detail: 'HTTP 502' });

describe('deploy watch config', () => {
  it('is off by default, five minutes, three times the baseline', () => {
    const config = DeployWatchConfigSchema.parse({});
    assert.equal(config.enabled, false);
    assert.equal(config.minutes, 5);
    assert.equal(config.ratio, 3);
    assert.equal(config.error_rate, undefined);
  });

  it('refuses nonsense', () => {
    assert.ok(!DeployWatchConfigSchema.safeParse({ ratio: 1 }).success);
    assert.ok(!DeployWatchConfigSchema.safeParse({ minutes: 0 }).success);
    assert.ok(!DeployWatchConfigSchema.safeParse({ error_rate: { source: 'grafana', query: 'x' } }).success);
    assert.ok(!DeployWatchConfigSchema.safeParse({ auto_rollback: true }).success, 'there is no switch for rolling back on its own');
  });
});

describe('what counts as a deploy', () => {
  it('knows the deploy tools', () => {
    assert.deepEqual([...DEPLOY_TOOLS].sort(), ['argocd_sync', 'helm_upgrade', 'k8s_apply', 'railway_deploy', 'vercel_redeploy']);
  });

  it('takes the supervisor classification and the well-known commands', () => {
    assert.ok(isDeployCommand({ action: 'deploy', command: 'make ship' }));
    assert.ok(isDeployCommand({ command: 'kubectl -n prod apply -f k8s/' }));
    assert.ok(isDeployCommand({ command: 'helm upgrade api ./chart' }));
    assert.ok(isDeployCommand({ command: 'vercel --prod' }));
    assert.ok(isDeployCommand({ command: 'npm run deploy' }));
    assert.ok(!isDeployCommand({ action: 'build', command: 'npm test' }));
    assert.ok(!isDeployCommand({ command: 'kubectl get pods' }));
    assert.ok(!isDeployCommand({ command: 'cat deploy.log' }));
  });
});

describe('the watch', () => {
  it('does nothing while disabled', async () => {
    const h = harness({ enabled: false });
    h.watch.deployed(deploy);
    await reading(h, { errorRate: 100 });
    assert.equal(h.watch.watching, false);
    assert.equal(h.reads, 0);
    assert.equal(h.notices.length, 0);
  });

  it('flags an error rate of 3x the pre-deploy baseline, once', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) await reading(h, { errorRate: 0.02 });
    h.watch.deployed(deploy);
    await reading(h, { errorRate: 0.05 });
    assert.equal(h.notices.length, 0, '2.5x is not 3x');
    await reading(h, { errorRate: 0.07 });
    assert.equal(h.notices.length, 1);
    const notice = h.notices[0]!;
    assert.equal(notice.title, 'Deploy regression detected');
    assert.match(notice.text, new RegExp('3.5x the 0.02 before the deploy'));
    assert.match(notice.text, new RegExp('Roll back[?]'));
    assert.equal(notice.rollback.call?.tool, 'vercel_redeploy');

    await reading(h, { errorRate: 0.5 });
    await reading(h, { errorRate: 0.9 });
    assert.equal(h.notices.length, 1, 'one notification per deploy');
    assert.equal(h.watch.noticeCount, 1);
  });

  it('compares with the readings from before the deploy, not after', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) await reading(h, { errorRate: 0.1 });
    h.watch.deployed(deploy);
    // The regression is immediate: had the baseline been taken after, it would hide.
    await reading(h, { errorRate: 0.35 });
    assert.equal(h.notices.length, 1);
  });

  it('treats a zero baseline as the floor, so a little noise is not a regression', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await reading(h, { errorRate: 0 });
    h.watch.deployed(deploy);
    await reading(h, { errorRate: 0.02 });
    assert.equal(h.notices.length, 0);
    await reading(h, { errorRate: 0.04 });
    assert.equal(h.notices.length, 1);
  });

  it('flags a probe that was healthy and fails twice in a row', async () => {
    const h = harness();
    await reading(h, { probes: [up('api'), down('old')] });
    h.watch.deployed(deploy);
    await reading(h, { probes: [down('api'), down('old')] });
    await reading(h, { probes: [up('api'), down('old')] });
    await reading(h, { probes: [down('api'), down('old')] });
    assert.equal(h.notices.length, 0, 'one failure, a recovery, one failure');
    await reading(h, { probes: [down('api'), down('old')] });
    assert.equal(h.notices.length, 1);
    assert.match(h.notices[0]!.reason, new RegExp('^api was up before the deploy'));
  });

  it('flags latency at 3x the baseline twice in a row', async () => {
    const h = harness();
    await reading(h, { probes: [up('api', 100)] });
    h.watch.deployed(deploy);
    await reading(h, { probes: [up('api', 320)] });
    assert.equal(h.notices.length, 0);
    await reading(h, { probes: [up('api', 400)] });
    assert.equal(h.notices.length, 1);
  });

  it('stops watching after the window, and remembers the deploy as good', async () => {
    const h = harness({ minutes: 5 });
    for (let i = 0; i < 3; i++) await reading(h, { errorRate: 0.02 });
    h.watch.deployed(deploy);
    for (let i = 0; i < 11; i++) await reading(h, { errorRate: 0.03 });
    assert.equal(h.watch.watching, false, '11 readings 30 s apart outlast 5 minutes');
    await reading(h, { errorRate: 0.5 });
    assert.equal(h.notices.length, 0, "a regression after the window is not this deploy's");

    // The next deploy of the same thing regresses: the good one is offered as the way back.
    for (let i = 0; i < 5; i++) await reading(h, { errorRate: 0.02 });
    const second: DeployEvent = { ...deploy, args: { deploymentId: 'dpl_bad' } };
    h.watch.deployed(second);
    await reading(h, { errorRate: 0.2 });
    assert.equal(h.notices.length, 1);
    assert.equal(h.plans[0]?.lastGood, deploy);
  });

  it('uses the first reading after the deploy when nothing was read before', async () => {
    const h = harness();
    h.watch.deployed(deploy);
    await reading(h, { errorRate: 0.02 });
    await reading(h, { errorRate: 0.1 });
    assert.equal(h.notices.length, 1);
  });

  it('survives a failing source', async () => {
    const notices: RegressionNotice[] = [];
    const watch = new DeployWatch({
      enabled: true,
      minutes: 5,
      ratio: 3,
      sources: [async () => { throw new Error('prometheus down'); }],
      notify: (n) => { notices.push(n); },
      planRollback: async () => ({ hint: 'x' }),
    });
    watch.deployed(deploy);
    await watch.tick();
    await watch.tick();
    assert.equal(notices.length, 0);
  });
});

describe('the rollback proposal', () => {
  it('reads ArgoCD history and proposes the previous id, calling nothing that changes anything', async () => {
    const hub = fakeHub([tool('argocd_app_history', true), tool('argocd_rollback', false)], {
      argocd_app_history: fenced([{ id: 7, revision: 'c' }, { id: 6, revision: 'b' }, { id: 5, revision: 'a' }]),
    });
    const plan = await planRollback({ kind: 'tool', tool: 'argocd_sync', args: { name: 'shop' } }, undefined, hub);
    assert.equal(plan.call?.tool, 'argocd_rollback');
    assert.deepEqual(plan.call?.args, { name: 'shop', id: 6 });
    assert.deepEqual(hub.calls.map((c) => c.tool), ['argocd_app_history']);
  });

  it('does not read ArgoCD history through a tool that is not read-only', async () => {
    const hub = fakeHub([tool('argocd_app_history', false), tool('argocd_rollback', false)]);
    const plan = await planRollback({ kind: 'tool', tool: 'argocd_sync', args: { name: 'shop' } }, undefined, hub);
    assert.equal(plan.call, undefined);
    assert.equal(hub.calls.length, 0);
    assert.match(plan.hint, new RegExp('argocd app rollback shop'));
  });

  it('proposes helm_rollback, a Vercel redeploy of the last good deployment, and hints for the rest', async () => {
    const hub = fakeHub([tool('helm_rollback', false), tool('vercel_redeploy', false)]);
    const helm = await planRollback({ kind: 'tool', tool: 'helm_upgrade', args: { preview_id: 'p1' }, resultText: fenced({ release: 'api', namespace: 'prod' }) }, undefined, hub);
    assert.deepEqual(helm.call?.args, { release: 'api', namespace: 'prod' });

    const helmCommand = await planRollback({ kind: 'command', command: 'helm upgrade --install api ./chart' }, undefined, hub);
    assert.equal(helmCommand.call?.tool, 'helm_rollback');
    assert.deepEqual(helmCommand.call?.args, { release: 'api' });

    const noGood = await planRollback(deploy, undefined, hub);
    assert.equal(noGood.call, undefined, 'no deployment known to be good: no guess');
    const withGood = await planRollback(deploy, deploy, hub);
    assert.deepEqual(withGood.call?.args, { deploymentId: 'dpl_new2' });

    const railway = await planRollback({ kind: 'tool', tool: 'railway_deploy', args: { serviceId: 's', environmentId: 'e' } }, undefined, hub);
    assert.equal(railway.call, undefined);

    const apply = await planRollback({ kind: 'tool', tool: 'k8s_apply', args: {}, resultText: fenced({ kind: 'Deployment', name: 'api', namespace: 'prod' }) }, undefined, hub);
    assert.equal(apply.call, undefined, 'no k8s_rollout_undo tool');
    assert.match(apply.hint, new RegExp('kubectl rollout undo deployment/api'));
    assert.equal(hub.calls.length, 0);
  });

  it('uses k8s_rollout_undo when the Kubernetes server offers it', async () => {
    const hub = fakeHub([tool('k8s_rollout_undo', false)]);
    const plan = await planRollback({ kind: 'tool', tool: 'k8s_apply', args: { namespace: 'prod' }, resultText: fenced({ kind: 'Deployment', name: 'api' }) }, undefined, hub);
    assert.deepEqual(plan.call?.args, { deployment: 'api', namespace: 'prod' });
  });

  it('picks the previous history id', () => {
    assert.equal(previousHistoryId(fenced([{ id: 1 }, { id: 3 }, { id: 2 }])), 2);
    assert.equal(previousHistoryId(fenced([{ id: 1 }])), undefined);
  });
});

describe('error rate from Prometheus or Datadog', () => {
  it('reads the newest number from either answer', () => {
    assert.equal(latestNumber({ resultType: 'vector', samples: [{ value: 0.05 }] }), 0.05);
    assert.equal(latestNumber({ resultType: 'scalar', value: '0.5' }), 0.5);
    assert.equal(latestNumber({ series: [{ points: [['t1', 0.1], ['t2', 0.2], ['t3', null]] }] }), 0.2);
    assert.equal(latestNumber({ series: [] }), undefined);
  });

  it('calls only a read-only query tool', async () => {
    const hub = fakeHub([tool('prom_query', true)], { prom_query: fenced({ resultType: 'vector', samples: [{ value: 0.07 }] }) });
    const source = mcpErrorRateSource(hub, { source: 'prometheus', query: 'sum(rate(errors[5m]))' });
    assert.deepEqual(await source?.(), { errorRate: 0.07 });
    assert.deepEqual(hub.calls[0]?.args, { query: 'sum(rate(errors[5m]))' });

    const writer = fakeHub([tool('prom_query', false)]);
    assert.deepEqual(await mcpErrorRateSource(writer, { source: 'prometheus', query: 'x' })?.(), {});
    assert.equal(writer.calls.length, 0);
    assert.equal(mcpErrorRateSource(fakeHub([]), { source: 'datadog', query: 'x' }), undefined);
  });
});
