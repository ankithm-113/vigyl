/**
 * `vigyl mcp generate <openapi.json|yaml> --name <n>` — an MCP server from an
 * OpenAPI 3 spec (Month 16, feature 54).
 *
 * Writes packages/mcp-servers/src/<name>/index.ts and index.test.ts in the
 * scaffold layout and adds the vigyl-mcp-<name> bin, like `vigyl mcp scaffold`.
 * Every operation becomes a tool whose risk comes from its HTTP method
 * (openapi.ts). The server reaches the API only through shared/http-json.ts
 * (https except loopback, no redirects, a timeout and a byte cap, secrets
 * redacted), builds every URL from the path template with each path value
 * encoded on its own, and fences every result as untrusted data.
 *
 * Destructive tools are listed for the person running it. Nothing is added to
 * ALWAYS_APPROVE: that list is Vigyl's own, and every non-read tool already
 * waits for approval.
 */
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { MCP_NAME_RULE, findVigylRoot, scaffoldNames, validMcpName, type ScaffoldNames } from './mcp';
import {
  MAX_SPEC_BYTES,
  SpecError,
  buildSpecModel,
  parseSpecText,
  type JsonSchema,
  type OperationModel,
  type Risk,
  type SpecModel,
} from './openapi';

const NL = String.fromCharCode(10);
const RESERVED = new Set(['shared', 'templates', 'dist', 'test-dist', 'node_modules']);
const MAX_ZOD_DEPTH = 8;
const MAX_PROPERTIES = 200;
const MAX_ENUM = 200;

export type AuthSpec =
  | { kind: 'none' }
  | { kind: 'bearer'; env: string }
  | { kind: 'header'; header: string; env: string }
  | { kind: 'basic'; userEnv: string; passEnv: string };

export interface GenerateOptions {
  name: string;
  prefix?: string;
  baseUrl?: string;
  auth?: string;
  cwd?: string;
}

function isEnvName(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const upper = c >= 65 && c <= 90;
    if (i === 0 ? !upper : !upper && !(c >= 48 && c <= 57) && c !== 95) return false;
  }
  return true;
}

function isHeaderName(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-';
    if (!ok) return false;
  }
  return !['host', 'content-length', 'content-type', 'cookie', 'connection', 'transfer-encoding'].includes(value.toLowerCase());
}

/** bearer:ENV | header:Name:ENV | basic:USER_ENV:PASS_ENV. Throws Error with a readable message. */
export function parseAuth(raw: string | undefined): AuthSpec {
  if (raw === undefined || raw.trim() === '') return { kind: 'none' };
  const parts = raw.trim().split(':');
  const bad = (why: string): never => {
    throw new Error('--auth ' + why + ' Use bearer:ENV, header:Name:ENV or basic:USER_ENV:PASS_ENV (variable names, never values).');
  };
  const env = (value: string | undefined): string => {
    if (value === undefined || !isEnvName(value)) bad('needs environment variable names such as API_TOKEN.');
    return value as string;
  };
  switch (parts[0]) {
    case 'bearer':
      if (parts.length !== 2) bad('bearer takes one variable.');
      return { kind: 'bearer', env: env(parts[1]) };
    case 'header':
      if (parts.length !== 3) bad('header takes a header name and one variable.');
      if (!isHeaderName(parts[1]!)) bad('has a header name that is not allowed.');
      return { kind: 'header', header: parts[1]!, env: env(parts[2]) };
    case 'basic':
      if (parts.length !== 3) bad('basic takes two variables.');
      return { kind: 'basic', userEnv: env(parts[1]), passEnv: env(parts[2]) };
    default:
      return bad('has an unknown kind.');
  }
}

/** Same rule as shared/http-json.ts parseServiceUrl: https, or http to 127.0.0.1 / [::1]; no credentials or query. */
export function baseUrlProblem(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (url.username !== '' || url.password !== '') return 'must not contain a user name or password';
  if (url.search !== '' || url.hash !== '') return 'must not contain a query or fragment';
  if (url.protocol === 'https:') return '';
  if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')) return '';
  return 'must use https (plain http only for 127.0.0.1 and [::1])';
}

function validPrefix(prefix: string): boolean {
  if (prefix.length > 24) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const c = prefix.charCodeAt(i);
    const lower = c >= 97 && c <= 122;
    if (i === 0 ? !lower : !lower && !(c >= 48 && c <= 57) && c !== 95) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Code generation
// ---------------------------------------------------------------------------

const q = (value: unknown): string => JSON.stringify(value);

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A zod expression for a JSON schema. Anything it cannot express is z.unknown(). */
export function zodSource(schema: JsonSchema, depth = 0): string {
  if (depth > MAX_ZOD_DEPTH) return 'z.unknown()';
  let nullable = schema['nullable'] === true;
  let type = schema['type'];
  if (Array.isArray(type)) {
    const real = type.filter((t) => t !== 'null');
    if (real.length < type.length) nullable = true;
    type = real.length === 1 ? real[0] : undefined;
  }
  let out: string;
  const values = schema['enum'];
  if (Array.isArray(values) && values.length > 0 && values.length <= MAX_ENUM && values.every((v) => typeof v === 'string')) {
    out = 'z.enum(' + q([...new Set(values as string[])]) + ')';
  } else if (type === 'string') out = 'z.string()';
  else if (type === 'integer') out = 'z.number().int()';
  else if (type === 'number') out = 'z.number()';
  else if (type === 'boolean') out = 'z.boolean()';
  else if (type === 'array') out = 'z.array(' + zodSource(asRecord(schema['items']), depth + 1) + ')';
  else if (type === 'object' || (type === undefined && schema['properties'] !== undefined)) {
    const properties = Object.entries(asRecord(schema['properties'])).slice(0, MAX_PROPERTIES);
    if (properties.length === 0) out = 'z.record(z.string(), z.unknown())';
    else {
      const required = Array.isArray(schema['required']) ? schema['required'] : [];
      const fields = properties.map(
        ([key, value]) => '[' + q(key) + ']: ' + zodSource(asRecord(value), depth + 1) + (required.includes(key) ? '' : '.optional()'),
      );
      out = (schema['additionalProperties'] === false ? 'z.strictObject({ ' : 'z.looseObject({ ') + fields.join(', ') + ' })';
    }
  } else out = 'z.unknown()';
  if (nullable && out !== 'z.unknown()') out += '.nullable()';
  return out;
}

function shapeSource(op: OperationModel): string {
  const fields: string[] = [];
  for (const param of op.params) {
    let expr = zodSource(param.schema);
    if (param.description !== '') expr += '.describe(' + q(param.description) + ')';
    if (!param.required) expr += '.optional()';
    fields.push('[' + q(param.key) + ']: ' + expr);
  }
  if (op.body !== undefined) {
    let expr = zodSource(op.body.schema) + '.describe(' + q('JSON request body') + ')';
    if (!op.body.required) expr += '.optional()';
    fields.push('[' + q(op.body.key) + ']: ' + expr);
  }
  return '{ ' + fields.join(', ') + (fields.length > 0 ? ' ' : '') + '}';
}

function authEnvs(auth: AuthSpec): string[] {
  switch (auth.kind) {
    case 'none':
      return [];
    case 'bearer':
    case 'header':
      return [auth.env];
    case 'basic':
      return [auth.userEnv, auth.passEnv];
  }
}

function authCode(auth: AuthSpec): string[] {
  const read = (env: string, local: string): string[] => [
    '  const ' + local + ' = env[' + q(env) + ']?.trim() ?? ' + q('') + ';',
    '  if (' + local + ' === ' + q('') + ') problems.push(' + q(env + ' is not set.') + ');',
  ];
  switch (auth.kind) {
    case 'none':
      return ['  // No --auth was given: requests carry no credential.'];
    case 'bearer':
      return [...read(auth.env, 'token'), '  else {', '    auth[' + q('Authorization') + '] = ' + q('Bearer ') + ' + token;', '    secrets.push(token);', '  }'];
    case 'header':
      return [...read(auth.env, 'token'), '  else {', '    auth[' + q(auth.header) + '] = token;', '    secrets.push(token);', '  }'];
    case 'basic':
      return [
        ...read(auth.userEnv, 'user'),
        ...read(auth.passEnv, 'password'),
        '  if (user !== ' + q('') + ' && password !== ' + q('') + ') {',
        '    auth[' + q('Authorization') + '] = basicAuth(user, password);',
        '    secrets.push(password, auth[' + q('Authorization') + ']!);',
        '  }',
      ];
  }
}

function authHint(auth: AuthSpec): string {
  const envs = authEnvs(auth);
  return envs.length === 0 ? 'the API credentials' : envs.join(' and ');
}

export interface GeneratedFiles {
  index: string;
  test: string;
}

/** A sample call for the generated test: the first tool whose required inputs are all path values. */
function sampleTool(model: SpecModel): { op: OperationModel; args: Record<string, string> } | undefined {
  for (const op of model.operations) {
    if (op.body?.required === true) continue;
    const required = op.params.filter((p) => p.required);
    if (!required.every((p) => p.in === 'path' && ['string', 'integer', 'number', undefined].includes(p.schema['type'] as string | undefined))) continue;
    if (required.some((p) => Array.isArray(p.schema['enum']))) continue;
    const args: Record<string, string> = {};
    for (const p of required) args[p.key] = p.schema['type'] === 'integer' || p.schema['type'] === 'number' ? '7' : 'sample-1';
    return { op, args };
  }
  return undefined;
}

export function renderServer(model: SpecModel, names: ScaffoldNames, auth: AuthSpec, baseUrl: string): GeneratedFiles {
  const pascal = names.pascal;
  const operations = model.operations
    .map((op) => {
      const params = op.params.map((p) => '{ name: ' + q(p.name) + ', key: ' + q(p.key) + ', in: ' + q(p.in) + ' }').join(', ');
      return '  ' + op.tool + ': { method: ' + q(op.method) + ', path: ' + q(op.path) + ', params: [' + params + ']' +
        (op.body === undefined ? '' : ', body: ' + q(op.body.key)) + ' },';
    })
    .join(NL);
  const risks = model.operations.map((op) => '  ' + op.tool + ': ' + q(op.risk) + ',').join(NL);
  const tools = model.operations
    .map((op) => '  ' + op.tool + ': { title: ' + q(op.title) + ', description: ' + q(op.description) + ', shape: ' + shapeSource(op) + ' },')
    .join(NL);

  const index = `#!/usr/bin/env node
/**
 * ${names.title} MCP server, generated by 'vigyl mcp generate' from an OpenAPI spec.
 *
 * Regenerate rather than edit by hand. Each tool's risk comes from its HTTP
 * method: GET and HEAD are read, POST, PUT and PATCH write, DELETE
 * destructive; only read tools run without approval. Tool descriptions come
 * from the spec and are shown to the model: review them.
 *
 * Requests go through shared/http-json.ts (https except loopback, no
 * redirects, a timeout, a byte cap, credentials redacted from errors); each
 * path value is encoded on its own, and results are fenced as untrusted data.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ServiceError, basicAuth, createJsonClient, parseServiceUrl, printable, type Method, type Query } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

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

const SERVER_NAME = ${q('vigyl-' + names.name)};
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const SERVICE = ${q(names.title)};
const URL_VARIABLE = ${q(names.env + '_URL')};

/** From --base-url or the spec's first server; ${names.env}_URL overrides it. */
export const DEFAULT_BASE_URL = ${q(baseUrl)};

interface Param {
  name: string;
  key: string;
  in: 'path' | 'query' | 'header';
}

interface Operation {
  method: Method;
  path: string;
  params: readonly Param[];
  body?: string;
}

export const OPERATIONS: Readonly<Record<string, Operation>> = {
${operations}
};

/** Each tool's risk (shared/risk.ts), from its HTTP method. Only read tools run without a person. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
${risks}
};

const TOOLS: Readonly<Record<string, { title: string; description: string; shape: Record<string, z.ZodType> }>> = {
${tools}
};

export interface BuiltRequest {
  method: Method;
  path: string;
  query: Query;
  headers: Record<string, string>;
  body?: object;
}

function own(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function scalar(value: unknown, what: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new ServiceError(what + ' must be a string, number or boolean.');
}

/** One path segment: encoded on its own, and never empty, "." or "..". */
export function encodePathValue(value: unknown, name: string): string {
  const text = scalar(value, 'Path parameter ' + name);
  if (text === '' || text === '.' || text === '..') {
    throw new ServiceError('Path parameter ' + name + ' must not be empty, "." or "..".');
  }
  return encodeURIComponent(text);
}

/** The request for one tool call. The URL comes from the template; input only fills its values. */
export function buildRequest(tool: string, args: Record<string, unknown>): BuiltRequest {
  const op = Object.prototype.hasOwnProperty.call(OPERATIONS, tool) ? OPERATIONS[tool] : undefined;
  if (op === undefined) throw new ServiceError('Unknown tool ' + tool + '.');
  let path = '';
  let rest = op.path;
  for (;;) {
    const open = rest.indexOf('{');
    if (open < 0) {
      path += rest;
      break;
    }
    const close = rest.indexOf('}', open);
    const name = rest.slice(open + 1, close);
    const param = op.params.find((p) => p.in === 'path' && p.name === name);
    const value = param === undefined ? undefined : args[param.key];
    if (value === undefined || value === null) throw new ServiceError('Missing path parameter ' + name + '.');
    path += rest.slice(0, open) + encodePathValue(value, name);
    rest = rest.slice(close + 1);
  }
  const query: Query = {};
  const headers: Record<string, string> = {};
  for (const param of op.params) {
    const value = args[param.key];
    if (param.in === 'path' || value === undefined || value === null) continue;
    const text = Array.isArray(value)
      ? value.map((item) => scalar(item, param.name)).join(',')
      : typeof value === 'object'
        ? JSON.stringify(value)
        : scalar(value, param.name);
    if (param.in === 'query') own(query, param.name, text);
    else {
      if (!printable(text) || text.length > 1000) throw new ServiceError('Header ' + param.name + ' must be printable text.');
      own(headers, param.name, text);
    }
  }
  const body = op.body === undefined ? undefined : args[op.body];
  return {
    method: op.method,
    path,
    query,
    headers,
    ...(body !== undefined && body !== null && typeof body === 'object' ? { body: body as object } : {}),
  };
}

export type ${pascal}Api = (request: BuiltRequest) => Promise<unknown>;

export interface ${pascal}Options {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * The API client. ${names.env}_URL (or DEFAULT_BASE_URL) is the base URL; the
 * credential comes from ${authHint(auth)} and is only ever sent to that origin.
 * Problems are reported by each tool call, never as a crash at start.
 */
export function create${pascal}Api(
  env: Record<string, string | undefined> = process.env,
  options: ${pascal}Options = {},
): ${pascal}Api {
  const problems: string[] = [];
  let base = '';
  const rawUrl = env[URL_VARIABLE]?.trim() || DEFAULT_BASE_URL;
  if (rawUrl !== '') {
    try {
      base = parseServiceUrl(URL_VARIABLE, rawUrl);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  const auth: Record<string, string> = {};
  const secrets: string[] = [];
${authCode(auth).join(NL)}

  return async (request: BuiltRequest): Promise<unknown> => {
    const client = createJsonClient({
      service: SERVICE,
      base,
      missingBase: problems.join(' ') || URL_VARIABLE + ' is not set.',
      configError: problems.join(' '),
      headers: { ...request.headers, ...auth },
      secrets,
      authHint: ${q(authHint(auth))},
      forbiddenHint: 'Check what the credential is allowed to do.',
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    });
    return client(request.method, request.path, request.query, request.body);
  };
}

function invalid(name: string, error: z.ZodError): ToolResult {
  const detail = error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.join('.') || 'input') + ': ' + issue.message)
    .join('; ');
  return errorResult('Invalid arguments for ' + name + ': ' + detail.slice(0, 500));
}

export function register${pascal}Tools(server: McpServer, api: ${pascal}Api): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  for (const [name, tool] of Object.entries(TOOLS)) {
    const schema = z.object(tool.shape);
    registerTool(
      name,
      { title: tool.title, description: tool.description, inputSchema: tool.shape },
      async (raw: never): Promise<ToolResult> => {
        const parsed = schema.safeParse(raw ?? {});
        if (!parsed.success) return invalid(name, parsed.error);
        try {
          return dataResult(name, await api(buildRequest(name, parsed.data as Record<string, unknown>)));
        } catch (error) {
          return errorResult(error instanceof ServiceError ? error.message : 'The ' + SERVICE + ' request failed.');
        }
      },
    );
  }
}

async function main(): Promise<void> {
  const api = create${pascal}Api();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  register${pascal}Tools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
`;

  const envEntries = [names.env + '_URL: ' + q('https://api.example.com'), ...authEnvs(auth).map((env) => env + ': ' + q('test-credential-' + env.toLowerCase()))];
  const sample = sampleTool(model);
  const credentialCheck =
    auth.kind === 'none'
      ? ''
      : auth.kind === 'basic'
        ? "      assert.ok(String(headers.get('authorization')).startsWith('Basic '));" + NL
        : '      assert.equal(headers.get(' + q(auth.kind === 'bearer' ? 'authorization' : auth.header.toLowerCase()) + '), ' +
          q((auth.kind === 'bearer' ? 'Bearer ' : '') + 'test-credential-' + auth.env.toLowerCase()) + ');' + NL;
  const sampleBlock =
    sample === undefined
      ? '  // No tool takes only path values, so there is no generic end-to-end call here.' + NL
      : `  it('calls the API under the base URL, with the credential, and fences the result', async () => {
    const seen: string[] = [];
    const tools = setup(async (url, init) => {
      seen.push(String(url));
      const headers = new Headers(init?.headers);
${credentialCheck}      assert.equal(init?.redirect, 'manual');
      return new Response(JSON.stringify({ ok: true }));
    });
    const result = await tools.get(${q(sample.op.tool)})!.call(${q(sample.args)});
    assert.equal(result.isError, undefined, result.content[0]!.text);
    assert.ok(result.content[0]!.text.startsWith(FENCE_OPEN));
    assert.ok(result.content[0]!.text.endsWith(FENCE_CLOSE));
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.startsWith('https://api.example.com/'), seen[0]);
  });

  it('does not follow a redirect', async () => {
    const tools = setup(async () => new Response('', { status: 302, headers: { location: 'https://elsewhere.example.com/' } }));
    const result = await tools.get(${q(sample.op.tool)})!.call(${q(sample.args)});
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /redirect/);
  });
`;

  const test = `import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { FENCE_CLOSE, FENCE_OPEN } from '../shared/untrusted';
import { OPERATIONS, TOOL_RISKS, buildRequest, create${pascal}Api, encodePathValue, register${pascal}Tools } from './index';

type Result = { content: Array<{ type: string; text: string }>; isError?: boolean };

interface Captured {
  config: { description: string; annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<Result>;
}

const ENV = { ${envEntries.join(', ')} };
const METHOD_RISK: Record<string, Risk> = { GET: 'read', HEAD: 'read', POST: 'write', PUT: 'write', PATCH: 'write', DELETE: 'destructive' };

function setup(fetcher: typeof fetch, env: Record<string, string> = ENV) {
  const tools = new Map<string, Captured>();
  const fakeServer = {
    registerTool(name: string, config: Captured['config'], call: Captured['call']) {
      tools.set(name, { config, call });
    },
  };
  register${pascal}Tools(fakeServer as unknown as Parameters<typeof register${pascal}Tools>[0], create${pascal}Api(env, { fetcher }));
  return tools;
}

describe(${q(names.title + ' MCP server (generated)')}, () => {
  it('registers one tool per operation, tagged with the risk of its HTTP method', () => {
    const tools = setup(async () => new Response('{}'));
    assert.equal(tools.size, Object.keys(OPERATIONS).length);
    for (const [name, tool] of tools) {
      const risk = TOOL_RISKS[name]!;
      assert.equal(risk, METHOD_RISK[OPERATIONS[name]!.method], name);
      assert.deepEqual(tool.config.annotations, riskAnnotations(risk), name);
      assert.ok(tool.config.description.startsWith(riskLabel(risk)), name);
    }
  });

  it('encodes each path value on its own and refuses . and ..', () => {
    assert.equal(encodePathValue('a/../b?c#d', 'x'), 'a%2F..%2Fb%3Fc%23d');
    for (const bad of ['', '.', '..']) assert.throws(() => encodePathValue(bad, 'x'), /must not be empty/);
    assert.throws(() => encodePathValue({ a: 1 }, 'x'), /string, number or boolean/);
  });

  it('keeps hostile path values inside their segment for every tool', () => {
    for (const [name, op] of Object.entries(OPERATIONS)) {
      const args: Record<string, unknown> = {};
      for (const param of op.params) if (param.in === 'path') args[param.key] = '../admin?x=1';
      const built = buildRequest(name, args);
      assert.ok(!built.path.includes('?'), name + ': ' + built.path);
      assert.ok(!built.path.split('/').includes('..'), name + ': ' + built.path);
      if (op.params.some((p) => p.in === 'path')) assert.ok(built.path.includes('..%2Fadmin%3Fx%3D1'), name);
    }
  });

  it('reports bad arguments as a tool error', async () => {
    const tools = setup(async () => new Response('{}'));
    for (const [name, tool] of tools) {
      const result = await tool.call({ __not_a_parameter__: [] });
      if (result.isError) assert.match(result.content[0]!.text, /Invalid arguments|Missing path parameter/, name);
    }
  });

  it('refuses plain http to another host before any request', async () => {
    let calls = 0;
    const api = create${pascal}Api({ ...ENV, ${names.env}_URL: 'http://api.example.com' }, {
      fetcher: async () => {
        calls += 1;
        return new Response('{}');
      },
    });
    const [name, op] = Object.entries(OPERATIONS)[0]!;
    const args: Record<string, unknown> = {};
    for (const param of op.params) if (param.in === 'path') args[param.key] = 'sample-1';
    await assert.rejects(api(buildRequest(name, args)), /https/);
    assert.equal(calls, 0);
  });

${sampleBlock}});
`;
  return { index, test };
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

export function generateFromText(
  text: string,
  fileName: string,
  options: { name: string; prefix?: string; baseUrl?: string; auth?: string },
): { model: SpecModel; files: GeneratedFiles; names: ScaffoldNames; baseUrl: string } {
  const names = scaffoldNames(options.name);
  const prefix = options.prefix ?? names.snake + '_';
  if (!validPrefix(prefix)) {
    throw new SpecError('--prefix must be up to 24 lowercase letters, digits and _, starting with a letter (or empty).');
  }
  const auth = parseAuth(options.auth);
  const model = buildSpecModel(parseSpecText(text, fileName), { prefix });
  let baseUrl = options.baseUrl ?? '';
  if (baseUrl !== '') {
    const problem = baseUrlProblem(baseUrl);
    if (problem !== '') throw new SpecError('--base-url ' + problem + '.');
  } else if (model.server !== '' && baseUrlProblem(model.server) === '') {
    baseUrl = model.server;
  }
  return { model, files: renderServer(model, names, auth, baseUrl), names, baseUrl };
}

export function mcpGenerate(specPath: string | undefined, options: GenerateOptions): number {
  const name = (options.name ?? '').trim();
  if (!validMcpName(name)) {
    console.error(chalk.red('✗ --name: ' + MCP_NAME_RULE));
    return 1;
  }
  if (RESERVED.has(name)) {
    console.error(chalk.red('✗ "' + name + '" is a reserved name.'));
    return 1;
  }
  const cwd = options.cwd ?? process.cwd();
  const root = findVigylRoot(cwd);
  if (root === undefined) {
    console.error(chalk.red('✗ Run this inside a Vigyl checkout (the repository with packages/mcp-servers).'));
    console.error(chalk.gray('  git clone https://github.com/ankithm-113/vigyl && cd vigyl && npm ci'));
    return 1;
  }
  if (specPath === undefined || specPath.trim() === '') {
    console.error(chalk.red('✗ Give the OpenAPI file: vigyl mcp generate <openapi.json|yaml> --name <name>'));
    return 1;
  }

  const file = path.resolve(cwd, specPath);
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('not a file');
    if (stat.size > MAX_SPEC_BYTES) {
      console.error(chalk.red('✗ The spec is larger than ' + MAX_SPEC_BYTES + ' bytes.'));
      return 1;
    }
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    console.error(chalk.red('✗ Could not read ' + specPath + ': ' + (err as Error).message));
    return 1;
  }

  let generated: ReturnType<typeof generateFromText>;
  try {
    generated = generateFromText(text, file, {
      name,
      ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.auth === undefined ? {} : { auth: options.auth }),
    });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }

  const pkgDir = path.join(root, 'packages', 'mcp-servers');
  const srcDir = path.join(pkgDir, 'src');
  const target = path.join(srcDir, name);
  const bin = 'vigyl-mcp-' + name;
  const pkgFile = path.join(pkgDir, 'package.json');
  const pkgText = fs.readFileSync(pkgFile, 'utf8');
  const pkg = JSON.parse(pkgText) as { bin?: Record<string, string> };
  const existing = fs.readdirSync(srcDir).map((entry) => entry.toLowerCase());
  if (existing.includes(name) || path.dirname(target) !== srcDir) {
    console.error(chalk.red('✗ packages/mcp-servers/src/' + name + ' already exists.'));
    return 1;
  }
  if (pkg.bin && Object.prototype.hasOwnProperty.call(pkg.bin, bin)) {
    console.error(chalk.red('✗ packages/mcp-servers/package.json already has a ' + bin + ' bin.'));
    return 1;
  }

  try {
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'index.ts'), generated.files.index, { flag: 'wx' });
    fs.writeFileSync(path.join(target, 'index.test.ts'), generated.files.test, { flag: 'wx' });
    pkg.bin = { ...(pkg.bin ?? {}), [bin]: 'dist/' + name + '/index.js' };
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + (pkgText.endsWith(NL) ? NL : ''));
  } catch (err) {
    fs.rmSync(target, { recursive: true, force: true });
    console.error(chalk.red('✗ Could not write the server: ' + (err as Error).message));
    return 1;
  }

  const { model, names, baseUrl } = generated;
  const count = (risk: Risk): number => model.operations.filter((op) => op.risk === risk).length;
  console.log(chalk.green('✓ Created packages/mcp-servers/src/' + name + '/index.ts and index.test.ts'));
  console.log(chalk.green('✓ Added the ' + bin + ' bin to packages/mcp-servers/package.json'));
  console.log(
    '  ' + model.operations.length + ' tools from ' + model.title + (model.version === '' ? '' : ' ' + model.version) +
      ': ' + count('read') + ' read, ' + count('write') + ' write, ' + count('destructive') + ' destructive.',
  );
  for (const note of model.notes) console.log(chalk.yellow('  ! ' + note));
  const destructive = model.operations.filter((op) => op.risk === 'destructive');
  if (destructive.length > 0) {
    console.log('');
    console.log(chalk.yellow('  Destructive tools (each one waits for a person to approve it; nothing was added to any list):'));
    for (const op of destructive) console.log(chalk.yellow('    ' + op.tool + '  ' + op.method + ' ' + op.path));
  }
  console.log(chalk.gray('  Write tools wait for approval too; only read tools run without a person.'));
  console.log('');
  console.log('  Next:');
  console.log(chalk.cyan('    npm test -w @vigylx/mcp-servers'));
  console.log('  Review the tool descriptions (they came from the spec), then add it to vigyl.config.json:');
  const env: Record<string, string> = { [names.env + '_URL']: '${' + names.env + '_URL}' };
  for (const variable of authEnvs(parseAuth(options.auth))) env[variable] = '${' + variable + '}';
  console.log(chalk.gray('    { "name": "' + name + '", "command": "' + bin + '", "env": ' + JSON.stringify(env) + ' }'));
  if (baseUrl === '') console.log(chalk.yellow('  The spec has no usable https server: set ' + names.env + '_URL.'));
  return 0;
}
