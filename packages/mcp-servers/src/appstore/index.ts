#!/usr/bin/env node
/**
 * App Store Connect MCP server: builds, App Store review state and phased
 * release, plus an approved pause of a phased release.
 *
 * Requests carry a short-lived ES256 JWT made with node:crypto from an App
 * Store Connect API key (no dependency). The key never leaves this process;
 * a fresh token is made per request and lives 20 minutes at most, Apple's
 * limit. Crash rates are not in this API (they are in Xcode Organizer), so
 * no tool claims them.
 */
import { SERVER_VERSION } from '../shared/version';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, createJsonApi, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, Method, RequestOptions, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-appstore';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

export const ASC_API = 'https://api.appstoreconnect.apple.com/v1';
export const ASC_AUDIENCE = 'appstoreconnect-v1';
/** Apple refuses tokens that live longer than 20 minutes. */
export const TOKEN_LIFETIME_SECONDS = 20 * 60;
export const MAX_KEY_FILE_BYTES = 16 * 1024;

/** Pausing a phased release stops new users getting the update: it changes what users get, so it waits for a person. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  asc_builds: 'read',
  asc_review_state: 'read',
  asc_phased_release: 'read',
  asc_pause_phased_release: 'write',
});

/** App Store states that mean a person has to act: a rejection or a removed version. */
export const NEEDS_ATTENTION = new Set([
  'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY', 'DEVELOPER_REJECTED', 'REMOVED_FROM_SALE', 'DEVELOPER_REMOVED_FROM_SALE',
]);

export interface AscKey {
  keyId: string;
  issuerId: string;
  key: KeyObject;
}

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

/** An ES256 JWT for App Store Connect; the signature is raw r||s (IEEE P1363), as JWS requires. */
export function signAscJwt(key: AscKey, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: key.keyId, typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: key.issuerId, iat, exp: iat + TOKEN_LIFETIME_SECONDS, aud: ASC_AUDIENCE }));
  const input = header + '.' + claims;
  const signature = sign('sha256', Buffer.from(input, 'utf8'), { key: key.key, dsaEncoding: 'ieee-p1363' });
  return input + '.' + b64url(signature);
}

const KEY_ID = /^[A-Z0-9]{10}$/;
const ISSUER_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** Read the API key. Errors name variables, never values. The inline key wins over the file. */
export function loadAscKey(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => {
    if (statSync(path).size > MAX_KEY_FILE_BYTES) throw new Error('too large');
    return readFileSync(path, 'utf8');
  },
): { key?: AscKey; error: string } {
  const keyId = env.ASC_KEY_ID?.trim() ?? '';
  const issuerId = env.ASC_ISSUER_ID?.trim().toLowerCase() ?? '';
  if (!keyId) return { error: 'ASC_KEY_ID is not set.' };
  if (!KEY_ID.test(keyId)) return { error: 'ASC_KEY_ID is not an App Store Connect key id (10 capital letters and digits).' };
  if (!issuerId) return { error: 'ASC_ISSUER_ID is not set.' };
  if (!ISSUER_ID.test(issuerId)) return { error: 'ASC_ISSUER_ID is not an issuer id (a UUID).' };
  let pem = env.ASC_PRIVATE_KEY?.trim() ?? '';
  let variable = 'ASC_PRIVATE_KEY';
  if (!pem) {
    const path = env.ASC_PRIVATE_KEY_FILE?.trim() ?? '';
    if (!path) return { error: 'ASC_PRIVATE_KEY or ASC_PRIVATE_KEY_FILE is not set.' };
    variable = 'ASC_PRIVATE_KEY_FILE';
    try {
      pem = readFile(path);
    } catch {
      return { error: 'ASC_PRIVATE_KEY_FILE could not be read (the .p8 file, at most 16 KB).' };
    }
  }
  // A key pasted into .env on one line often carries literal backslash-n pairs instead of line breaks.
  if (!pem.includes(NL)) pem = pem.split(BACKSLASH + 'n').join(NL);
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    return { error: variable + ' is not a PEM private key (the .p8 file from App Store Connect).' };
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    return { error: variable + ' is not an App Store Connect key (an EC P-256 key is expected).' };
  }
  return { key: { keyId, issuerId, key }, error: '' };
}

export interface AscApi {
  appId: string;
  call: JsonApi;
}

export interface AscOptions extends TestHooks {
  now?: () => number;
}

export function createAppStoreApi(env: Record<string, string | undefined> = process.env, options: AscOptions = {}): AscApi {
  const { now = Date.now, ...hooks } = options;
  const loaded = loadAscKey(env);
  const appId = env.ASC_APP_ID?.trim() ?? '';
  let configError = loaded.error;
  if (!configError && !appId) configError = 'ASC_APP_ID is not set.';
  if (!configError && !/^[0-9]{1,20}$/.test(appId)) configError = 'ASC_APP_ID is the numeric Apple ID of the app.';
  const issued: string[] = [];
  const redact = (text: string): string => {
    let out = text;
    for (const token of issued) out = out.split(token).join('[redacted]');
    return out;
  };
  const request = async <T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> => {
    if (configError) throw new VendorError(configError);
    const token = signAscJwt(loaded.key!, now());
    issued.splice(0, issued.length, token);
    const api = createJsonApi({
      vendor: 'App Store Connect',
      base: ASC_API,
      credentials: [{ name: 'ASC_PRIVATE_KEY', value: token }],
      headers: { Authorization: 'Bearer ' + token },
      authHint: 'Check ASC_KEY_ID, ASC_ISSUER_ID and the private key, and that this machine' + "'" + 's clock is right.',
      hooks,
    });
    return api<T>(method, path, opts);
  };
  return { appId, call: Object.assign(request, { redact, vendor: 'App Store Connect' }) as JsonApi };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const data = (value: unknown): unknown[] => (Array.isArray(obj(value).data) ? (obj(value).data as unknown[]) : []);

const resourceId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const limitSchema = z.object({ limit: z.number().int().min(1).max(50).default(10) });
const versionSchema = z.object({ version_id: resourceId });
const pauseSchema = z.object({ phased_release_id: resourceId });

function phasedView(value: unknown): Obj {
  const p = obj(value);
  const a = obj(p.attributes);
  return {
    id: str(p.id, 64),
    state: str(a.phasedReleaseState, 30),
    current_day: num(a.currentDayNumber),
    start_date: str(a.startDate, 40),
    total_pause_days: num(a.totalPauseDuration),
  };
}

export function registerAppStoreTools(server: McpServer, api: AscApi): void {
  const tool = toolRegistrar(server, 'App Store Connect', TOOL_RISKS);
  const appPath = () => '/apps/' + api.appId;

  tool('asc_builds', {
    title: 'App Store Connect builds',
    description: 'The latest uploaded builds of the app: version, upload date, processing state and whether they expired (default 10, max 50).',
    schema: limitSchema,
    invalid: 'limit is 1-50.',
  }, async ({ limit }) => {
    const res = await api.call<unknown>('GET', '/builds', {
      query: { 'filter[app]': api.appId, sort: '-uploadedDate', limit, 'fields[builds]': 'version,uploadedDate,processingState,expired,minOsVersion' },
    });
    return dataResult('app store builds', data(res).slice(0, limit).map((value) => {
      const b = obj(value);
      const a = obj(b.attributes);
      return {
        id: str(b.id, 64), build: str(a.version, 40), uploaded: str(a.uploadedDate, 40),
        processing_state: str(a.processingState, 30), expired: bool(a.expired), min_os: str(a.minOsVersion, 20),
      };
    }));
  });

  tool('asc_review_state', {
    title: 'App Store review state',
    description: 'The latest App Store versions with their review state (WAITING_FOR_REVIEW, IN_REVIEW, REJECTED, READY_FOR_SALE...). ' +
      'needs_attention is true for a rejection. Crash rates are not available through this API.',
    schema: limitSchema,
    invalid: 'limit is 1-50.',
  }, async ({ limit }) => {
    const res = await api.call<unknown>('GET', appPath() + '/appStoreVersions', {
      query: { limit, 'fields[appStoreVersions]': 'versionString,appStoreState,platform,createdDate,releaseType' },
    });
    const versions = data(res).slice(0, limit).map((value) => {
      const v = obj(value);
      const a = obj(v.attributes);
      const state = str(a.appStoreState, 40);
      return {
        id: str(v.id, 64), version: str(a.versionString, 40), platform: str(a.platform, 20), state,
        release_type: str(a.releaseType, 30), created: str(a.createdDate, 40), needs_attention: state !== undefined && NEEDS_ATTENTION.has(state),
      };
    });
    return dataResult('app store review state', { versions, crash_rate: 'not available through the App Store Connect API' });
  });

  tool('asc_phased_release', {
    title: 'App Store phased release',
    description: 'The phased (7-day) release of one App Store version: state, current day and pause time. Use the version id from asc_review_state.',
    schema: versionSchema,
    invalid: 'version_id is an App Store version id (letters, digits and -).',
  }, async ({ version_id }) => {
    const res = await api.call<{ data?: unknown }>('GET', '/appStoreVersions/' + version_id + '/appStoreVersionPhasedRelease');
    if (!res.data) return dataResult('app store phased release', { version_id, phased_release: null });
    return dataResult('app store phased release', { version_id, phased_release: phasedView(res.data) });
  });

  tool('asc_pause_phased_release', {
    title: 'Pause an App Store phased release',
    description: 'Pause a phased release: users who have not got the update yet stop getting it automatically (anyone can still ' +
      'download it from the App Store). Apple allows 30 days of pauses in total. Requires approval.',
    schema: pauseSchema,
    invalid: 'phased_release_id is the id from asc_phased_release.',
  }, async ({ phased_release_id }) => {
    const res = await api.call<{ data?: unknown }>('PATCH', '/appStoreVersionPhasedReleases/' + phased_release_id, {
      body: { data: { type: 'appStoreVersionPhasedReleases', id: phased_release_id, attributes: { phasedReleaseState: 'PAUSED' } } },
    });
    return dataResult('app store phased release paused', phasedView(res.data));
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerAppStoreTools(server, createAppStoreApi()));
}
