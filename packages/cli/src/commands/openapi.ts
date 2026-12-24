/**
 * OpenAPI 3 to a list of tool models (`vigyl mcp generate`, Month 16).
 *
 * Each operation becomes one tool: GET and HEAD are `read`, POST, PUT and
 * PATCH `write`, DELETE `destructive`. Its input is the path, query and
 * header parameters plus the JSON request body, with $refs resolved: local
 * ones only (#/components/...), and a cycle is refused rather than unrolled.
 */
import { YamlError, parseYaml } from './yaml-lite';

export type Risk = 'read' | 'write' | 'destructive';
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type JsonSchema = Record<string, unknown>;

export const METHOD_RISKS: Readonly<Record<HttpMethod, Risk>> = {
  GET: 'read',
  HEAD: 'read',
  POST: 'write',
  PUT: 'write',
  PATCH: 'write',
  DELETE: 'destructive',
};

/** The most tools one spec may produce: past this the model's tool list is unusable anyway. */
export const MAX_TOOLS = 300;
/** A spec file bigger than this is refused. */
export const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_NAME = 64;
const MAX_DESCRIPTION = 300;
/** Nodes produced while resolving $refs: a DAG of refs can grow exponentially. */
const MAX_RESOLVED_NODES = 200_000;
const MAX_REF_DEPTH = 64;

export class SpecError extends Error {}

export interface ParamModel {
  /** The name in the spec (sent on the wire). */
  name: string;
  /** The tool argument name (unique within the tool). */
  key: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schema: JsonSchema;
  description: string;
}

export interface OperationModel {
  tool: string;
  method: HttpMethod;
  path: string;
  risk: Risk;
  title: string;
  description: string;
  params: ParamModel[];
  body?: { key: string; required: boolean; schema: JsonSchema };
}

export interface SpecModel {
  title: string;
  version: string;
  /** The first usable server URL, or ''. */
  server: string;
  operations: OperationModel[];
  /** Things skipped, for the person running the generator. */
  notes: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Printable text on one line, capped: spec text ends up in tool descriptions. */
export function cleanText(value: unknown, max = MAX_DESCRIPTION): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const control = code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff);
    out += control ? ' ' : char;
  }
  out = out.split(' ').filter((part) => part !== '').join(' ');
  return out.length > max ? out.slice(0, max - 3) + '...' : out;
}

/** Parse a spec file's text: JSON, or the YAML subset in yaml-lite.ts. */
export function parseSpecText(text: string, fileName: string): Record<string, unknown> {
  const trimmed = text.trim();
  let parsed: unknown;
  if (fileName.toLowerCase().endsWith('.json') || trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new SpecError('The spec is not valid JSON: ' + (err as Error).message);
    }
  } else {
    try {
      parsed = parseYaml(text);
    } catch (err) {
      if (err instanceof YamlError) throw new SpecError(err.message);
      throw err;
    }
  }
  if (!isRecord(parsed)) throw new SpecError('The spec must be an object at the top level.');
  return parsed;
}

function decodePointer(token: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(token);
  } catch {
    decoded = token;
  }
  return decoded.split('~1').join('/').split('~0').join('~');
}

/**
 * Resolve local $refs below `node`. A ref that leads back to itself is
 * refused (a recursive schema has no finite tool input), and so is any ref
 * outside this file.
 */
export class RefResolver {
  private nodes = 0;

  constructor(private readonly root: Record<string, unknown>) {}

  lookup(ref: string): unknown {
    if (!ref.startsWith('#/')) {
      throw new SpecError('Only local $refs (#/...) are supported; found "' + cleanText(ref, 120) + '". Bundle the spec into one file first.');
    }
    let target: unknown = this.root;
    for (const token of ref.slice(2).split('/').map(decodePointer)) {
      if (!isRecord(target) && !Array.isArray(target)) target = undefined;
      else target = Object.prototype.hasOwnProperty.call(target, token) ? (target as Record<string, unknown>)[token] : undefined;
      if (target === undefined) throw new SpecError('$ref "' + cleanText(ref, 120) + '" points at nothing.');
    }
    return target;
  }

  resolve(node: unknown, stack: readonly string[] = []): unknown {
    this.nodes += 1;
    if (this.nodes > MAX_RESOLVED_NODES) throw new SpecError('Resolving $refs produced too many nodes; the spec is too large or too tangled.');
    if (stack.length > MAX_REF_DEPTH) throw new SpecError('$refs nest more than ' + MAX_REF_DEPTH + ' deep.');
    if (Array.isArray(node)) return node.map((item) => this.resolve(item, stack));
    if (!isRecord(node)) return node;
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      if (stack.includes(ref)) {
        throw new SpecError('$ref cycle: ' + [...stack.slice(stack.indexOf(ref)), ref].map((r) => cleanText(r, 80)).join(' -> ') + '. Recursive schemas are not supported.');
      }
      const resolved = this.resolve(this.lookup(ref), [...stack, ref]);
      // 3.1 allows a description beside $ref; it wins over the target's.
      if (isRecord(resolved) && typeof node['description'] === 'string') return { ...resolved, description: node['description'] };
      return resolved;
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      Object.defineProperty(out, key, { value: this.resolve(value, stack), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
}

/** camelCase, kebab and paths to snake_case: lower-case letters, digits and single underscores. */
export function snakeName(raw: string): string {
  let out = '';
  let previousLower = false;
  for (const char of raw) {
    const lower = char >= 'a' && char <= 'z';
    const upper = char >= 'A' && char <= 'Z';
    const digit = char >= '0' && char <= '9';
    if (upper) {
      if (previousLower) out += '_';
      out += char.toLowerCase();
    } else if (lower || digit) out += char;
    else out += '_';
    previousLower = lower || digit;
  }
  return out.split('_').filter((part) => part !== '').join('_');
}

/** Names unique case-insensitively; the second "x" becomes "x_2". */
export function uniqueName(base: string, taken: Set<string>, max = MAX_TOOL_NAME): string {
  let name = base.slice(0, max);
  let n = 2;
  while (taken.has(name.toLowerCase())) {
    const suffix = '_' + n;
    name = base.slice(0, max - suffix.length) + suffix;
    n += 1;
  }
  taken.add(name.toLowerCase());
  return name;
}

/** A safe argument name: letters, digits, _ . - (the original wire name is kept separately). */
function argName(raw: string): string {
  let out = '';
  for (const char of raw) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '_' || char === '.' || char === '-';
    out += ok ? char : '_';
  }
  return out === '' ? 'arg' : out.slice(0, 64);
}

/** Header parameters a tool may never set: the credential and the transport own these. */
const RESERVED_HEADERS = new Set(['authorization', 'cookie', 'host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding', 'proxy-authorization']);

function isHeaderToken(name: string): boolean {
  if (name.length === 0 || name.length > 64) return false;
  for (const char of name) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-' || char === '_';
    if (!ok) return false;
  }
  return true;
}

function jsonBodySchema(content: Record<string, unknown>): JsonSchema | undefined {
  const types = Object.keys(content);
  const json = types.find((t) => t.toLowerCase().split(';')[0]!.trim() === 'application/json') ??
    types.find((t) => t.toLowerCase().split(';')[0]!.trim().endsWith('+json'));
  if (json === undefined) return undefined;
  return asRecord(asRecord(content[json])['schema']);
}

/** The template's {placeholders}, or undefined when the braces do not balance. */
export function pathPlaceholders(template: string): string[] | undefined {
  const names: string[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf('{', i);
    const close = template.indexOf('}', i);
    if (open < 0) return close < 0 ? names : undefined;
    if (close < open) return undefined;
    const end = template.indexOf('}', open);
    if (end < 0) return undefined;
    const name = template.slice(open + 1, end);
    if (name === '' || name.includes('{')) return undefined;
    names.push(name);
    i = end + 1;
  }
  return names;
}

/**
 * The literal parts of a path template come from the spec, not from input,
 * but they still must not reach outside the base path or add a query.
 */
export function templateProblem(template: string): string {
  for (const char of template) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127) return 'it contains spaces or control characters';
    if (char === '?' || char === '#' || char === '%' || char === String.fromCharCode(92)) return 'it contains ' + char;
  }
  for (const segment of template.split('/')) {
    if (segment === '.' || segment === '..') return 'it contains a . or .. segment';
  }
  return '';
}

/** First server URL usable as a base: absolute, variables filled from their defaults. */
function firstServer(spec: Record<string, unknown>): string {
  const servers = spec['servers'];
  if (!Array.isArray(servers)) return '';
  for (const entry of servers) {
    const server = asRecord(entry);
    let url = typeof server['url'] === 'string' ? server['url'] : '';
    for (const [name, variable] of Object.entries(asRecord(server['variables']))) {
      const fallback = asRecord(variable)['default'];
      if (typeof fallback === 'string') url = url.split('{' + name + '}').join(fallback);
    }
    if (url.startsWith('https://') || url.startsWith('http://')) return url;
  }
  return '';
}

export interface ModelOptions {
  /** Tool name prefix, e.g. "pets_". */
  prefix: string;
}

export function buildSpecModel(spec: Record<string, unknown>, options: ModelOptions): SpecModel {
  const version = spec['openapi'];
  if (typeof version !== 'string' || !version.startsWith('3.')) {
    if (typeof spec['swagger'] === 'string') {
      throw new SpecError('This is a Swagger 2.0 spec. Convert it to OpenAPI 3 first (for example with swagger2openapi).');
    }
    throw new SpecError('Only OpenAPI 3.x specs are supported (no "openapi: 3..." field found).');
  }
  const resolver = new RefResolver(spec);
  const info = asRecord(spec['info']);
  const notes: string[] = [];
  const operations: OperationModel[] = [];
  const taken = new Set<string>();

  const paths = asRecord(spec['paths']);
  for (const [template, rawItem] of Object.entries(paths)) {
    const item = asRecord(resolver.resolve(rawItem));
    if (!template.startsWith('/')) {
      notes.push('Skipped path "' + cleanText(template, 80) + '": paths must start with /.');
      continue;
    }
    const unsafe = templateProblem(template);
    if (unsafe !== '') {
      notes.push('Skipped path "' + cleanText(template, 80) + '": ' + unsafe + '.');
      continue;
    }
    const placeholders = pathPlaceholders(template);
    if (placeholders === undefined) {
      notes.push('Skipped path "' + cleanText(template, 80) + '": its {braces} do not balance.');
      continue;
    }
    const shared = Array.isArray(item['parameters']) ? item['parameters'] : [];
    for (const lower of ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace']) {
      if (!isRecord(item[lower])) continue;
      const method = lower.toUpperCase() as HttpMethod;
      if (!(method in METHOD_RISKS)) {
        notes.push('Skipped ' + method + ' ' + cleanText(template, 80) + ': only GET, HEAD, POST, PUT, PATCH and DELETE become tools.');
        continue;
      }
      const op = asRecord(item[lower]);
      const label = method + ' ' + cleanText(template, 120);

      // Operation parameters override path-level ones with the same name and location.
      const merged = new Map<string, Record<string, unknown>>();
      for (const raw of [...shared, ...(Array.isArray(op['parameters']) ? op['parameters'] : [])]) {
        const param = asRecord(raw);
        if (typeof param['name'] !== 'string' || typeof param['in'] !== 'string') continue;
        merged.set(param['in'] + ' ' + param['name'], param);
      }

      const params: ParamModel[] = [];
      const keys = new Set<string>();
      let skip = '';
      for (const param of merged.values()) {
        const where = param['in'] as string;
        const name = param['name'] as string;
        if (where === 'cookie') {
          notes.push(label + ': cookie parameter "' + cleanText(name, 60) + '" left out.');
          continue;
        }
        if (where !== 'path' && where !== 'query' && where !== 'header') continue;
        if (where === 'path' && !placeholders.includes(name)) {
          notes.push(label + ': path parameter "' + cleanText(name, 60) + '" is not in the path; left out.');
          continue;
        }
        if (where === 'header' && (!isHeaderToken(name) || RESERVED_HEADERS.has(name.toLowerCase()))) {
          if (param['required'] === true) skip = 'it requires the header "' + cleanText(name, 60) + '", which a tool may not set';
          else notes.push(label + ': header "' + cleanText(name, 60) + '" left out (reserved or not a header name).');
          continue;
        }
        let key = argName(name);
        if (keys.has(key.toLowerCase())) key = argName(where + '_' + name);
        key = uniqueName(key, keys);
        const schema = isRecord(param['schema']) ? param['schema'] : isRecord(param['content']) ? asRecord(jsonBodySchema(param['content'])) : {};
        params.push({
          name,
          key,
          in: where,
          required: where === 'path' || param['required'] === true,
          schema,
          description: cleanText(param['description'], 200),
        });
      }
      for (const name of placeholders) {
        if (!params.some((p) => p.in === 'path' && p.name === name)) {
          // The spec forgot to declare it; it is still needed to build the URL.
          const key = uniqueName(argName(name), keys);
          params.push({ name, key, in: 'path', required: true, schema: { type: 'string' }, description: '' });
        }
      }

      let body: OperationModel['body'];
      if (isRecord(op['requestBody'])) {
        const requestBody = asRecord(op['requestBody']);
        const schema = jsonBodySchema(asRecord(requestBody['content']));
        if (schema === undefined) {
          if (requestBody['required'] === true) skip = 'its request body is not JSON';
          else notes.push(label + ': a non-JSON request body left out.');
        } else {
          const key = uniqueName(keys.has('body') ? 'request_body' : 'body', keys);
          body = { key, required: requestBody['required'] === true, schema };
        }
      }
      if (skip !== '') {
        notes.push('Skipped ' + label + ': ' + skip + '.');
        continue;
      }

      const operationId = typeof op['operationId'] === 'string' ? op['operationId'] : '';
      const base = snakeName(operationId) || snakeName(lower + '_' + template) || lower;
      const tool = uniqueName(options.prefix + base, taken);
      const summary = cleanText(op['summary']) || cleanText(op['description']);
      operations.push({
        tool,
        method,
        path: template,
        risk: METHOD_RISKS[method],
        title: cleanText(op['summary'], 80) || label,
        description: (summary === '' ? '' : summary + ' ') + '(' + label + ')',
        params,
        ...(body === undefined ? {} : { body }),
      });
      if (operations.length > MAX_TOOLS) {
        throw new SpecError('The spec has more than ' + MAX_TOOLS + ' operations; split it into smaller specs.');
      }
    }
  }
  if (operations.length === 0) throw new SpecError('The spec has no operations that can become tools.');
  return {
    title: cleanText(info['title'], 80) || 'API',
    version: cleanText(info['version'], 40),
    server: firstServer(spec),
    operations,
    notes,
  };
}
