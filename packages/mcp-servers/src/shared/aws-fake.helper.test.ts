/**
 * A fake AWS endpoint on 127.0.0.1 for the Month 15 cost and reaper tests:
 * it parses the form (Query protocol) or JSON (X-Amz-Target) body and hands
 * each request to a handler. Named *.test.ts so it never ships; no tests here.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { AwsCredentials } from './aws-sigv4';
import { fakeSecret } from './fake-http.helper.test';

export interface AwsSeen {
  action: string;
  params: Record<string, string>;
  target: string;
  json: unknown;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export type AwsFakeReply = { status?: number; xml?: string; json?: unknown };

export interface AwsFake {
  url: string;
  seen: AwsSeen[];
  close(): Promise<void>;
}

export async function startAwsFake(handler: (req: AwsSeen) => AwsFakeReply): Promise<AwsFake> {
  const seen: AwsSeen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const target = String(req.headers['x-amz-target'] ?? '');
      let json: unknown;
      const params: Record<string, string> = {};
      if (target) {
        try {
          json = JSON.parse(body);
        } catch { /* left undefined */ }
      } else {
        new URLSearchParams(body).forEach((v, k) => { params[k] = v; });
      }
      const entry: AwsSeen = { action: params.Action ?? target, params, target, json, headers: req.headers, body };
      seen.push(entry);
      const reply = handler(entry);
      const status = reply.status ?? 200;
      if (reply.xml !== undefined) {
        res.writeHead(status, { 'content-type': 'text/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?>' + reply.xml);
      } else {
        res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' });
        res.end(JSON.stringify(reply.json ?? {}));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: 'http://127.0.0.1:' + port,
    seen,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Credentials built at run time, so no key-shaped literal sits in the source. */
export function fakeAwsCredentials(): AwsCredentials {
  return { accessKeyId: 'AKIDFAKE' + process.pid, secretAccessKey: fakeSecret('aws-secret') };
}

/** An EC2-style error body. */
export function ec2Error(code: string): string {
  return '<Response><Errors><Error><Code>' + code + '</Code><Message>account 123456789012 detail</Message></Error></Errors></Response>';
}
