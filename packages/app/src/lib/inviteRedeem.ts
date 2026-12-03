import { isValidDeviceId } from './auth';
import { isLoopbackHost } from './lanAccess';
import { validateEndpoint } from './storage';
import { isInviteToken } from './teamProtocol';

/**
 * Trading a teammate invite for device credentials (Month 4 Days 17-18).
 *
 * The daemon serves POST /invite/redeem on its WebSocket port, before any
 * authentication, over plain HTTP. To a host other than this phone that sends
 * the one-time token (and brings back the device secret) across the network
 * in the clear, so the same per-host consent the app asks before plain ws://
 * (board task 12) is required here first: without it nothing is sent.
 *
 * The credentials returned here go straight into WorkspaceStorage, which
 * keeps the secret in SecureStore (WHEN_UNLOCKED_THIS_DEVICE_ONLY); this
 * module never stores, logs or caches them.
 */

export const REDEEM_PATH = '/invite/redeem';
const TIMEOUT_MS = 10_000;
const MAX_REASON = 200;

export interface RedeemRequest {
  host: string;
  port: number;
  token: string;
  /** How this phone appears on the team (1-64 characters). */
  name: string;
  /** The user agreed to plain HTTP to this host. Not needed for loopback. */
  plaintextConfirmed: boolean;
}

export type RedeemOutcome =
  | { ok: true; deviceId: string; secret: string }
  | { ok: false; reason: string; needsConsent?: true };

export type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Whether redeeming against this host needs the user's plain-HTTP go-ahead. */
export function redeemNeedsConsent(host: string): boolean {
  return !isLoopbackHost(host);
}

function isSecret(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 64) return false;
  for (const c of value) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  return true;
}

function printable(text: string): boolean {
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export async function redeemInvite(request: RedeemRequest, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<RedeemOutcome> {
  const host = request.host.trim();
  try {
    validateEndpoint(host, request.port);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'Invalid server address.' };
  }
  const token = request.token.trim();
  if (!isInviteToken(token)) return { ok: false, reason: 'That is not an invite token. It starts with vgi_.' };
  const name = request.name.trim();
  if (!name || name.length > 64 || !printable(name)) return { ok: false, reason: 'Name this device in 1-64 characters.' };
  if (redeemNeedsConsent(host) && !request.plaintextConfirmed) {
    return { ok: false, needsConsent: true, reason: 'Confirm plain HTTP to ' + host + ' before sending the invite.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl('http://' + host + ':' + request.port + REDEEM_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, name }),
      signal: controller.signal,
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
    if (!response.ok) {
      if (response.status === 429) return { ok: false, reason: 'Too many attempts. Wait a few minutes and try again.' };
      const said = record['error'];
      // The daemon's reason is shown as plain text, bounded; never trusted further.
      if (typeof said === 'string' && said.length > 0 && said.length <= MAX_REASON && printable(said)) return { ok: false, reason: said };
      return { ok: false, reason: 'The server refused the invite (' + response.status + ').' };
    }
    const deviceId = record['deviceId'];
    const secret = record['secret'];
    if (typeof deviceId !== 'string' || !isValidDeviceId(deviceId) || !isSecret(secret)) {
      return { ok: false, reason: 'The server sent an unexpected reply. Is this a Vigyl server?' };
    }
    return { ok: true, deviceId, secret };
  } catch {
    return {
      ok: false,
      reason: controller.signal.aborted
        ? 'The server did not answer in time.'
        : 'Could not reach ' + host + ':' + request.port + '. Is the daemon running and the port open?',
    };
  } finally {
    clearTimeout(timer);
  }
}
