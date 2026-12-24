/**
 * Test helpers for the CI servers: a real HTTP server on 127.0.0.1 that
 * records every request, and a fake McpServer that captures tool handlers.
 * This file holds no tests itself.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { FENCE_CLOSE, FENCE_OPEN } from './untrusted';

const NL = String.fromCharCode(10);

export interface Seen {
  method: string;
  /** The raw path, still percent-encoded. */
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export type FakeReply =
  | { status?: number; json?: unknown; text?: string; headers?: Record<string, string | string[]>; delayMs?: number }
  | 'hang';
export type Route = FakeReply | ((seen: Seen) => FakeReply);

export interface Fake {
  url: string;
  seen: Seen[];
  close(): Promise<void>;
}

/** Routes are keyed "METHOD /raw/path"; anything else answers 404. */
export async function startFake(routes: Record<string, Route>): Promise<Fake> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = req.url ?? '/';
      const q = raw.indexOf('?');
      const record: Seen = {
        method: req.method ?? '',
        path: q >= 0 ? raw.slice(0, q) : raw,
        query: new URLSearchParams(q >= 0 ? raw.slice(q + 1) : ''),
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      const route = routes[record.method + ' ' + record.path];
      const reply: FakeReply = route === undefined
        ? { status: 404, json: { message: 'not found' } }
        : typeof route === 'function' ? route(record) : route;
      if (reply === 'hang') return;
      const send = (): void => {
        const headers: Record<string, string | string[]> = { ...(reply.headers ?? {}) };
        let body = '';
        if (reply.json !== undefined) {
          body = JSON.stringify(reply.json);
          headers['content-type'] ??= 'application/json';
        } else if (reply.text !== undefined) {
          body = reply.text;
          headers['content-type'] ??= 'text/plain; charset=utf-8';
        }
        res.writeHead(reply.status ?? 200, headers);
        res.end(body);
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: 'http://127.0.0.1:' + port,
    seen,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A token built at run time, so no token-shaped literal lives in the tests. */
export function fakeToken(): string {
  return ['fake', randomBytes(12).toString('hex')].join('-');
}

export type Result = { content: Array<{ text: string }>; isError?: boolean };
export interface Captured {
  config: { title: string; description: string; annotations?: Record<string, unknown>; inputSchema: Record<string, unknown> };
  call: (args: unknown) => Promise<Result>;
}

/** Capture the tools a register function adds; every result text is kept for a secrets scan. */
export function collect(register: (server: never) => void) {
  const tools = new Map<string, Captured>();
  const texts: string[] = [];
  const fakeServer = {
    registerTool(name: string, config: Captured['config'], handler: Captured['call']) {
      tools.set(name, {
        config,
        call: async (args) => {
          const result = await handler(args);
          texts.push(JSON.stringify(result));
          return result;
        },
      });
    },
  };
  register(fakeServer as never);
  return {
    tools,
    texts,
    call: (name: string, args: unknown = {}) => {
      const tool = tools.get(name);
      assert.ok(tool, 'no tool ' + name);
      return tool.call(args);
    },
  };
}

/** The fenced text of a successful result. */
export function fenced(result: Result): string {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN), 'not fenced');
  assert.ok(text.endsWith(FENCE_CLOSE), 'not closed');
  return text.split(NL).slice(2, -1).join(NL);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed JSON, checked field by field in the tests
export function payload(result: Result): any {
  return JSON.parse(fenced(result));
}

export function errorText(result: Result): string {
  assert.equal(result.isError, true, 'expected an error, got: ' + result.content[0]?.text);
  return result.content[0]!.text;
}

/** The log part of a fenced log result, after the "---" line. */
export function logBody(result: Result): { head: string; log: string[] } {
  const text = fenced(result);
  const marker = NL + '---' + NL;
  const at = text.indexOf(marker);
  assert.ok(at >= 0, 'no --- line');
  return { head: text.slice(0, at), log: text.slice(at + marker.length).split(NL) };
}

/** Check every tool's risk is declared, labelled and turned into annotations. */
export function checkRisks(tools: Map<string, Captured>, risks: Readonly<Record<string, string>>): void {
  assert.deepEqual([...tools.keys()].sort(), Object.keys(risks).sort());
  for (const [name, tool] of tools) {
    const risk = risks[name]!;
    assert.ok(tool.config.description.startsWith('[' + risk.toUpperCase() + '] '), name);
    assert.equal(tool.config.annotations?.readOnlyHint, risk === 'read', name);
    assert.equal(tool.config.annotations?.destructiveHint, risk === 'destructive', name);
    if (risk !== 'read') assert.ok(tool.config.description.endsWith('Requires approval.'), name);
  }
}

/** A log of n numbered lines. */
export function numberedLog(n: number, prefix = 'line '): string {
  return Array.from({ length: n }, (_, i) => prefix + (i + 1)).join(NL) + NL;
}

export { NL };
