#!/usr/bin/env node
/**
 * Idle resource reaper (Month 15, feature 44), AWS.
 *
 * reaper_find_idle (read) lists stopped EC2 instances, unattached EBS volumes,
 * load balancers with no healthy target and unattached Elastic IPs, each with
 * a rough monthly cost where the API gives a size. reaper_delete
 * (destructive, always approved by a person) removes ONE resource, and only
 * one this server reported in the last hour: an id the model made up, or one
 * from an old result, is refused. Before deleting it checks the resource is
 * still idle, runs the call with DryRun=true and reports that result, and
 * snapshots volumes first unless skip_snapshot is set. Load balancers are
 * reported only; deleting one is left to a person in the console.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  AwsError, awsCredentialSource, awsQuery, xmlAll, xmlChild, xmlText,
  type AwsClientOptions, type CredentialSource, type XmlNode,
} from '../shared/aws-http';
import { parseServiceUrl, printable } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-reaper';
const NL = String.fromCharCode(10);
const DAY_MS = 86_400_000;
const EC2_VERSION = '2016-11-15';
const ELB_VERSION = '2015-12-01';

export const FINDING_TTL_MS = 60 * 60 * 1000;
export const MAX_PAGES = 5;
export const MAX_TARGET_GROUP_CHECKS = 50;
export const MAX_FINDINGS_KEPT = 2000;
export const MAX_INSTANCE_SNAPSHOTS = 8;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  reaper_find_idle: 'read',
  reaper_delete: 'destructive',
});

/**
 * Rough monthly list prices in USD (us-east-1, on demand, 730 hours), for an
 * order of magnitude only: every figure is labelled an estimate. EBS is per
 * GB-month; snapshots, IOPS and throughput above the baseline are not counted.
 */
export const PRICE_TABLE = Object.freeze({
  ebsPerGbMonth: Object.freeze({ gp3: 0.08, gp2: 0.10, io1: 0.125, io2: 0.125, st1: 0.045, sc1: 0.015, standard: 0.05 } as Record<string, number>),
  elasticIpMonth: 3.65,
  loadBalancerMonth: Object.freeze({ application: 16.43, network: 16.43, gateway: 9.13 } as Record<string, number>),
});
export const PRICE_NOTE = 'Estimated monthly cost from a rough us-east-1 list-price table (EBS per GB-month, $0.005/hour per public IPv4 address, load balancer hourly base only). An estimate, not a bill: use the cost tools for real spend.';

export type Kind = 'stopped_instance' | 'unattached_volume' | 'idle_load_balancer' | 'unattached_eip';
const KINDS = ['stopped_instances', 'unattached_volumes', 'idle_load_balancers', 'unattached_eips'] as const;

export interface Finding {
  kind: Kind;
  id: string;
  name?: string;
  estimatedMonthlyUsd?: number;
  details: Record<string, unknown>;
}

/** Find results, kept for an hour; reaper_delete acts only on an id found here. */
export class FindingStore {
  private readonly items = new Map<string, { finding: Finding; until: number }>();

  remember(findings: readonly Finding[], now: number): void {
    for (const [id, entry] of this.items) if (entry.until <= now) this.items.delete(id);
    for (const finding of findings) {
      this.items.delete(finding.id);
      this.items.set(finding.id, { finding, until: now + FINDING_TTL_MS });
    }
    while (this.items.size > MAX_FINDINGS_KEPT) this.items.delete(this.items.keys().next().value!);
  }

  get(id: string, now: number): Finding | undefined {
    const entry = this.items.get(id);
    if (!entry) return undefined;
    if (entry.until <= now) {
      this.items.delete(id);
      return undefined;
    }
    return entry.finding;
  }

  forget(id: string): void {
    this.items.delete(id);
  }
}

export type AwsQuery = (service: 'ec2' | 'elb', params: Record<string, string>) =>
  Promise<{ ok: boolean; status: number; code: string; xml?: XmlNode }>;

export interface ReaperApi {
  region: string;
  configError: string;
  query: AwsQuery;
}

export interface ReaperOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Test only: replaces the AWS credential chain. */
  credentials?: CredentialSource;
  /** Test only: point the fixed EC2 and ELB hosts at fakes. Never read from the environment. */
  endpoints?: Partial<Record<'ec2' | 'elb', string>>;
}

/** us-east-1, eu-west-2, ap-southeast-1 and the like. */
export function isRegion(value: string): boolean {
  if (value.length < 6 || value.length > 30 || !value.includes('-')) return false;
  for (const char of value) if (!((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-')) return false;
  return !value.startsWith('-') && !value.endsWith('-');
}

export function createReaperApi(env: Record<string, string | undefined> = process.env, options: ReaperOptions = {}): ReaperApi {
  const region = env.AWS_REGION?.trim() ?? '';
  let configError = '';
  if (!region) configError = 'AWS_REGION is not set.';
  else if (!isRegion(region)) configError = 'AWS_REGION is not a region name such as us-east-1.';
  const base = (key: 'ec2' | 'elb', fixed: string): string => {
    const override = options.endpoints?.[key];
    return override ? parseServiceUrl('endpoint ' + key, override) : fixed;
  };
  const client: AwsClientOptions = {
    credentials: options.credentials ?? awsCredentialSource(env, region || 'us-east-1'),
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    now: options.now,
  };
  const endpoints = {
    ec2: { service: 'ec2', region, url: base('ec2', 'https://ec2.' + region + '.amazonaws.com') },
    elb: { service: 'elasticloadbalancing', region, url: base('elb', 'https://elasticloadbalancing.' + region + '.amazonaws.com') },
  };
  return {
    region,
    configError,
    query: (service, params) => {
      if (configError) throw new AwsError(configError);
      return awsQuery(endpoints[service], client, { ...params, Version: service === 'ec2' ? EC2_VERSION : ELB_VERSION });
    },
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function tagName(item: XmlNode): string | undefined {
  for (const tag of xmlAll(item, ['tagSet', 'item'])) if (xmlText(tag, 'key') === 'Name') return xmlText(tag, 'value', 200);
  return undefined;
}

/** When a stopped instance stopped, from "User initiated (2026-11-01 10:00:00 GMT)", or undefined. */
export function stoppedSince(reason: string | undefined): number | undefined {
  if (!reason) return undefined;
  const open = reason.lastIndexOf('(');
  const close = reason.indexOf(' GMT)', open);
  if (open < 0 || close < 0) return undefined;
  const stamp = reason.slice(open + 1, close).trim();
  if (stamp.length !== 19) return undefined;
  const ms = Date.parse(stamp.slice(0, 10) + 'T' + stamp.slice(11) + 'Z');
  return Number.isFinite(ms) ? ms : undefined;
}

function rejected(what: string, reply: { status: number; code: string }): AwsError {
  const head = what + ' was refused by AWS (HTTP ' + reply.status + (reply.code ? ': ' + reply.code : '') + ').';
  if (reply.code === 'UnauthorizedOperation' || reply.status === 403) {
    return new AwsError(head + ' The credentials lack a permission for this call (see docs/REAPER.md).');
  }
  return new AwsError(head);
}

async function ok(api: ReaperApi, service: 'ec2' | 'elb', params: Record<string, string>): Promise<XmlNode> {
  const reply = await api.query(service, params);
  if (!reply.ok || !reply.xml) throw rejected(params.Action ?? 'The call', reply);
  return reply.xml;
}

/** Follow nextToken (EC2) or NextMarker (ELB) up to MAX_PAGES pages. */
async function pages(
  api: ReaperApi,
  service: 'ec2' | 'elb',
  params: Record<string, string>,
  next: (xml: XmlNode) => string | undefined,
): Promise<{ docs: XmlNode[]; more: boolean }> {
  const docs: XmlNode[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const xml = await ok(api, service, token ? { ...params, [service === 'ec2' ? 'NextToken' : 'Marker']: token } : params);
    docs.push(xml);
    token = next(xml);
    if (!token) return { docs, more: false };
  }
  return { docs, more: true };
}

const ec2Next = (xml: XmlNode): string | undefined => xmlText(xml, 'nextToken', 4000) || undefined;
const elbNext = (xml: XmlNode): string | undefined => {
  const result = xml.children.find((c) => c.name.endsWith('Result'));
  return xmlText(result, 'NextMarker', 4000) || undefined;
};

function volumeCost(sizeGb: number, type: string): number | undefined {
  const price = PRICE_TABLE.ebsPerGbMonth[type];
  return price !== undefined && Number.isFinite(sizeGb) && sizeGb > 0 ? round(sizeGb * price) : undefined;
}

interface Volume { id: string; size: number; type: string; status: string; createdAt?: number; attachedTo: string[]; name?: string }

async function describeVolumes(api: ReaperApi, extra: Record<string, string> = {}): Promise<{ volumes: Volume[]; more: boolean }> {
  const { docs, more } = await pages(api, 'ec2', { Action: 'DescribeVolumes', ...(Object.keys(extra).length ? extra : { MaxResults: '500' }) }, ec2Next);
  const volumes = docs.flatMap((doc) => xmlAll(doc, ['volumeSet', 'item'])).map((item) => {
    const created = Date.parse(xmlText(item, 'createTime') ?? '');
    return {
      id: xmlText(item, 'volumeId', 100) ?? '',
      size: Number(xmlText(item, 'size')),
      type: xmlText(item, 'volumeType', 20) ?? '',
      status: xmlText(item, 'status', 20) ?? '',
      createdAt: Number.isFinite(created) ? created : undefined,
      attachedTo: xmlAll(item, ['attachmentSet', 'item']).map((a) => xmlText(a, 'instanceId', 100) ?? '').filter(Boolean),
      name: tagName(item),
    };
  });
  return { volumes: volumes.filter((v) => v.id), more };
}

interface Instance { id: string; type: string; state: string; reason?: string; name?: string; volumes: Array<{ id: string; deleteOnTermination: boolean }> }

function parseInstances(docs: XmlNode[]): Instance[] {
  return docs
    .flatMap((doc) => xmlAll(doc, ['reservationSet', 'item', 'instancesSet', 'item']))
    .map((item) => ({
      id: xmlText(item, 'instanceId', 100) ?? '',
      type: xmlText(item, 'instanceType', 40) ?? '',
      state: xmlText(xmlChild(item, 'instanceState'), 'name', 20) ?? '',
      reason: xmlText(item, 'stateTransitionReason', 200),
      name: tagName(item),
      volumes: xmlAll(item, ['blockDeviceMapping', 'item']).map((m) => {
        const ebs = xmlChild(m, 'ebs');
        return { id: xmlText(ebs, 'volumeId', 100) ?? '', deleteOnTermination: xmlText(ebs, 'deleteOnTermination') === 'true' };
      }).filter((v) => v.id),
    }))
    .filter((i) => i.id);
}

export async function findIdle(
  api: ReaperApi,
  olderThanDays: number,
  kinds: ReadonlySet<string>,
  now: number,
): Promise<{ findings: Finding[]; notes: string[] }> {
  const cutoff = now - olderThanDays * DAY_MS;
  const findings: Finding[] = [];
  const notes: string[] = [];
  const needVolumes = kinds.has('unattached_volumes') || kinds.has('stopped_instances');
  const volumeList = needVolumes ? await describeVolumes(api) : { volumes: [], more: false };
  if (volumeList.more) notes.push('More volumes than ' + MAX_PAGES + ' pages; the list is partial.');
  const volumes = new Map(volumeList.volumes.map((v) => [v.id, v]));

  if (kinds.has('stopped_instances')) {
    const { docs, more } = await pages(api, 'ec2', {
      Action: 'DescribeInstances', 'Filter.1.Name': 'instance-state-name', 'Filter.1.Value.1': 'stopped', MaxResults: '500',
    }, ec2Next);
    if (more) notes.push('More stopped instances than ' + MAX_PAGES + ' pages; the list is partial.');
    let unknown = 0;
    for (const instance of parseInstances(docs)) {
      const since = stoppedSince(instance.reason);
      if (since === undefined) {
        unknown += 1;
        continue;
      }
      if (since > cutoff) continue;
      const attached = instance.volumes.map((v) => volumes.get(v.id)).filter((v): v is Volume => v !== undefined);
      const costs = attached.map((v) => volumeCost(v.size, v.type));
      findings.push({
        kind: 'stopped_instance',
        id: instance.id,
        ...(instance.name ? { name: instance.name } : {}),
        ...(costs.length && costs.every((c) => c !== undefined) ? { estimatedMonthlyUsd: round(costs.reduce<number>((s, c) => s + (c ?? 0), 0)) } : {}),
        details: {
          instanceType: instance.type,
          stoppedSince: new Date(since).toISOString(),
          volumes: attached.map((v) => ({ id: v.id, sizeGb: v.size, type: v.type })),
          costNote: 'A stopped instance is not billed; its EBS volumes are.',
        },
      });
    }
    if (unknown > 0) notes.push(unknown + ' stopped instance(s) left out: AWS did not say when they stopped.');
  }

  if (kinds.has('unattached_volumes')) {
    for (const v of volumeList.volumes) {
      if (v.status !== 'available' || v.attachedTo.length > 0) continue;
      if (v.createdAt === undefined || v.createdAt > cutoff) continue;
      const cost = volumeCost(v.size, v.type);
      findings.push({
        kind: 'unattached_volume',
        id: v.id,
        ...(v.name ? { name: v.name } : {}),
        ...(cost !== undefined ? { estimatedMonthlyUsd: cost } : {}),
        details: { sizeGb: v.size, type: v.type, createdAt: new Date(v.createdAt).toISOString() },
      });
    }
  }

  if (kinds.has('unattached_eips')) {
    const xml = await ok(api, 'ec2', { Action: 'DescribeAddresses' });
    for (const item of xmlAll(xml, ['addressesSet', 'item'])) {
      if (xmlText(item, 'associationId') || xmlText(item, 'instanceId') || xmlText(item, 'networkInterfaceId')) continue;
      const allocation = xmlText(item, 'allocationId', 100);
      const ip = xmlText(item, 'publicIp', 60);
      const id = allocation || ip;
      if (!id) continue;
      findings.push({
        kind: 'unattached_eip',
        id,
        ...(tagName(item) ? { name: tagName(item)! } : {}),
        estimatedMonthlyUsd: PRICE_TABLE.elasticIpMonth,
        details: { publicIp: ip, domain: xmlText(item, 'domain', 20) },
      });
    }
  }

  if (kinds.has('idle_load_balancers')) {
    const lbs = await pages(api, 'elb', { Action: 'DescribeLoadBalancers', PageSize: '400' }, elbNext);
    const groups = await pages(api, 'elb', { Action: 'DescribeTargetGroups', PageSize: '400' }, elbNext);
    if (lbs.more || groups.more) notes.push('More load balancers or target groups than ' + MAX_PAGES + ' pages; the list is partial.');
    const byLb = new Map<string, string[]>();
    for (const tg of groups.docs.flatMap((d) => xmlAll(d, ['DescribeTargetGroupsResult', 'TargetGroups', 'member']))) {
      const arn = xmlText(tg, 'TargetGroupArn', 400);
      if (!arn) continue;
      for (const lb of xmlAll(tg, ['LoadBalancerArns', 'member'])) {
        const lbArn = lb.text.trim();
        byLb.set(lbArn, [...(byLb.get(lbArn) ?? []), arn]);
      }
    }
    let checks = 0;
    let unchecked = 0;
    for (const lb of lbs.docs.flatMap((d) => xmlAll(d, ['DescribeLoadBalancersResult', 'LoadBalancers', 'member']))) {
      const arn = xmlText(lb, 'LoadBalancerArn', 400);
      if (!arn) continue;
      const created = Date.parse(xmlText(lb, 'CreatedTime') ?? '');
      if (!Number.isFinite(created) || created > cutoff) continue;
      const tgs = byLb.get(arn) ?? [];
      let healthy = 0;
      let skipped = false;
      for (const tg of tgs) {
        if (checks >= MAX_TARGET_GROUP_CHECKS) {
          skipped = true;
          break;
        }
        checks += 1;
        const health = await ok(api, 'elb', { Action: 'DescribeTargetHealth', TargetGroupArn: tg });
        healthy += xmlAll(health, ['DescribeTargetHealthResult', 'TargetHealthDescriptions', 'member'])
          .filter((m) => xmlText(xmlChild(m, 'TargetHealth'), 'State') === 'healthy').length;
        if (healthy > 0) break;
      }
      if (skipped) {
        unchecked += 1;
        continue;
      }
      if (healthy > 0) continue;
      const type = xmlText(lb, 'Type', 20) ?? '';
      const price = PRICE_TABLE.loadBalancerMonth[type];
      findings.push({
        kind: 'idle_load_balancer',
        id: arn,
        name: xmlText(lb, 'LoadBalancerName', 100),
        ...(price !== undefined ? { estimatedMonthlyUsd: price } : {}),
        details: { type, createdAt: new Date(created).toISOString(), targetGroups: tgs.length, healthyTargets: 0 },
      });
    }
    if (unchecked > 0) notes.push(unchecked + ' load balancer(s) not checked: more than ' + MAX_TARGET_GROUP_CHECKS + ' target groups.');
  }

  return { findings, notes };
}

/** DryRun=true first: AWS answers DryRunOperation when the real call would succeed. */
async function dryRun(api: ReaperApi, params: Record<string, string>): Promise<{ result: string; status: number }> {
  const reply = await api.query('ec2', { ...params, DryRun: 'true' });
  if (!reply.ok && reply.code === 'DryRunOperation') return { result: 'DryRunOperation', status: reply.status };
  if (reply.ok) throw new AwsError('The dry run of ' + params.Action + ' was not treated as a dry run by AWS; nothing was changed. Not continuing.');
  throw rejected('The dry run of ' + params.Action, reply);
}

async function snapshot(api: ReaperApi, volumeId: string): Promise<string> {
  const xml = await ok(api, 'ec2', {
    Action: 'CreateSnapshot',
    VolumeId: volumeId,
    Description: 'Vigyl reaper: taken before deleting ' + volumeId,
    'TagSpecification.1.ResourceType': 'snapshot',
    'TagSpecification.1.Tag.1.Key': 'vigyl:reaper',
    'TagSpecification.1.Tag.1.Value': volumeId,
  });
  const id = xmlText(xml, 'snapshotId', 100);
  if (!id) throw new AwsError('CreateSnapshot returned no snapshot id; the volume was not deleted.');
  return id;
}

const findSchema = z.object({
  older_than_days: z.number().int().min(1).max(365).default(7),
  kinds: z.array(z.enum(KINDS)).min(1).max(4).optional(),
});
const deleteSchema = z.object({
  resource_id: z.string().min(1).max(400).refine((v) => printable(v) && !v.includes(' ')),
  skip_snapshot: z.boolean().default(false),
});

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof AwsError ? error.message : 'The AWS request failed.');
}

export function registerReaperTools(
  server: McpServer,
  api: ReaperApi,
  store: FindingStore = new FindingStore(),
  now: () => number = Date.now,
): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool('reaper_find_idle', {
    title: 'Find idle AWS resources',
    description: 'List stopped EC2 instances (stopped at least older_than_days, default 7), unattached EBS volumes and load balancers with no healthy target (created at least that long ago), and unattached Elastic IPs, in AWS_REGION, with an estimated monthly cost. Results are kept for 1 hour for reaper_delete.',
    inputSchema: findSchema.shape,
  }, async (raw: never) => {
    const parsed = findSchema.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('older_than_days is 1-365; kinds is a list of ' + KINDS.join(', ') + '.');
    if (api.configError) return errorResult(api.configError);
    try {
      const at = now();
      const { findings, notes } = await findIdle(api, parsed.data.older_than_days, new Set(parsed.data.kinds ?? KINDS), at);
      store.remember(findings, at);
      const total = findings.reduce((s, f) => s + (f.estimatedMonthlyUsd ?? 0), 0);
      return dataResult('idle aws resources', {
        region: api.region,
        olderThanDays: parsed.data.older_than_days,
        count: findings.length,
        estimatedMonthlyUsdTotal: round(total),
        items: findings,
        ...(notes.length ? { notes } : {}),
        priceNote: PRICE_NOTE,
        deletableUntil: new Date(at + FINDING_TTL_MS).toISOString(),
      });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('reaper_delete', {
    title: 'Delete one idle AWS resource',
    description: 'Delete ONE resource that reaper_find_idle reported in the last hour: terminate a stopped instance, delete an unattached volume or release an unattached Elastic IP. It checks the resource is still idle, runs a DryRun first and reports it, and snapshots the volume (or the instance volumes that would be deleted with it) first unless skip_snapshot is true. Load balancers are reported only. Cannot be undone.',
    inputSchema: deleteSchema.shape,
  }, async (raw: never) => {
    const parsed = deleteSchema.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('resource_id must be an id exactly as reaper_find_idle reported it.');
    if (api.configError) return errorResult(api.configError);
    const { resource_id: id, skip_snapshot: skipSnapshot } = parsed.data;
    const finding = store.get(id, now());
    if (!finding) {
      return errorResult('Refused: ' + id.slice(0, 120) + ' is not in a reaper_find_idle result from the last hour. Run reaper_find_idle, then delete one of the ids it reports.');
    }
    if (finding.kind === 'idle_load_balancer') {
      return errorResult('Load balancers are reported only: check its listeners and DNS, then delete it in the AWS console.');
    }
    try {
      if (finding.kind === 'unattached_volume') {
        const current = await describeVolumes(api, { 'VolumeId.1': id });
        const volume = current.volumes[0];
        if (!volume || volume.status !== 'available' || volume.attachedTo.length > 0) {
          store.forget(id);
          return errorResult('Refused: ' + id + ' is no longer an unattached volume. Nothing was changed.');
        }
        const dry = await dryRun(api, { Action: 'DeleteVolume', VolumeId: id });
        const snapshotId = skipSnapshot ? undefined : await snapshot(api, id);
        await ok(api, 'ec2', { Action: 'DeleteVolume', VolumeId: id });
        store.forget(id);
        return dataResult('reaper delete', {
          deleted: id, kind: finding.kind, dryRun: dry,
          snapshot: snapshotId ?? 'skipped (skip_snapshot was set)',
          ...(snapshotId ? { snapshotNote: 'The snapshot keeps the volume data from the moment it was started; it finishes in the background.' } : {}),
        });
      }

      if (finding.kind === 'stopped_instance') {
        const instance = parseInstances([await ok(api, 'ec2', { Action: 'DescribeInstances', 'InstanceId.1': id })])[0];
        if (!instance || instance.state !== 'stopped') {
          store.forget(id);
          return errorResult('Refused: ' + id + ' is no longer stopped. Nothing was changed.');
        }
        const dry = await dryRun(api, { Action: 'TerminateInstances', 'InstanceId.1': id });
        const doomed = instance.volumes.filter((v) => v.deleteOnTermination);
        const snapshots: Array<{ volume: string; snapshot: string }> = [];
        if (!skipSnapshot) {
          if (doomed.length > MAX_INSTANCE_SNAPSHOTS) {
            return errorResult('Refused: ' + id + ' has ' + doomed.length + ' volumes that terminate with it; snapshot them yourself, or set skip_snapshot.');
          }
          for (const v of doomed) snapshots.push({ volume: v.id, snapshot: await snapshot(api, v.id) });
        }
        const xml = await ok(api, 'ec2', { Action: 'TerminateInstances', 'InstanceId.1': id });
        const state = xmlText(xmlChild(xmlAll(xml, ['instancesSet', 'item'])[0], 'currentState'), 'name', 20);
        store.forget(id);
        return dataResult('reaper delete', {
          terminated: id, kind: finding.kind, dryRun: dry, state,
          snapshots: skipSnapshot ? 'skipped (skip_snapshot was set)' : snapshots,
          keptVolumes: instance.volumes.filter((v) => !v.deleteOnTermination).map((v) => v.id),
        });
      }

      // unattached_eip: an allocation id (VPC) or, for EC2-Classic, the public IP.
      const isAllocation = id.startsWith('eipalloc-');
      const key: Record<string, string> = isAllocation ? { 'AllocationId.1': id } : { 'PublicIp.1': id };
      const xml = await ok(api, 'ec2', { Action: 'DescribeAddresses', ...key });
      const address = xmlAll(xml, ['addressesSet', 'item'])[0];
      if (!address || xmlText(address, 'associationId') || xmlText(address, 'instanceId') || xmlText(address, 'networkInterfaceId')) {
        store.forget(id);
        return errorResult('Refused: ' + id + ' is no longer an unattached Elastic IP. Nothing was changed.');
      }
      const params: Record<string, string> = isAllocation ? { Action: 'ReleaseAddress', AllocationId: id } : { Action: 'ReleaseAddress', PublicIp: id };
      const dry = await dryRun(api, params);
      await ok(api, 'ec2', params);
      store.forget(id);
      return dataResult('reaper delete', { released: id, kind: finding.kind, dryRun: dry });
    } catch (error) {
      return failure(error);
    }
  });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerReaperTools(server, createReaperApi());
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
