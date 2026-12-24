import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, payload } from '../shared/fake-http.helper.test';
import { ec2Error, fakeAwsCredentials, startAwsFake, type AwsFakeReply, type AwsSeen } from '../shared/aws-fake.helper.test';
import { FINDING_TTL_MS, FindingStore, TOOL_RISKS, createReaperApi, registerReaperTools, stoppedSince } from './index';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const OLD = '2026-11-01 09:30:00 GMT';
const RECENT = '2026-12-19 09:30:00 GMT';

function instance(id: string, reason: string, volumes: Array<[string, boolean]> = []): string {
  return '<item><instanceId>' + id + '</instanceId><instanceType>t3.large</instanceType>' +
    '<instanceState><code>80</code><name>stopped</name></instanceState>' +
    '<stateTransitionReason>User initiated (' + reason + ')</stateTransitionReason>' +
    '<blockDeviceMapping>' + volumes.map(([v, del]) =>
      '<item><deviceName>/dev/xvda</deviceName><ebs><volumeId>' + v + '</volumeId><deleteOnTermination>' + del + '</deleteOnTermination></ebs></item>').join('') +
    '</blockDeviceMapping><tagSet><item><key>Name</key><value>web-' + id + '</value></item></tagSet></item>';
}

function volume(id: string, size: number, type: string, status: string, attachedTo = ''): string {
  return '<item><volumeId>' + id + '</volumeId><size>' + size + '</size><volumeType>' + type + '</volumeType>' +
    '<createTime>2026-10-01T00:00:00.000Z</createTime><status>' + status + '</status>' +
    '<attachmentSet>' + (attachedTo ? '<item><instanceId>' + attachedTo + '</instanceId></item>' : '') + '</attachmentSet></item>';
}

const INSTANCES = '<DescribeInstancesResponse><reservationSet><item><instancesSet>' +
  instance('i-0aaa', OLD, [['vol-root', true], ['vol-data', false]]) + instance('i-0bbb', RECENT) +
  '<item><instanceId>i-0ccc</instanceId><instanceState><name>stopped</name></instanceState><stateTransitionReason></stateTransitionReason></item>' +
  '</instancesSet></item></reservationSet></DescribeInstancesResponse>';
const VOLUMES = '<DescribeVolumesResponse><volumeSet>' +
  volume('vol-root', 8, 'gp3', 'in-use', 'i-0aaa') + volume('vol-data', 100, 'gp2', 'in-use', 'i-0aaa') +
  volume('vol-free', 50, 'gp3', 'available') + volume('vol-used', 20, 'gp3', 'in-use', 'i-0zzz') +
  '</volumeSet></DescribeVolumesResponse>';
const ADDRESSES = '<DescribeAddressesResponse><addressesSet>' +
  '<item><publicIp>198.51.100.7</publicIp><allocationId>eipalloc-0free</allocationId><domain>vpc</domain></item>' +
  '<item><publicIp>198.51.100.8</publicIp><allocationId>eipalloc-0used</allocationId><associationId>eipassoc-1</associationId><domain>vpc</domain></item>' +
  '</addressesSet></DescribeAddressesResponse>';
const LB_IDLE = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/idle/1';
const LB_BUSY = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/busy/2';
const LBS = '<DescribeLoadBalancersResponse><DescribeLoadBalancersResult><LoadBalancers>' +
  '<member><LoadBalancerArn>' + LB_IDLE + '</LoadBalancerArn><LoadBalancerName>idle</LoadBalancerName><Type>application</Type><CreatedTime>2026-09-01T00:00:00Z</CreatedTime></member>' +
  '<member><LoadBalancerArn>' + LB_BUSY + '</LoadBalancerArn><LoadBalancerName>busy</LoadBalancerName><Type>network</Type><CreatedTime>2026-09-01T00:00:00Z</CreatedTime></member>' +
  '</LoadBalancers></DescribeLoadBalancersResult></DescribeLoadBalancersResponse>';
const TGS = '<DescribeTargetGroupsResponse><DescribeTargetGroupsResult><TargetGroups>' +
  '<member><TargetGroupArn>tg-idle</TargetGroupArn><LoadBalancerArns><member>' + LB_IDLE + '</member></LoadBalancerArns></member>' +
  '<member><TargetGroupArn>tg-busy</TargetGroupArn><LoadBalancerArns><member>' + LB_BUSY + '</member></LoadBalancerArns></member>' +
  '</TargetGroups></DescribeTargetGroupsResult></DescribeTargetGroupsResponse>';

function health(state: string): string {
  return '<DescribeTargetHealthResponse><DescribeTargetHealthResult><TargetHealthDescriptions>' +
    '<member><TargetHealth><State>' + state + '</State></TargetHealth></member>' +
    '</TargetHealthDescriptions></DescribeTargetHealthResult></DescribeTargetHealthResponse>';
}

/** One fake answering both EC2 and ELB actions; `override` can replace any reply. */
function handler(override: (req: AwsSeen) => AwsFakeReply | undefined = () => undefined) {
  return (req: AwsSeen): AwsFakeReply => {
    const custom = override(req);
    if (custom) return custom;
    const p = req.params;
    if (p.DryRun === 'true') return { status: 412, xml: ec2Error('DryRunOperation') };
    switch (p.Action) {
      case 'DescribeInstances':
        return { xml: INSTANCES };
      case 'DescribeVolumes':
        return p['VolumeId.1'] === 'vol-free'
          ? { xml: '<DescribeVolumesResponse><volumeSet>' + volume('vol-free', 50, 'gp3', 'available') + '</volumeSet></DescribeVolumesResponse>' }
          : { xml: VOLUMES };
      case 'DescribeAddresses':
        return { xml: ADDRESSES };
      case 'DescribeLoadBalancers':
        return { xml: LBS };
      case 'DescribeTargetGroups':
        return { xml: TGS };
      case 'DescribeTargetHealth':
        return { xml: health(p.TargetGroupArn === 'tg-busy' ? 'healthy' : 'unhealthy') };
      case 'CreateSnapshot':
        return { xml: '<CreateSnapshotResponse><snapshotId>snap-0' + p.VolumeId + '</snapshotId></CreateSnapshotResponse>' };
      case 'DeleteVolume':
        return { xml: '<DeleteVolumeResponse><return>true</return></DeleteVolumeResponse>' };
      case 'TerminateInstances':
        return { xml: '<TerminateInstancesResponse><instancesSet><item><currentState><name>shutting-down</name></currentState></item></instancesSet></TerminateInstancesResponse>' };
      case 'ReleaseAddress':
        return { xml: '<ReleaseAddressResponse><return>true</return></ReleaseAddressResponse>' };
      default:
        return { status: 400, xml: ec2Error('InvalidAction') };
    }
  };
}

async function setup(override?: (req: AwsSeen) => AwsFakeReply | undefined) {
  const fake = await startAwsFake(handler(override));
  let clock = NOW;
  const api = createReaperApi({ AWS_REGION: 'us-east-1' }, {
    credentials: async () => fakeAwsCredentials(), endpoints: { ec2: fake.url, elb: fake.url }, now: () => clock,
  });
  const tools = captureTools((s) => registerReaperTools(s, api, new FindingStore(), () => clock));
  return {
    fake,
    tools,
    advance(ms: number) { clock += ms; },
    actions: () => fake.seen.map((s) => s.action + (s.params.DryRun === 'true' ? ' (dry run)' : '')),
  };
}

describe('reaper', () => {
  it('tags find read and delete destructive', () => {
    const tools = captureTools((s) => registerReaperTools(s, createReaperApi({ AWS_REGION: 'us-east-1' })));
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.reaper_delete, 'destructive');
  });

  it('reads when an instance stopped from its transition reason', () => {
    assert.equal(stoppedSince('User initiated (2026-11-01 09:30:00 GMT)'), Date.UTC(2026, 10, 1, 9, 30, 0));
    assert.equal(stoppedSince('Client.UserInitiatedShutdown'), undefined);
  });

  it('finds the idle resources with estimated monthly costs', async () => {
    const t = await setup();
    try {
      const data = payload(await t.tools.get('reaper_find_idle')!.call({ older_than_days: 7 }));
      const byId = new Map(data.items.map((i: { id: string }) => [i.id, i]));
      assert.deepEqual([...byId.keys()].sort(), ['eipalloc-0free', 'i-0aaa', LB_IDLE, 'vol-free'].sort());
      // 8 GB gp3 + 100 GB gp2 attached to the stopped instance.
      assert.equal((byId.get('i-0aaa') as { estimatedMonthlyUsd: number }).estimatedMonthlyUsd, 10.64);
      assert.equal((byId.get('vol-free') as { estimatedMonthlyUsd: number }).estimatedMonthlyUsd, 4);
      assert.equal((byId.get('eipalloc-0free') as { estimatedMonthlyUsd: number }).estimatedMonthlyUsd, 3.65);
      assert.equal((byId.get(LB_IDLE) as { estimatedMonthlyUsd: number }).estimatedMonthlyUsd, 16.43);
      assert.match(data.priceNote, /estimate/i);
      assert.ok(data.notes.some((n: string) => n.includes('did not say when they stopped')));
      assert.ok(!t.fake.seen.some((s) => ['DeleteVolume', 'TerminateInstances', 'ReleaseAddress', 'CreateSnapshot'].includes(s.action)));
    } finally {
      await t.fake.close();
    }
  });

  it('refuses an id it did not report, and changes nothing', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({});
      const before = t.fake.seen.length;
      for (const id of ['vol-used', 'vol-made-up', 'i-0bbb']) {
        assert.match(errorText(await t.tools.get('reaper_delete')!.call({ resource_id: id })), /not in a reaper_find_idle result/);
      }
      assert.equal(t.fake.seen.length, before);
    } finally {
      await t.fake.close();
    }
  });

  it('refuses an id once the find result is over an hour old', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({});
      t.advance(FINDING_TTL_MS + 1);
      assert.match(errorText(await t.tools.get('reaper_delete')!.call({ resource_id: 'vol-free' })), /last hour/);
    } finally {
      await t.fake.close();
    }
  });

  it('refuses to delete load balancers', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({});
      assert.match(errorText(await t.tools.get('reaper_delete')!.call({ resource_id: LB_IDLE })), /reported only/);
    } finally {
      await t.fake.close();
    }
  });

  it('volume: re-checks, dry runs, snapshots, then deletes; and only once', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({ kinds: ['unattached_volumes'] });
      const start = t.fake.seen.length;
      const data = payload(await t.tools.get('reaper_delete')!.call({ resource_id: 'vol-free' }));
      assert.deepEqual(t.actions().slice(start), ['DescribeVolumes', 'DeleteVolume (dry run)', 'CreateSnapshot', 'DeleteVolume']);
      assert.equal(data.snapshot, 'snap-0vol-free');
      assert.deepEqual(data.dryRun, { result: 'DryRunOperation', status: 412 });
      assert.match(errorText(await t.tools.get('reaper_delete')!.call({ resource_id: 'vol-free' })), /not in a reaper_find_idle result/);
    } finally {
      await t.fake.close();
    }
  });

  it('skip_snapshot deletes without a snapshot', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({ kinds: ['unattached_volumes'] });
      const start = t.fake.seen.length;
      const data = payload(await t.tools.get('reaper_delete')!.call({ resource_id: 'vol-free', skip_snapshot: true }));
      assert.deepEqual(t.actions().slice(start), ['DescribeVolumes', 'DeleteVolume (dry run)', 'DeleteVolume']);
      assert.match(data.snapshot, /skipped/);
    } finally {
      await t.fake.close();
    }
  });

  it('a failed dry run stops before any snapshot or delete', async () => {
    const t = await setup((req) => (req.params.DryRun === 'true' ? { status: 403, xml: ec2Error('UnauthorizedOperation') } : undefined));
    try {
      await t.tools.get('reaper_find_idle')!.call({ kinds: ['unattached_volumes'] });
      const start = t.fake.seen.length;
      const text = errorText(await t.tools.get('reaper_delete')!.call({ resource_id: 'vol-free' }));
      assert.match(text, /UnauthorizedOperation/);
      assert.ok(!text.includes('123456789012'), 'AWS message relayed');
      assert.deepEqual(t.actions().slice(start), ['DescribeVolumes', 'DeleteVolume (dry run)']);
    } finally {
      await t.fake.close();
    }
  });

  it('instance: snapshots the volumes that terminate with it, then terminates', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({ kinds: ['stopped_instances'] });
      const start = t.fake.seen.length;
      const data = payload(await t.tools.get('reaper_delete')!.call({ resource_id: 'i-0aaa' }));
      assert.deepEqual(t.actions().slice(start), ['DescribeInstances', 'TerminateInstances (dry run)', 'CreateSnapshot', 'TerminateInstances']);
      assert.deepEqual(data.snapshots, [{ volume: 'vol-root', snapshot: 'snap-0vol-root' }]);
      assert.deepEqual(data.keptVolumes, ['vol-data']);
      assert.equal(data.state, 'shutting-down');
    } finally {
      await t.fake.close();
    }
  });

  it('Elastic IP: dry run, then release by allocation id', async () => {
    const t = await setup();
    try {
      await t.tools.get('reaper_find_idle')!.call({ kinds: ['unattached_eips'] });
      const start = t.fake.seen.length;
      payload(await t.tools.get('reaper_delete')!.call({ resource_id: 'eipalloc-0free' }));
      assert.deepEqual(t.actions().slice(start), ['DescribeAddresses', 'ReleaseAddress (dry run)', 'ReleaseAddress']);
      assert.equal(t.fake.seen[t.fake.seen.length - 1]!.params.AllocationId, 'eipalloc-0free');
    } finally {
      await t.fake.close();
    }
  });

  it('needs AWS_REGION', async () => {
    const tools = captureTools((s) => registerReaperTools(s, createReaperApi({})));
    assert.match(errorText(await tools.get('reaper_find_idle')!.call({})), /AWS_REGION/);
  });
});
