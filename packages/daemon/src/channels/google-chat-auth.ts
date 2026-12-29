import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const options = () => ({ signal: AbortSignal.timeout(8000), redirect: 'error' as const });

export function validToken(token: string, keys: Map<string, KeyObject>, audience: string, email: string): boolean {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [header, payload, signature] = parts as [string, string, string];
    const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString());
    const key = keys.get(kid);
    if (alg !== 'RS256' || !key || !verify('RSA-SHA256', Buffer.from(header + '.' + payload),
      key, Buffer.from(signature, 'base64url'))) return false;
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const now = Date.now() / 1000;
    return ['accounts.google.com', 'https://accounts.google.com'].includes(c.iss) &&
      c.aud === audience && c.email === email && c.email_verified === true &&
      Number.isFinite(c.exp) && c.exp > now && Number.isFinite(c.iat) && c.iat <= now + 60 &&
      c.exp > c.iat && c.exp - c.iat <= 3900;
  } catch {
    return false;
  }
}

export function googleTransport(audience: string, sender: string, credentials: string) {
  let email: string;
  let privateKey: string;
  try {
    const account = JSON.parse(credentials);
    email = account.client_email;
    privateKey = account.private_key;
    if (!email || !privateKey || account.type !== 'service_account') throw new Error();
  } catch {
    throw new Error('Invalid Google Chat service account configuration');
  }
  let keys = new Map<string, KeyObject>();
  let refreshAt = 0;
  let refresh: Promise<void> | undefined;
  async function loadKeys() {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/certs', options());
    if (!response.ok) throw new Error('Google signing keys unavailable');
    const data = await response.json() as { keys: Array<{ kid: string; kty: string; n: string; e: string }> };
    const next = new Map<string, KeyObject>();
    for (const k of data.keys) {
      if (k.kty === 'RSA') next.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
    }
    keys = next;
    const ttl = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] ?? 300);
    refreshAt = Date.now() + Math.min(ttl, 600) * 1000;
  }

  let access = '';
  let expires = 0;
  async function bearer() {
    if (access && Date.now() < expires) return access;
    const iat = Math.floor(Date.now() / 1000);
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
      iss: email, scope: 'https://www.googleapis.com/auth/chat.bot', aud: tokenUrl, iat, exp: iat + 3600,
    });
    const assertion = input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    const response = await fetch(tokenUrl, { ...options(), method: 'POST', body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
    }) });
    if (!response.ok) throw new Error('Google Chat authentication failed');
    const data = await response.json() as { access_token: string; expires_in: number };
    if (!data.access_token) throw new Error('Google Chat authentication failed');
    access = data.access_token;
    expires = Date.now() + (data.expires_in - 60) * 1000;
    return access;
  }

  return {
    async authenticate(token: string) {
      if (Date.now() >= refreshAt) {
        refresh ??= loadKeys().finally(() => { refresh = undefined; });
        await refresh;
      }
      return validToken(token, keys, audience, sender);
    },
    async post(space: string, message: object) {
      if (!/^spaces\/[\w-]+$/.test(space)) return false;
      const authorization = 'Bearer ' + await bearer();
      const response = await fetch('https://chat.googleapis.com/v1/' + space + '/messages', {
        ...options(), method: 'POST', headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
      if (response.status === 401) expires = 0;
      return response.ok;
    },
  };
}
