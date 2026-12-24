/**
 * Signed AWS calls without an SDK client (Month 15: Cost Explorer, EC2, ELBv2).
 *
 * - the host is fixed per service and region; tests replace it only through a
 *   constructor argument, never an environment variable
 * - credentials come from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (and
 *   AWS_SESSION_TOKEN) when set, otherwise from the SDK's default chain via
 *   the CloudWatch client this package already depends on (profiles, SSO,
 *   instance and container roles), so no new dependency is needed
 * - redirects are never followed, every call has a timeout and a byte cap
 * - only AWS's error code is relayed (a plain word), never its message, which
 *   can carry account ids and ARNs
 */
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';

import { signRequest, type AwsCredentials } from './aws-sigv4';

export const AWS_TIMEOUT_MS = 15_000;
export const AWS_MAX_BYTES = 8 * 1024 * 1024;

/** A failure whose message is ours and safe to show. */
export class AwsError extends Error {}

export type CredentialSource = () => Promise<AwsCredentials>;

/** Credentials from the environment, else the SDK default chain (resolved per call; the SDK caches). */
export function awsCredentialSource(env: Record<string, string | undefined>, region: string): CredentialSource {
  const id = env.AWS_ACCESS_KEY_ID?.trim() ?? '';
  const secret = env.AWS_SECRET_ACCESS_KEY?.trim() ?? '';
  if (id && secret) {
    const token = env.AWS_SESSION_TOKEN?.trim();
    const fixed: AwsCredentials = { accessKeyId: id, secretAccessKey: secret, ...(token ? { sessionToken: token } : {}) };
    return async () => fixed;
  }
  let client: CloudWatchClient | undefined;
  return async () => {
    client ??= new CloudWatchClient({ region });
    try {
      const resolved = await client.config.credentials();
      return {
        accessKeyId: resolved.accessKeyId,
        secretAccessKey: resolved.secretAccessKey,
        ...(resolved.sessionToken ? { sessionToken: resolved.sessionToken } : {}),
      };
    } catch {
      throw new AwsError('No AWS credentials were found (set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or AWS_PROFILE).');
    }
  };
}

export interface AwsEndpoint {
  /** The signing name, e.g. ce, ec2, elasticloadbalancing. */
  service: string;
  region: string;
  /** https://<host>, fixed in code. */
  url: string;
}

export interface AwsClientOptions {
  credentials: CredentialSource;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
}

export interface AwsReply {
  status: number;
  text: string;
}

/** True for a plain identifier such as AccessDeniedException or DryRunOperation. */
function plainCode(value: string): boolean {
  if (value.length < 1 || value.length > 100) return false;
  const first = value.charCodeAt(0);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') ||
      char === '.' || char === '_';
    if (!ok) return false;
  }
  return true;
}

/** AWS's error code from a JSON (__type) or XML (<Code>) error body, or ''. */
export function awsErrorCode(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      const raw = typeof parsed.__type === 'string' ? parsed.__type : typeof parsed.code === 'string' ? parsed.code : '';
      const code = raw.includes('#') ? raw.slice(raw.lastIndexOf('#') + 1) : raw;
      return plainCode(code) ? code : '';
    }
  } catch { /* not JSON */ }
  const start = text.indexOf('<Code>');
  const end = start >= 0 ? text.indexOf('</Code>', start) : -1;
  if (start < 0 || end < 0) return '';
  const code = text.slice(start + 6, end).trim();
  return plainCode(code) ? code : '';
}

async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new AwsError('AWS response was too large.');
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
      throw new AwsError('AWS response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One signed POST to "/" with the given body. Returns 2xx and 4xx replies; throws on 5xx, redirects and transport errors. */
export async function awsPost(
  endpoint: AwsEndpoint,
  options: AwsClientOptions,
  headers: Record<string, string>,
  body: string,
): Promise<AwsReply> {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? AWS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const credentials = await options.credentials();
  const url = endpoint.url.endsWith('/') ? endpoint.url : endpoint.url + '/';
  const signed = signRequest({
    method: 'POST', url, headers, body, region: endpoint.region, service: endpoint.service, credentials, now: now(),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const late = 'AWS did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';
  try {
    let response: Response;
    try {
      response = await fetcher(url, { method: 'POST', headers: signed, body, redirect: 'manual', signal: controller.signal });
    } catch {
      throw new AwsError(controller.signal.aborted ? late : 'Could not reach AWS (' + endpoint.service + ').');
    }
    const status = response.status;
    if (status === 0 || (status >= 300 && status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new AwsError('AWS answered with a redirect (HTTP ' + status + '); not followed.');
    }
    if (status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new AwsError('AWS had a server error (HTTP ' + status + '). Try again later.');
    }
    let text: string;
    try {
      text = await readCapped(response, options.maxBytes ?? AWS_MAX_BYTES);
    } catch (error) {
      if (error instanceof AwsError) throw error;
      throw new AwsError(controller.signal.aborted ? late : 'Could not read the AWS response.');
    }
    return { status, text };
  } finally {
    clearTimeout(timer);
  }
}

/** The error for a non-2xx reply: the status and AWS's code, never its message. */
export function awsRejection(reply: AwsReply): AwsError {
  const code = awsErrorCode(reply.text);
  const head = 'AWS rejected the request (HTTP ' + reply.status + (code ? ': ' + code : '') + ').';
  if (code === 'AccessDeniedException' || code === 'UnauthorizedOperation' || code === 'AccessDenied' || reply.status === 403) {
    return new AwsError(head + ' The credentials lack a permission for this call (see the IAM policy in the docs).');
  }
  if (code.startsWith('Throttl') || code === 'RequestLimitExceeded' || code === 'LimitExceededException') {
    return new AwsError(head + ' Try again in a minute.');
  }
  return new AwsError(head);
}

/** A JSON 1.1 call (Cost Explorer, Secrets Manager): POST / with X-Amz-Target. */
export async function awsJson<T>(endpoint: AwsEndpoint, options: AwsClientOptions, target: string, body: object): Promise<T> {
  const reply = await awsPost(endpoint, options, {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-target': target,
  }, JSON.stringify(body));
  if (reply.status < 200 || reply.status >= 300) throw awsRejection(reply);
  try {
    return JSON.parse(reply.text || '{}') as T;
  } catch {
    throw new AwsError('AWS returned a response that is not JSON.');
  }
}

/** A Query-protocol call (EC2, ELBv2): a form body, XML back. Non-2xx replies are returned for the caller (dry runs). */
export async function awsQuery(
  endpoint: AwsEndpoint,
  options: AwsClientOptions,
  params: Record<string, string>,
): Promise<{ ok: boolean; status: number; code: string; xml?: XmlNode }> {
  const body = new URLSearchParams(params).toString();
  const reply = await awsPost(endpoint, options, { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body);
  if (reply.status < 200 || reply.status >= 300) return { ok: false, status: reply.status, code: awsErrorCode(reply.text) };
  let xml: XmlNode;
  try {
    xml = parseXml(reply.text);
  } catch {
    throw new AwsError('AWS returned a response that is not XML.');
  }
  return { ok: true, status: reply.status, code: '', xml };
}

// ---------------------------------------------------------------------------
// A small XML reader for the EC2 and ELBv2 replies: elements and text only.
// No DTDs, no custom entities; namespace prefixes are dropped.
// ---------------------------------------------------------------------------

export interface XmlNode {
  name: string;
  children: XmlNode[];
  text: string;
}

const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 200_000;

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    const amp = value.indexOf('&', i);
    if (amp < 0) {
      out += value.slice(i);
      break;
    }
    out += value.slice(i, amp);
    const semi = value.indexOf(';', amp);
    if (semi < 0 || semi - amp > 10) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const entity = value.slice(amp + 1, semi);
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (named[entity] !== undefined) out += named[entity];
    else if (entity.startsWith('#x') || entity.startsWith('#X')) out += String.fromCodePoint(parseInt(entity.slice(2), 16) || 63);
    else if (entity.startsWith('#')) out += String.fromCodePoint(Number(entity.slice(1)) || 63);
    else out += '&' + entity + ';';
    i = semi + 1;
  }
  return out;
}

function localName(raw: string): string {
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

/** Parse a document into its root element. Throws on malformed input. */
export function parseXml(text: string): XmlNode {
  const root: XmlNode = { name: '#document', children: [], text: '' };
  const stack: XmlNode[] = [root];
  let nodes = 0;
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) stack[stack.length - 1]!.text += decodeEntities(text.slice(i, lt));
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt);
      if (end < 0) throw new Error('bad xml');
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt);
      if (end < 0) throw new Error('bad xml');
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt);
      if (end < 0) throw new Error('bad xml');
      stack[stack.length - 1]!.text += text.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (text.startsWith('<!', lt)) throw new Error('xml declarations are not accepted');
    const gt = text.indexOf('>', lt);
    if (gt < 0) throw new Error('bad xml');
    const inner = text.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith('/')) {
      const name = localName(inner.slice(1).trim());
      const open = stack.pop();
      if (!open || open === root || open.name !== name) throw new Error('bad xml');
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    let nameEnd = 0;
    while (nameEnd < body.length && body.charCodeAt(nameEnd) > 32) nameEnd += 1;
    const node: XmlNode = { name: localName(body.slice(0, nameEnd)), children: [], text: '' };
    if (!node.name) throw new Error('bad xml');
    nodes += 1;
    if (nodes > MAX_XML_NODES) throw new Error('xml too large');
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) {
      stack.push(node);
      if (stack.length > MAX_XML_DEPTH) throw new Error('xml too deep');
    }
  }
  if (stack.length !== 1) throw new Error('bad xml');
  const top = root.children[0];
  if (!top) throw new Error('empty xml');
  return top;
}

export function xmlChild(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}

/** Follow a path of element names, e.g. ['volumeSet', 'item']: every match at the last step. */
export function xmlAll(node: XmlNode | undefined, path: readonly string[]): XmlNode[] {
  let current: XmlNode[] = node ? [node] : [];
  for (const name of path) current = current.flatMap((n) => n.children.filter((c) => c.name === name));
  return current;
}

/** The trimmed text of a child element, or undefined. */
export function xmlText(node: XmlNode | undefined, name: string, max = 500): string | undefined {
  const found = xmlChild(node, name);
  return found ? found.text.trim().slice(0, max) : undefined;
}
