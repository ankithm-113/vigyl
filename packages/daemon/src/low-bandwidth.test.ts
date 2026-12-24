/**
 * Low-bandwidth results (part 2, feature 71): the summarizer, the per-device
 * cache, and the protocol field end to end through a live server.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';
import {
  FULL_OUTPUT_PER_DEVICE,
  FullOutputCache,
  LOGS_REPLY_MAX_CHARS,
  applyLowBandwidth,
  logsReplyText,
  summarizeOutput,
} from './low-bandwidth';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  parseClientMessage,
  sign,
  type AuthorizedDevice,
  type WsDaemonLike,
} from './ws-server';

const NL = String.fromCharCode(10);

function numbered(count: number): string {
  return Array.from({ length: count }, (_, i) => 'line ' + (i + 1)).join(NL) + NL;
}

describe('summarizeOutput', () => {
  it('keeps the first and last five lines and counts the rest', () => {
    const result = summarizeOutput(numbered(100));
    assert.ok(result);
    const shown = result.text.split(NL);
    assert.deepEqual(shown.slice(0, 5), ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
    assert.deepEqual(shown.slice(-5), ['line 96', 'line 97', 'line 98', 'line 99', 'line 100']);
    assert.match(shown[5] ?? '', /90 more lines/);
    assert.deepEqual(result.summary, { totalLines: 100, omittedLines: 90 });
  });

  it('leaves short output alone', () => {
    assert.equal(summarizeOutput('ok' + NL), null);
    assert.equal(summarizeOutput(numbered(10)), null);
  });

  it('cuts very long lines even when there are few of them', () => {
    const result = summarizeOutput('x'.repeat(5000));
    assert.ok(result);
    assert.equal(result.summary.omittedLines, 0);
    assert.ok(result.text.length <= 200);
  });

  it('says "1 more line" for a single omitted line', () => {
    assert.match(summarizeOutput(numbered(11))?.text ?? '', /1 more line /);
  });
});

describe('applyLowBandwidth', () => {
  it('summarizes data.output and keeps the full text to store', () => {
    const output = numbered(50);
    const event = { id: 'r1', type: 'success', payload: { message: 'Done', data: { status: 'completed', output, commandId: 'abcd1234' } } };
    const result = applyLowBandwidth(event);
    assert.equal(result.full, output);
    const data = result.event.payload.data as Record<string, unknown>;
    assert.equal(data.commandId, 'abcd1234');
    assert.deepEqual(data.lowBandwidth, { totalLines: 50, omittedLines: 40 });
    assert.ok(String(data.output).length < output.length);
    // The original event is not changed.
    assert.equal(event.payload.data.output, output);
  });

  it('summarizes a long tool result message', () => {
    const text = numbered(40);
    const result = applyLowBandwidth({ id: 'r', type: 'success', payload: { message: text, data: { status: 'tool_result', text } } });
    assert.equal(result.full, text);
    assert.ok((result.event.payload.message ?? '').length < text.length);
  });

  it('never touches an approval request or a frame without output', () => {
    const approval = { id: 'r', type: 'hitl_request', payload: { message: 'x', approvalId: 'a1', data: { output: numbered(50) } } };
    assert.equal(applyLowBandwidth(approval).event, approval);
    const plain = { id: 'r', type: 'success', payload: { message: 'Done' } };
    assert.equal(applyLowBandwidth(plain).event, plain);
  });
});

describe('FullOutputCache', () => {
  it('keeps each device separate and only the last few per device', () => {
    const cache = new FullOutputCache();
    for (let i = 0; i < FULL_OUTPUT_PER_DEVICE + 2; i++) cache.put('dev-a', 'req-' + i, 'out ' + i);
    assert.equal(cache.get('dev-a', 'req-0'), undefined);
    assert.equal(cache.get('dev-a', 'req-' + (FULL_OUTPUT_PER_DEVICE + 1))?.output, 'out ' + (FULL_OUTPUT_PER_DEVICE + 1));
    assert.equal(cache.get('dev-a')?.id, 'req-' + (FULL_OUTPUT_PER_DEVICE + 1));
    assert.equal(cache.get('dev-b', 'req-3'), undefined);
    assert.equal(cache.get('dev-b'), undefined);
  });

  it('refuses malformed request ids', () => {
    const cache = new FullOutputCache();
    cache.put('dev', '../etc', 'x');
    assert.equal(cache.get('dev'), undefined);
    cache.put('dev', 'ok-1', 'x');
    assert.equal(cache.get('dev', 'a b'), undefined);
  });

  it('a /logs reply carries the tail when the output is too long for a frame', () => {
    const long = 'a'.repeat(LOGS_REPLY_MAX_CHARS) + 'END';
    const reply = logsReplyText(long);
    assert.equal(reply.truncated, true);
    assert.ok(reply.output.endsWith('END'));
    assert.equal(reply.output.length, LOGS_REPLY_MAX_CHARS);
    assert.deepEqual(logsReplyText('short'), { output: 'short', truncated: false });
  });
});

describe('the low_bandwidth protocol field', () => {
  it('is kept only as a literal true on a command', () => {
    const parse = (payload: unknown) => parseClientMessage(JSON.stringify({ id: 'r', type: 'command', payload })).message;
    assert.equal(parse({ text: 'ls', low_bandwidth: true })?.payload.low_bandwidth, true);
    assert.equal(parse({ text: 'ls', low_bandwidth: 'yes' })?.payload.low_bandwidth, undefined);
    assert.equal(parse({ text: 'ls' })?.payload.low_bandwidth, undefined);
    const approve = parseClientMessage(JSON.stringify({ id: 'r', type: 'approve', payload: { approvalId: 'a', low_bandwidth: true } }));
    assert.deepEqual(approve.message?.payload, { approvalId: 'a' });
  });
});

const DEVICE: AuthorizedDevice = { deviceId: 'phone-lowbw01', secret: 'c'.repeat(64) };
const OTHER: AuthorizedDevice = { deviceId: 'phone-lowbw02', secret: 'd'.repeat(64) };

function headers(device: AuthorizedDevice): Record<string, string> {
  const timestamp = String(Date.now());
  const nonce = randomBytes(12).toString('hex');
  return {
    [HEADER_DEVICE]: device.deviceId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
  };
}

type Frame = { id: string; type: string; payload: Record<string, unknown> };

describe('a live server with low_bandwidth, /logs and /health', () => {
  let server: VigylWebSocketServer;
  let port: number;
  let WebSocket: typeof import('ws').WebSocket;
  const asked: string[] = [];
  const OUTPUT = numbered(200);

  const daemon: WsDaemonLike = {
    async handleCommand(text) {
      asked.push(text);
      return { status: 'completed', description: 'Done', output: OUTPUT, attempts: 1, patches: [] };
    },
    async approve() {
      return { status: 'completed', description: 'approved', attempts: 1, patches: [] };
    },
    deny: () => false,
    async healthSnapshot() {
      return { metrics: { cpuPercent: 12.4, memoryPercent: 40, diskPercent: 71 }, alerts: [] };
    },
  };

  before(async () => {
    ({ WebSocket } = await import('ws'));
    server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: tmpdir(),
      devices: new Map([[DEVICE.deviceId, DEVICE], [OTHER.deviceId, OTHER]]),
      keepaliveMs: 60_000,
    });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
  });

  async function session(device: AuthorizedDevice) {
    const socket = new WebSocket('ws://127.0.0.1:' + port, { headers: headers(device) });
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    await new Promise((resolve) => socket.once('open', resolve));
    const waitFor = async (predicate: (frame: Frame) => boolean): Promise<Frame> => {
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const found = frames.find(predicate);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('timed out');
    };
    const ask = async (id: string, payload: Record<string, unknown>): Promise<Frame> => {
      socket.send(JSON.stringify({ id, type: 'command', payload }));
      return waitFor((frame) => frame.id === id && (frame.type === 'success' || frame.type === 'error'));
    };
    return { socket, frames, waitFor, ask };
  }

  it('says hello with the phone features', async () => {
    const s = await session(DEVICE);
    const hello = await s.waitFor((frame) => frame.type === 'hello');
    const features = hello.payload.features as string[];
    for (const feature of ['low_bandwidth', 'logs', 'incidents', 'health']) assert.ok(features.includes(feature), feature);
    s.socket.close();
  });

  it('summarizes for a low_bandwidth command, sends everything otherwise, and /logs returns the full output to that device only', async () => {
    const s = await session(DEVICE);
    const full = await s.ask('req-full', { text: 'build it' });
    assert.equal((full.payload.data as Record<string, unknown>).output, OUTPUT);

    const small = await s.ask('req-small', { text: 'build it', low_bandwidth: true });
    const data = small.payload.data as Record<string, unknown>;
    assert.deepEqual(data.lowBandwidth, { totalLines: 200, omittedLines: 190 });
    assert.ok(String(data.output).length < 400);
    assert.ok(JSON.stringify(small).length < 1000);

    const logs = await s.ask('req-logs', { text: '/logs req-small' });
    assert.equal(logs.type, 'success');
    assert.deepEqual(logs.payload.data, { status: 'logs', id: 'req-small', output: OUTPUT, truncated: false });
    const latest = await s.ask('req-latest', { text: '/logs' });
    assert.equal((latest.payload.data as Record<string, unknown>).id, 'req-small');
    // /logs never reached the command runner.
    assert.deepEqual(asked, ['build it', 'build it']);
    s.socket.close();

    const other = await session(OTHER);
    const refused = await other.ask('o-logs', { text: '/logs req-small' });
    assert.equal(refused.type, 'error');
    assert.equal(JSON.stringify(refused).includes('line 100'), false);
    other.socket.close();
  });

  it('answers /health read-only, outside the command runner', async () => {
    const before = asked.length;
    const s = await session(DEVICE);
    const health = await s.ask('req-health', { text: '/health' });
    assert.equal(health.type, 'success');
    assert.equal(health.payload.message, 'Healthy. CPU 12%, memory 40%, disk 71%.');
    assert.equal((health.payload.data as Record<string, unknown>).healthy, true);
    assert.equal(asked.length, before);
    s.socket.close();
  });
});
