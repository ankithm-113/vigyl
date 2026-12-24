/**
 * AWS Signature Version 4, written out, for the AWS APIs this package calls
 * without an SDK client: Cost Explorer, EC2 and Elastic Load Balancing v2
 * (Month 15; no new npm dependency). The CloudWatch server keeps using the
 * SDK. Credentials still come from the SDK's default chain (see aws-http.ts),
 * so a profile, SSO or an instance role work the same way as for CloudWatch.
 *
 * Checked against AWS's published test vector (aws-sigv4.test.ts).
 */
import { createHash, createHmac } from 'node:crypto';

export const ALGORITHM = 'AWS4-HMAC-SHA256';
const NL = String.fromCharCode(10);

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SignInput {
  method: string;
  url: string;
  /** Headers to send and sign, besides host and x-amz-date (added here). */
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  /** Milliseconds since the epoch. */
  now: number;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** RFC 3986 encoding as SigV4 wants it: everything except A-Z a-z 0-9 - _ . ~ is percent-encoded. */
export function uriEncode(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const unreserved = (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) ||
      byte === 45 || byte === 95 || byte === 46 || byte === 126;
    out += unreserved ? String.fromCharCode(byte) : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

/** 20150830T123600Z and 20150830 for a time. */
export function amzDates(ms: number): { amzDate: string; dateStamp: string } {
  const iso = new Date(ms).toISOString();
  const amzDate = iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + 'T' +
    iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function collapseSpaces(value: string): string {
  return value.trim().split(' ').filter((part) => part !== '').join(' ');
}

/** The canonical request and the signed header list (non-S3 rules: the path is encoded twice). */
export function canonicalRequest(
  method: string,
  url: URL,
  headers: Record<string, string>,
  payloadHash: string,
): { text: string; signedHeaders: string } {
  const path = url.pathname === '' ? '/' : url.pathname;
  const canonicalPath = path.split('/').map((segment) => uriEncode(uriEncode(decodeURIComponent(segment)))).join('/');

  const pairs: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => pairs.push([uriEncode(key), uriEncode(value)]));
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const query = pairs.map(([k, v]) => k + '=' + v).join('&');

  const lower = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) lower.set(name.toLowerCase(), collapseSpaces(value));
  const names = [...lower.keys()].sort();
  const canonicalHeaders = names.map((name) => name + ':' + lower.get(name) + NL).join('');
  const signedHeaders = names.join(';');

  return {
    text: [method.toUpperCase(), canonicalPath, query, canonicalHeaders, signedHeaders, payloadHash].join(NL),
    signedHeaders,
  };
}

export function signingKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmac('AWS4' + secret, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/**
 * The headers to send: the given ones plus x-amz-date, x-amz-security-token
 * (temporary credentials) and Authorization. Host is signed but not returned:
 * fetch sets it from the URL, which is what was signed.
 */
export function signRequest(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const { amzDate, dateStamp } = amzDates(input.now);
  const toSend: Record<string, string> = { ...input.headers, 'x-amz-date': amzDate };
  if (input.credentials.sessionToken) toSend['x-amz-security-token'] = input.credentials.sessionToken;

  const payloadHash = sha256Hex(input.body);
  const { text, signedHeaders } = canonicalRequest(input.method, url, { host: url.host, ...toSend }, payloadHash);
  const scope = dateStamp + '/' + input.region + '/' + input.service + '/aws4_request';
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(text)].join(NL);
  const signature = createHmac('sha256', signingKey(input.credentials.secretAccessKey, dateStamp, input.region, input.service))
    .update(stringToSign, 'utf8')
    .digest('hex');

  toSend.Authorization = ALGORITHM + ' Credential=' + input.credentials.accessKeyId + '/' + scope +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
  return toSend;
}
