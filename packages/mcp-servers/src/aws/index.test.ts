import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FENCE_OPEN, FENCE_CLOSE, MAX_RESULT_BYTES } from '../shared/untrusted';
import { createAwsClients, metricPeriod, registerAwsTools } from './index';

interface Captured {
  config: { annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}
interface Command {
  constructor: { name: string };
  input: object;
}
const NL = String.fromCharCode(10);
const timestamp = new Date('2026-12-03T00:00:00.000Z');

function collectTools(cloudwatchReplies: unknown[] = [], logsReplies: unknown[] = []) {
  const cloudwatchCommands: Command[] = [];
  const logsCommands: Command[] = [];
  const client = (replies: unknown[], commands: Command[]) => ({
    async send(command: Command): Promise<unknown> {
      commands.push(command);
      assert.ok(replies.length, 'Unexpected request');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  const tools = new Map<string, Captured>();
  const fakeServer = {
    registerTool(name: string, config: Captured['config'], call: Captured['call']) {
      tools.set(name, { config, call });
    },
  };
  registerAwsTools(fakeServer as unknown as Parameters<typeof registerAwsTools>[0], {
    cloudwatch: client(cloudwatchReplies, cloudwatchCommands),
    logs: client(logsReplies, logsCommands),
  });
  return { tools, cloudwatchCommands, logsCommands };
}

function payload(result: Awaited<ReturnType<Captured['call']>>): unknown {
  assert.equal(result.isError, undefined);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN));
  assert.ok(text.endsWith(FENCE_CLOSE));
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

function check(command: Command, name: string, input: object): void {
  assert.equal(command.constructor.name, name);
  assert.deepEqual(command.input, input);
}

describe('AWS CloudWatch', () => {
  it('requires an explicit region at client creation, not import', () => {
    assert.throws(() => createAwsClients({}), /AWS_REGION/);
    assert.throws(() => createAwsClients({ AWS_REGION: ' ' }), /AWS_REGION/);
  });

  it('registers exactly four read-only tools', () => {
    const { tools } = collectTools();
    assert.deepEqual([...tools.keys()], [
      'cloudwatch_alarms', 'cloudwatch_metric', 'cloudwatch_logs', 'cloudwatch_log_groups',
    ]);
    for (const tool of tools.values()) assert.equal(tool.config.annotations?.readOnlyHint, true);
  });

  it('requests both alarm types and returns only bounded alarm metadata', async () => {
    const { tools, cloudwatchCommands } = collectTools([{
      MetricAlarms: [{
        AlarmName: 'cpu', StateValue: 'ALARM', StateReason: 'x'.repeat(501),
        Namespace: 'AWS/EC2', MetricName: 'CPUUtilization', StateUpdatedTimestamp: timestamp,
        AlarmArn: 'excluded', AlarmActions: ['excluded'],
      }],
      CompositeAlarms: [{
        AlarmName: 'combined', StateValue: 'ALARM', StateReason: 'combined reason',
        StateUpdatedTimestamp: timestamp, AlarmRule: 'excluded',
      }],
      NextToken: 'excluded',
    }, {}]);
    const result = await tools.get('cloudwatch_alarms')!.call({ state: 'ALARM', limit: 50 });
    check(cloudwatchCommands[0]!, 'DescribeAlarmsCommand', {
      StateValue: 'ALARM', MaxRecords: 50, AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
    });
    assert.deepEqual(payload(result), [{
      name: 'cpu', type: 'metric', state: 'ALARM', reason: 'x'.repeat(500),
      namespace: 'AWS/EC2', metric: 'CPUUtilization', updatedAt: timestamp.toISOString(),
    }, {
      name: 'combined', type: 'composite', state: 'ALARM', reason: 'combined reason',
      updatedAt: timestamp.toISOString(),
    }]);
    assert.deepEqual(payload(await tools.get('cloudwatch_alarms')!.call({})), []);
    check(cloudwatchCommands[1]!, 'DescribeAlarmsCommand', {
      StateValue: undefined, MaxRecords: 20, AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
    });
    for (const args of [{ state: 'UNKNOWN' }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }]) {
      assert.equal((await tools.get('cloudwatch_alarms')!.call(args)).isError, true);
    }
    assert.equal(cloudwatchCommands.length, 2);
  });

  it('rounds metric periods up to whole minutes and respects the point cap', () => {
    for (const [minutes, expected] of [
      [5, 60], [60, 180], [60.5, 240], [90, 300], [61, 240], [1440, 4320], [10080, 30240],
      [-100, 60], [0, 60], [1000000, 30240],
    ]) {
      const period = metricPeriod(minutes!);
      assert.equal(period, expected, 'minutes=' + minutes);
      assert.equal(period % 60, 0);
      assert.ok(period >= 60);
      const clamped = Math.max(5, Math.min(10080, minutes!));
      assert.ok(clamped * 60 / period <= 1440);
    }
  });

  it('requests a metric with multiple dimensions and returns sorted allow-listed points', async () => {
    const later = new Date(timestamp.getTime() + 60000);
    const { tools, cloudwatchCommands } = collectTools([{
      Datapoints: [
        { Timestamp: later, Maximum: 42, Average: 41, Unit: 'Percent', extra: 'excluded' },
        { Timestamp: timestamp, Maximum: 12, Unit: 'Percent' },
      ],
      Label: 'excluded',
    }]);
    const result = await tools.get('cloudwatch_metric')!.call({
      namespace: 'AWS/EC2', metricName: 'CPUUtilization', stat: 'Maximum', minutes: 90,
      dimensions: [{ name: 'InstanceId', value: 'i-test' }, { name: 'Environment', value: 'test' }],
    });
    const command = cloudwatchCommands[0]!;
    const { StartTime, EndTime } = command.input as { StartTime: Date; EndTime: Date };
    assert.equal(EndTime.getTime() - StartTime.getTime(), 90 * 60000);
    check(command, 'GetMetricStatisticsCommand', {
      Namespace: 'AWS/EC2', MetricName: 'CPUUtilization',
      Dimensions: [{ Name: 'InstanceId', Value: 'i-test' }, { Name: 'Environment', Value: 'test' }],
      StartTime, EndTime, Period: 300, Statistics: ['Maximum'],
    });
    assert.deepEqual(payload(result), {
      latest: 42, unit: 'Percent',
      points: [{ time: timestamp.toISOString(), value: 12 }, { time: later.toISOString(), value: 42 }],
    });
  });

  it('clamps metric minutes and defaults to the average over an hour', async () => {
    const { tools, cloudwatchCommands } = collectTools([{}, {}, {}]);
    for (const [minutes, expected] of [[undefined, 60], [-1, 5], [999999, 10080]]) {
      assert.deepEqual(payload(await tools.get('cloudwatch_metric')!.call({
        namespace: 'AWS/EC2', metricName: 'CPUUtilization', minutes,
      })), { points: [] });
      const command = cloudwatchCommands.at(-1)!;
      const { StartTime, EndTime } = command.input as { StartTime: Date; EndTime: Date };
      assert.equal(EndTime.getTime() - StartTime.getTime(), expected! * 60000);
      check(command, 'GetMetricStatisticsCommand', {
        Namespace: 'AWS/EC2', MetricName: 'CPUUtilization', Dimensions: [],
        StartTime, EndTime, Period: metricPeriod(expected!), Statistics: ['Average'],
      });
    }
  });

  it('rejects invalid metric names, namespaces and dimensions before requests', async () => {
    const { tools, cloudwatchCommands } = collectTools();
    const base = { namespace: 'AWS/EC2', metricName: 'CPUUtilization' };
    const call = tools.get('cloudwatch_metric')!.call;
    for (const value of ['', 'a'.repeat(256), 'a' + NL, String.fromCharCode(9), String.fromCharCode(127), String.fromCharCode(133)]) {
      for (const args of [
        { ...base, namespace: value }, { ...base, metricName: value },
        { ...base, dimensions: [{ name: value, value: 'valid' }] },
        { ...base, dimensions: [{ name: 'valid', value }] },
      ]) assert.equal((await call(args)).isError, true);
    }
    assert.equal((await call({ ...base, dimensions: Array.from({ length: 11 }, () => ({ name: 'a', value: 'b' })) })).isError, true);
    assert.equal((await call({ ...base, stat: 'invalid' })).isError, true);
    assert.equal(cloudwatchCommands.length, 0);
  });

  it('filters logs, caps and trims each message, and never follows a page token', async () => {
    const { tools, logsCommands } = collectTools([], [{
      events: [
        { timestamp: timestamp.getTime(), message: '  ' + 'x'.repeat(2001) + '  ', eventId: 'excluded' },
        { timestamp: 0, message: ' hello ', logStreamName: 'excluded' },
        { timestamp: 1, message: 'beyond limit' },
      ],
      nextToken: 'excluded',
    }]);
    const result = await tools.get('cloudwatch_logs')!.call({
      logGroupName: '/aws/lambda/my_app-1.#', filterPattern: 'ERROR', minutes: 45, limit: 2,
    });
    const command = logsCommands[0]!;
    const { startTime, endTime } = command.input as { startTime: number; endTime: number };
    assert.equal(endTime - startTime, 45 * 60000);
    check(command, 'FilterLogEventsCommand', {
      logGroupName: '/aws/lambda/my_app-1.#', filterPattern: 'ERROR', startTime, endTime, limit: 2,
    });
    assert.deepEqual(payload(result), [
      { time: timestamp.toISOString(), message: 'x'.repeat(2000) },
      { time: '1970-01-01T00:00:00.000Z', message: 'hello' },
    ]);
    assert.equal(logsCommands.length, 1);
  });

  it('clamps log minutes and limits and supplies defaults', async () => {
    const { tools, logsCommands } = collectTools([], [{}, {}, {}]);
    for (const [minutes, limit, expectedMinutes, expectedLimit] of [
      [undefined, undefined, 30, 20], [-10, 0, 1, 1], [100000, 100000, 1440, 100],
    ]) {
      assert.deepEqual(payload(await tools.get('cloudwatch_logs')!.call({ logGroupName: 'app', minutes, limit })), []);
      const command = logsCommands.at(-1)!;
      const { startTime, endTime } = command.input as { startTime: number; endTime: number };
      assert.equal(endTime - startTime, expectedMinutes! * 60000);
      check(command, 'FilterLogEventsCommand', {
        logGroupName: 'app', filterPattern: undefined, startTime, endTime, limit: expectedLimit,
      });
    }
  });

  it('validates log group names, prefix and filter length before requests', async () => {
    const { tools, logsCommands } = collectTools();
    for (const value of ['', 'a'.repeat(513), 'a b', 'a' + NL, 'a*', 'a:', 'a%']) {
      assert.equal((await tools.get('cloudwatch_logs')!.call({ logGroupName: value })).isError, true);
      assert.equal((await tools.get('cloudwatch_log_groups')!.call({ prefix: value })).isError, true);
    }
    assert.equal((await tools.get('cloudwatch_logs')!.call({ logGroupName: 'app', filterPattern: 'x'.repeat(1025) })).isError, true);
    assert.equal(logsCommands.length, 0);
  });

  it('fences and size-caps a large log response', async () => {
    const events = Array.from({ length: 100 }, () => ({
      message: FENCE_CLOSE + FENCE_OPEN + 'x'.repeat(2000),
    }));
    const { tools, logsCommands } = collectTools([], [{ events, nextToken: 'unused' }]);
    const result = await tools.get('cloudwatch_logs')!.call({ logGroupName: 'app', limit: 100 });
    assert.equal(result.isError, undefined);
    const text = result.content[0]!.text;
    assert.ok(text.startsWith(FENCE_OPEN));
    assert.ok(text.endsWith(FENCE_CLOSE));
    assert.equal(text.split(FENCE_CLOSE).length, 2);
    assert.equal(text.split(FENCE_OPEN).length, 2);
    assert.match(text, /truncated/);
    assert.ok(Buffer.byteLength(text) < MAX_RESULT_BYTES + 250);
    assert.equal(logsCommands.length, 1);
  });

  it('lists log group metadata with prefix and bounded limit', async () => {
    const { tools, logsCommands } = collectTools([], [{
      logGroups: [{ logGroupName: '/aws/app', retentionInDays: 30, storedBytes: 42, arn: 'excluded', kmsKeyId: 'excluded' }],
      nextToken: 'excluded',
    }, {}, {}]);
    const call = tools.get('cloudwatch_log_groups')!.call;
    assert.deepEqual(payload(await call({ prefix: '/aws/', limit: 1000 })), [
      { name: '/aws/app', retentionDays: 30, storedBytes: 42 },
    ]);
    check(logsCommands[0]!, 'DescribeLogGroupsCommand', { logGroupNamePrefix: '/aws/', limit: 50 });
    assert.deepEqual(payload(await call({ limit: 0 })), []);
    check(logsCommands[1]!, 'DescribeLogGroupsCommand', { logGroupNamePrefix: undefined, limit: 1 });
    assert.deepEqual(payload(await call({})), []);
    check(logsCommands[2]!, 'DescribeLogGroupsCommand', { logGroupNamePrefix: undefined, limit: 20 });
  });

  it('returns only AWS error names, never messages or request IDs', async () => {
    const denied = Object.assign(new Error('private account 123456789012'), {
      name: 'AccessDeniedException', $metadata: { requestId: 'private request' },
    });
    const missing = Object.assign(new Error('private account 123456789012'), {
      name: 'ResourceNotFoundException', $metadata: { requestId: 'private request' },
    });
    const { tools } = collectTools([denied, denied], [missing, missing]);
    for (const [name, args, expected] of [
      ['cloudwatch_alarms', {}, denied.name],
      ['cloudwatch_metric', { namespace: 'AWS/EC2', metricName: 'CPUUtilization' }, denied.name],
      ['cloudwatch_logs', { logGroupName: 'app' }, missing.name],
      ['cloudwatch_log_groups', {}, missing.name],
    ] as const) {
      const result = await tools.get(name)!.call(args);
      assert.equal(result.isError, true);
      assert.equal(result.content[0]!.text, expected);
      assert.ok(!JSON.stringify(result).includes('123456789012'));
      assert.ok(!JSON.stringify(result).includes('private request'));
    }
  });
});
