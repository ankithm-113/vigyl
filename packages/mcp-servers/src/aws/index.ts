#!/usr/bin/env node
/** AWS MCP server: read-only CloudWatch alarms, metrics and logs. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CloudWatchClient, DescribeAlarmsCommand, GetMetricStatisticsCommand,
  type DescribeAlarmsCommandOutput, type GetMetricStatisticsCommandOutput,
} from '@aws-sdk/client-cloudwatch';
import {
  CloudWatchLogsClient, DescribeLogGroupsCommand, FilterLogEventsCommand,
  type DescribeLogGroupsCommandOutput, type FilterLogEventsCommandOutput,
} from '@aws-sdk/client-cloudwatch-logs';

import { dataResult, errorResult } from '../shared/untrusted';
import { withRisks, type Risk } from '../shared/risk';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-aws';
const VERSION = SERVER_VERSION;

interface Client<Command> {
  send(command: Command): Promise<unknown>;
}

interface AwsClients {
  cloudwatch: Client<DescribeAlarmsCommand | GetMetricStatisticsCommand>;
  logs: Client<DescribeLogGroupsCommand | FilterLogEventsCommand>;
}

export function createAwsClients(env: Record<string, string | undefined> = process.env): AwsClients {
  const region = env.AWS_REGION?.trim();
  if (!region) throw new Error('AWS_REGION is not set.');
  // The SDK resolves credentials through its default provider chain.
  return {
    cloudwatch: new CloudWatchClient({ region }),
    logs: new CloudWatchLogsClient({ region }),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function boundedInteger(value: number, min: number, max: number): number {
  return Math.floor(clamp(value, min, max));
}

export function metricPeriod(minutes: number): number {
  const seconds = clamp(minutes, 5, 10080) * 60;
  // Standard metrics require whole-minute periods. Round up to about 20 points
  // and keep the request below the 1440-datapoint limit.
  return Math.max(60, Math.ceil(seconds / 20 / 60) * 60, Math.ceil(seconds / 1440 / 60) * 60);
}

function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

function validLogGroup(value: string): boolean {
  const allowed = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/#-';
  for (const char of value) if (!allowed.includes(char)) return false;
  return true;
}

const metricString = z.string().min(1).max(255).refine(printable);
const logGroupSchema = z.string().min(1).max(512).refine(validLogGroup);
const alarmsSchema = z.object({
  state: z.enum(['OK', 'ALARM', 'INSUFFICIENT_DATA']).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const metricSchema = z.object({
  namespace: metricString,
  metricName: metricString,
  dimensions: z.array(z.object({ name: metricString, value: metricString })).max(10).optional(),
  minutes: z.number().default(60),
  stat: z.enum(['Average', 'Sum', 'Maximum', 'Minimum', 'SampleCount']).default('Average'),
});
const logsSchema = z.object({
  logGroupName: logGroupSchema,
  filterPattern: z.string().max(1024).optional(),
  minutes: z.number().default(30),
  limit: z.number().default(20),
});
const groupsSchema = z.object({
  prefix: logGroupSchema.optional(),
  limit: z.number().default(20),
});

function failure(error: unknown): ToolResult {
  const name = error instanceof Error ? error.name : undefined;
  // Do not relay SDK messages or request metadata (they can contain account IDs).
  return errorResult(typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(name) ? name : 'AWS request failed.');
}

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  cloudwatch_alarms: 'read',
  cloudwatch_metric: 'read',
  cloudwatch_logs: 'read',
  cloudwatch_log_groups: 'read',
};

export function registerAwsTools(server: McpServer, clients: AwsClients): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool(
    'cloudwatch_alarms',
    {
      title: 'List CloudWatch alarms',
      description: 'Read metric and composite alarms, optionally filtered by state (default 20, max 50).',
      inputSchema: alarmsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = alarmsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid alarm state or limit.');
      const { state, limit } = parsed.data;
      try {
        const res = await clients.cloudwatch.send(new DescribeAlarmsCommand({
          StateValue: state,
          MaxRecords: limit,
          AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
        })) as DescribeAlarmsCommandOutput;
        const alarms = [
          ...(res.MetricAlarms ?? []).map(a => ({
            name: a.AlarmName, type: 'metric', state: a.StateValue,
            reason: a.StateReason?.slice(0, 500), namespace: a.Namespace, metric: a.MetricName,
            updatedAt: a.StateUpdatedTimestamp?.toISOString(),
          })),
          ...(res.CompositeAlarms ?? []).map(a => ({
            name: a.AlarmName, type: 'composite', state: a.StateValue,
            reason: a.StateReason?.slice(0, 500), updatedAt: a.StateUpdatedTimestamp?.toISOString(),
          })),
        ];
        return dataResult('cloudwatch alarms', alarms.slice(0, limit));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'cloudwatch_metric',
    {
      title: 'Get CloudWatch metric statistics',
      description: 'Read a metric over the last 5 to 10080 minutes (default 60), with about 20 data points.',
      inputSchema: metricSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = metricSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid metric query.');
      const { namespace, metricName, dimensions, stat } = parsed.data;
      const minutes = clamp(parsed.data.minutes, 5, 10080);
      const endTime = new Date();
      const startTime = new Date(endTime.getTime() - minutes * 60 * 1000);
      try {
        const res = await clients.cloudwatch.send(new GetMetricStatisticsCommand({
          Namespace: namespace,
          MetricName: metricName,
          Dimensions: (dimensions ?? []).map(d => ({ Name: d.name, Value: d.value })),
          StartTime: startTime,
          EndTime: endTime,
          Period: metricPeriod(minutes),
          Statistics: [stat],
        })) as GetMetricStatisticsCommandOutput;
        const sorted = [...(res.Datapoints ?? [])].sort(
          (a, b) => (a.Timestamp?.getTime() ?? 0) - (b.Timestamp?.getTime() ?? 0),
        );
        const points = sorted.map(p => ({ time: p.Timestamp?.toISOString(), value: p[stat] }));
        return dataResult('cloudwatch metric', {
          latest: points[points.length - 1]?.value,
          unit: sorted[sorted.length - 1]?.Unit,
          points,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'cloudwatch_logs',
    {
      title: 'Search recent CloudWatch logs',
      description: 'Read one page of recent log events (default 30 minutes, 20 events, max 100 events).',
      inputSchema: logsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = logsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid log group name or log query.');
      const { logGroupName, filterPattern } = parsed.data;
      const minutes = clamp(parsed.data.minutes, 1, 1440);
      const limit = boundedInteger(parsed.data.limit, 1, 100);
      const endTime = Date.now();
      try {
        const res = await clients.logs.send(new FilterLogEventsCommand({
          logGroupName, filterPattern, startTime: Math.floor(endTime - minutes * 60 * 1000), endTime, limit,
        })) as FilterLogEventsCommandOutput;
        // Never follow nextToken, even if AWS returns fewer events than requested.
        const events = (res.events ?? []).slice(0, limit).map(e => ({
          time: typeof e.timestamp === 'number' ? new Date(e.timestamp).toISOString() : undefined,
          message: e.message?.trim().slice(0, 2000),
        }));
        return dataResult('cloudwatch logs', events);
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'cloudwatch_log_groups',
    {
      title: 'List CloudWatch log groups',
      description: 'Read log group metadata, optionally filtered by name prefix (default 20, max 50).',
      inputSchema: groupsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = groupsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid log group query.');
      const limit = boundedInteger(parsed.data.limit, 1, 50);
      try {
        const res = await clients.logs.send(new DescribeLogGroupsCommand({
          logGroupNamePrefix: parsed.data.prefix, limit,
        })) as DescribeLogGroupsCommandOutput;
        return dataResult('cloudwatch log groups', (res.logGroups ?? []).slice(0, limit).map(g => ({
          name: g.logGroupName, retentionDays: g.retentionInDays, storedBytes: g.storedBytes,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const clients = createAwsClients();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerAwsTools(server, clients);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + String.fromCharCode(10));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof Error && error.message === 'AWS_REGION is not set.'
      ? 'AWS_REGION is not set.' : 'AWS startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + String.fromCharCode(10));
    process.exit(1);
  });
}
