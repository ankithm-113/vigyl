#!/usr/bin/env node
/**
 * Amazon CloudFront MCP server: distributions, plus approved invalidations
 * of listed paths or of everything.
 *
 * Calls the CloudFront REST API (XML) signed with SigV4 from
 * shared/aws-sigv4.ts: no SDK client, no new dependency. CloudFront is a
 * global service signed for us-east-1. Request and error counts are
 * CloudWatch metrics (AWS/CloudFront Requests, 4xxErrorRate, 5xxErrorRate in
 * us-east-1) and come from the aws server, not from this one.
 */
import { SERVER_VERSION } from '../shared/version';
import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { AWS_MAX_BYTES, AWS_TIMEOUT_MS, AwsError, awsCredentialSource, awsRejection, parseXml, xmlAll, xmlChild, xmlText } from '../shared/aws-http';
import type { CredentialSource, XmlNode } from '../shared/aws-http';
import { signRequest } from '../shared/aws-sigv4';
import { printable, runMain } from '../shared/cloud-http';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-cloudfront';
const VERSION = SERVER_VERSION;

export const CLOUDFRONT_API = 'https://cloudfront.amazonaws.com/2020-05-31';
export const CLOUDFRONT_REGION = 'us-east-1';
export const MAX_INVALIDATION_PATHS = 30;
const XMLNS = 'http://cloudfront.amazonaws.com/doc/2020-05-31/';

/** An invalidation sends the next requests for those paths to the origin: a write. "/*" empties the whole cache: destructive. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  cfront_distributions: 'read',
  cfront_invalidations: 'read',
  cfront_invalidate: 'write',
  cfront_invalidate_all: 'destructive',
});

export interface CloudFrontApi {
  (method: 'GET' | 'POST', path: string, body?: string): Promise<XmlNode>;
}

export interface CloudFrontOptions {
  /** Test only: a fake in place of https://cloudfront.amazonaws.com/2020-05-31. Never from the environment. */
  baseUrl?: string;
  credentials?: CredentialSource;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new AwsError('CloudFront response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createCloudFrontApi(env: Record<string, string | undefined> = process.env, options: CloudFrontOptions = {}): CloudFrontApi {
  const base = (options.baseUrl ?? CLOUDFRONT_API).replace(/[/]+$/, '');
  const origin = new URL(base).origin;
  const credentials = options.credentials ?? awsCredentialSource(env, CLOUDFRONT_REGION);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? AWS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  return async (method, path, body = '') => {
    const url = new URL(base + path);
    if (url.origin !== origin || !url.pathname.startsWith(new URL(base).pathname + '/')) throw new AwsError('Refused a request outside the CloudFront API.');
    const headers: Record<string, string> = body ? { 'content-type': 'application/xml' } : {};
    const signed = signRequest({
      method, url: url.toString(), headers, body, region: CLOUDFRONT_REGION, service: 'cloudfront', credentials: await credentials(), now: now(),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), { method, headers: signed, body: body || undefined, redirect: 'manual', signal: controller.signal });
      } catch {
        throw new AwsError(controller.signal.aborted ? 'CloudFront did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.' : 'Could not reach CloudFront.');
      }
      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        throw new AwsError('CloudFront answered with a redirect (HTTP ' + status + '); not followed.');
      }
      if (status >= 500) {
        await response.body?.cancel().catch(() => undefined);
        throw new AwsError('CloudFront had a server error (HTTP ' + status + '). Try again later.');
      }
      const text = await readCapped(response, AWS_MAX_BYTES);
      if (status < 200 || status >= 300) throw awsRejection({ status, text });
      try {
        return parseXml(text);
      } catch {
        throw new AwsError('CloudFront returned a response that is not XML.');
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A path to invalidate: starts with /, printable, no spaces, and a * only as the last character. */
export function isInvalidationPath(value: string): boolean {
  if (!value.startsWith('/') || value.length > 1024 || !printable(value) || value.includes(' ')) return false;
  const star = value.indexOf('*');
  return star < 0 || star === value.length - 1;
}

function xmlEscape(value: string): string {
  return value.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;').split("'").join('&apos;');
}

/** The InvalidationBatch body, with a fresh CallerReference so a retry is never taken for the same request. */
export function invalidationBatch(paths: readonly string[], reference: string): string {
  return '<?xml version="1.0" encoding="UTF-8"?><InvalidationBatch xmlns="' + XMLNS + '"><Paths><Quantity>' + paths.length +
    '</Quantity><Items>' + paths.map((p) => '<Path>' + xmlEscape(p) + '</Path>').join('') + '</Items></Paths><CallerReference>' +
    xmlEscape(reference) + '</CallerReference></InvalidationBatch>';
}

const distributionId = z.string().regex(/^[A-Z0-9]{1,32}$/);
const listSchema = z.object({ limit: z.number().int().min(1).max(100).default(50) });
const invalidationsSchema = z.object({ distribution_id: distributionId, limit: z.number().int().min(1).max(50).default(10) });
const invalidateSchema = z.object({
  distribution_id: distributionId,
  paths: z.array(z.string().refine(isInvalidationPath)).min(1).max(MAX_INVALIDATION_PATHS),
});
const allSchema = z.object({ distribution_id: distributionId });

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

function invalidationView(node: XmlNode | undefined): Record<string, unknown> {
  return { id: xmlText(node, 'Id', 64), status: xmlText(node, 'Status', 30), created: xmlText(node, 'CreateTime', 40) };
}

export function registerCloudFrontTools(server: McpServer, api: CloudFrontApi, reference: () => string = () => 'vigyl-' + Date.now() + '-' + randomBytes(6).toString('hex')): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const tool = <S extends z.ZodObject>(name: string, spec: { title: string; description: string; schema: S; invalid: string }, run: (args: z.infer<S>) => Promise<ToolResult>) => {
    const risk = TOOL_RISKS[name];
    if (!risk) throw new Error('No risk declared for ' + name);
    registerTool(name, {
      title: spec.title,
      description: riskLabel(risk) + spec.description,
      inputSchema: spec.schema.shape,
      annotations: { ...riskAnnotations(risk) },
    }, async (raw: never) => {
      const parsed = spec.schema.safeParse(raw ?? {});
      if (!parsed.success) return errorResult(spec.invalid);
      try {
        return await run(parsed.data);
      } catch (error) {
        return errorResult(error instanceof AwsError ? error.message : 'The CloudFront request failed.');
      }
    });
  };

  const invalidate = async (distribution: string, paths: string[]) => {
    const xml = await api('POST', '/distribution/' + distribution + '/invalidation', invalidationBatch(paths, reference()));
    return { distribution_id: distribution, paths: paths.length, invalidation: invalidationView(xml) };
  };

  tool('cfront_distributions', {
    title: 'List CloudFront distributions',
    description: 'Distributions with their domain, aliases, status and whether they are enabled. Request and error rates are ' +
      'CloudWatch metrics (AWS/CloudFront in us-east-1): ask the aws server for them.',
    schema: listSchema,
    invalid: 'limit is 1-100.',
  }, async ({ limit }) => {
    const xml = await api('GET', '/distribution?MaxItems=' + limit);
    const items = xmlAll(xml, ['Items', 'DistributionSummary']).slice(0, limit).map((d) => ({
      id: xmlText(d, 'Id', 32),
      domain: xmlText(d, 'DomainName', 253),
      aliases: xmlAll(xmlChild(d, 'Aliases'), ['Items', 'CNAME']).slice(0, 20).map((c) => c.text.trim().slice(0, 253)),
      status: xmlText(d, 'Status', 30),
      enabled: xmlText(d, 'Enabled', 10) === 'true',
      comment: xmlText(d, 'Comment', 200),
      last_modified: xmlText(d, 'LastModifiedTime', 40),
    }));
    return dataResult('cloudfront distributions', { truncated: xmlText(xml, 'IsTruncated', 10) === 'true', distributions: items });
  });

  tool('cfront_invalidations', {
    title: 'List CloudFront invalidations',
    description: 'The recent invalidations of one distribution and whether they finished.',
    schema: invalidationsSchema,
    invalid: 'distribution_id is a CloudFront distribution id (capital letters and digits); limit 1-50.',
  }, async ({ distribution_id, limit }) => {
    const xml = await api('GET', '/distribution/' + distribution_id + '/invalidation?MaxItems=' + limit);
    return dataResult('cloudfront invalidations', xmlAll(xml, ['Items', 'InvalidationSummary']).slice(0, limit).map(invalidationView));
  });

  tool('cfront_invalidate', {
    title: 'Invalidate CloudFront paths',
    description: 'Invalidate 1-' + MAX_INVALIDATION_PATHS + ' listed paths (each starts with /; a trailing * matches a prefix, ' +
      'e.g. /assets/*). The next requests for them go to the origin. Paths past 1,000 a month are billed. For everything use ' +
      'cfront_invalidate_all. Requires approval.',
    schema: invalidateSchema,
    invalid: 'Invalid invalidation: distribution_id is capital letters and digits; 1-' + MAX_INVALIDATION_PATHS +
      ' paths, each starting with /, no spaces, * only at the end.',
  }, async ({ distribution_id, paths }) => {
    const unique = [...new Set(paths)];
    if (unique.includes('/*')) return errorResult('"/*" invalidates the whole cache: that is cfront_invalidate_all, a separate tool.');
    return dataResult('cloudfront invalidation started', await invalidate(distribution_id, unique));
  });

  tool('cfront_invalidate_all', {
    title: 'Invalidate everything on CloudFront',
    description: 'Invalidate EVERY cached object of one distribution ("/*"). All traffic goes to the origin until the cache ' +
      'refills, which can overload it. Prefer cfront_invalidate with the paths that changed. Requires approval.',
    schema: allSchema,
    invalid: 'distribution_id is a CloudFront distribution id (capital letters and digits).',
  }, async ({ distribution_id }) => dataResult('cloudfront invalidation started', await invalidate(distribution_id, ['/*'])));
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerCloudFrontTools(server, createCloudFrontApi()));
}
