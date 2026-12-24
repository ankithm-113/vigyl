/**
 * Test helpers for the Month 12 vendor servers: a fake vendor API on
 * 127.0.0.1 and a fake McpServer that captures the registered tools. Named
 * *.test.ts so it never ships in dist; it declares no tests of its own.
 */
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { riskAnnotations, riskLabel } from './risk';
import type { Risk } from './risk';
import { FENCE_CLOSE, FENCE_OPEN } from './untrusted';

const NL = String.fromCharCode(10);

export interface SeenRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export type FakeReply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> } | 'hang';
export type FakeRoute = FakeReply | ((req: SeenRequest) => FakeReply);

export interface FakeServer {
  /** http://127.0.0.1:<port><prefix>, handed to the server only through its test hooks. */
  baseUrl: string;
  requests: SeenRequest[];
  replies: FakeRoute[];
  close(): Promise<void>;
}

/** A fake vendor API. Each request takes the next queued reply; 'hang' never answers. */
export async function startFake(prefix = '', replies: FakeRoute[] = []): Promise<FakeServer> {
  const requests: SeenRequest[] = [];
  const queue = [...replies];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const seen: SeenRequest = {
        method: req.method ?? '',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(seen);
      const route = queue.shift();
      const reply = typeof route === 'function' ? route(seen) : route;
      if (reply === 'hang') return;
      if (!reply) {
        res.writeHead(418, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'no reply queued' }));
        return;
      }
      const body = reply.raw ?? JSON.stringify(reply.body ?? {});
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: 'http://127.0.0.1:' + port + prefix,
    requests,
    replies: queue,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A credential-like value built at run time, so no token-shaped literal sits in the source. */
export function fakeSecret(label: string): string {
  return ['fake', label, String(process.pid), 'q'.repeat(12)].join('-');
}

export type Result = { content: Array<{ type?: string; text: string }>; isError?: boolean };

export interface CapturedTool {
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };
  call(args: unknown): Promise<Result>;
}

/** Register tools on a fake McpServer; every result text is also pushed to `seen`. */
export function captureTools(register: (server: never) => void, seen: string[] = []): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool(name: string, config: CapturedTool['config'], handler: (args: unknown) => Promise<Result>) {
      tools.set(name, {
        config,
        call: async (args) => {
          const result = await handler(args);
          seen.push(JSON.stringify(result));
          return result;
        },
      });
    },
  };
  register(fakeServer as never);
  return tools;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed JSON, checked field by field in the tests
export function payload(result: Result): any {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN), 'result is not fenced');
  assert.ok(text.endsWith(FENCE_CLOSE), 'result is not closed');
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

export function errorText(result: Result): string {
  assert.equal(result.isError, true, 'expected an error, got: ' + result.content[0]?.text.slice(0, 200));
  return result.content[0]!.text;
}

/** Every tool is in TOOL_RISKS, its description carries the label, its annotations follow the risk. */
export function checkRisks(tools: Map<string, CapturedTool>, risks: Readonly<Record<string, Risk>>): void {
  assert.deepEqual([...tools.keys()].sort(), Object.keys(risks).sort());
  for (const [name, tool] of tools) {
    const risk = risks[name]!;
    assert.ok(tool.config.description.startsWith(riskLabel(risk)), name + ' description lacks ' + riskLabel(risk));
    assert.deepEqual(tool.config.annotations, { ...riskAnnotations(risk) }, name);
    assert.equal(tool.config.annotations?.readOnlyHint, risk === 'read', name);
  }
}

/** The bearer token reached the fake server in the header, and nowhere in the URL. */
export function checkBearer(req: SeenRequest, token: string): void {
  assert.ok(req.headers.authorization === 'Bearer ' + token, 'Authorization header missing or wrong');
  assert.ok(!req.path.includes(token) && !req.query.toString().includes(token), 'token in URL');
}

/** A fetcher that records the URL and answers {} without any network, to check the real (non-test) host. */
export function urlRecorder(): { fetcher: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetcher = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { fetcher, urls };
}
