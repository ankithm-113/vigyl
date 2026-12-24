/**
 * Base URLs for self-hosted services (part 2 feature 116: Proxmox, TrueNAS,
 * Home Assistant, Pi-hole, game servers and WordPress sites).
 *
 * These live at an address the operator chooses, often on a home network
 * with no certificate. The rule:
 *
 * - https always;
 * - plain http only when the operator sets <PREFIX>_ALLOW_PRIVATE_HTTP=true
 *   AND the host is a private-network IP literal (10/8, 172.16/12,
 *   192.168/16, 100.64/10, 169.254/16, 127/8, ::1, fc00::/7, fe80::/10).
 *   A host name is refused over http even with the opt-in: a name can
 *   resolve anywhere, and the token would then cross the internet in clear;
 * - no user name, password, query or fragment in the URL (keys in URLs end
 *   up in logs and shell history).
 *
 * The URL comes only from the operator's configuration, never from a tool
 * argument, so the model cannot move a request (and its token) elsewhere.
 * Every error names the variable, never its value.
 */
import { BlockList, isIP } from 'node:net';

import { createJsonApi, VendorError } from './cloud-http';
import type { JsonApi, JsonApiConfig } from './cloud-http';

const PRIVATE = new BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');

/** True for an IP literal (no name) in a private, loopback or link-local range. */
export function isPrivateAddress(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const family = isIP(host);
  if (family === 4) return PRIVATE.check(host, 'ipv4');
  if (family === 6) return PRIVATE.check(host, 'ipv6');
  return false;
}

/** The opt-in is the exact word true (any case); anything else is off. */
export function privateHttpAllowed(env: Record<string, string | undefined>, variable: string): boolean {
  return (env[variable] ?? '').trim().toLowerCase() === 'true';
}

export interface SelfHostedUrl {
  /** origin + path, no trailing slash, or '' when there is an error. */
  base: string;
  /** '' when the URL is usable; otherwise a message naming the variable. */
  error: string;
}

/** Check an operator-configured base URL against the rule above. */
export function selfHostedUrl(variable: string, raw: string | undefined, allowPrivateHttp: boolean, optInVariable: string): SelfHostedUrl {
  const text = (raw ?? '').trim();
  if (!text) return { base: '', error: variable + ' is not set.' };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { base: '', error: variable + ' is not a valid URL.' };
  }
  if (url.username || url.password) return { base: '', error: variable + ' must not contain a user name or password.' };
  if (url.search || url.hash) return { base: '', error: variable + ' must not contain a query or fragment.' };
  if (url.protocol === 'http:') {
    if (!allowPrivateHttp) {
      return { base: '', error: variable + ' must use https. Plain http needs ' + optInVariable + '=true and a private IP address.' };
    }
    if (!isPrivateAddress(url.hostname)) {
      return { base: '', error: variable + ' uses plain http to a host that is not a private IP address. Use https, or the private IP (a name can resolve anywhere).' };
    }
  } else if (url.protocol !== 'https:') {
    return { base: '', error: variable + ' must use https.' };
  }
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return { base: url.origin + path, error: '' };
}

export interface SelfHostedApiConfig extends Omit<JsonApiConfig, 'base'> {
  /** The checked URL; when it carries an error every call fails with it and nothing is sent. */
  url: SelfHostedUrl;
  /** Appended to the configured URL, for example /api2/json. */
  apiPath?: string;
}

/** createJsonApi on an operator-chosen base; a bad URL is reported by every tool before anything is sent. */
export function createSelfHostedApi(config: SelfHostedApiConfig): JsonApi {
  const { url, apiPath, ...rest } = config;
  if (url.error) {
    const fail = (async () => {
      throw new VendorError(url.error);
    }) as unknown as JsonApi;
    return Object.assign(fail, { redact: (value: string) => value, vendor: config.vendor });
  }
  return createJsonApi({ ...rest, base: url.base + (apiPath ?? '') });
}
