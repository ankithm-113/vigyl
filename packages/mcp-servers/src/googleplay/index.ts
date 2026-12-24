#!/usr/bin/env node
/**
 * Google Play MCP server: release tracks and rollout percent, a reviews
 * summary and the crash rate (Play Developer Reporting API), plus an approved
 * rollout change or halt.
 *
 * Signs in as a service account: an RS256 JWT made with node:crypto is
 * exchanged at Google's fixed token endpoint (shared/oauth-token.ts). Every
 * change goes through an edit that is committed only when it applied; a failed
 * change deletes its edit.
 */
import { SERVER_VERSION } from '../shared/version';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { runMain } from '../shared/cloud-http';
import { ServiceError, parseServiceUrl, printable, str } from '../shared/http-json';
import { TokenCache, createBearerApi, requestToken, type HostApi } from '../shared/oauth-token';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-googleplay';
const VERSION = SERVER_VERSION;

/**
 * A rollout change reaches more (or fewer) real users: a write. Halting a
 * staged rollout stops the update for everyone who has not got it yet and
 * cannot simply be undone: destructive, as the brief asks.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  play_tracks: 'read',
  play_reviews_summary: 'read',
  play_crash_rate: 'read',
  play_update_rollout: 'write',
  play_halt_rollout: 'destructive',
});

export const SCOPES = 'https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/playdeveloperreporting';
export const TOKEN_AUDIENCE = 'https://oauth2.googleapis.com/token';
export const MAX_KEY_FILE_BYTES = 64 * 1024;
export const MAX_CRASH_DAYS = 30;

export type PlayHost = 'token' | 'publisher' | 'reporting';

const DEFAULT_ENDPOINTS: Readonly<Record<PlayHost, string>> = Object.freeze({
  token: TOKEN_AUDIENCE,
  publisher: 'https://androidpublisher.googleapis.com/androidpublisher/v3',
  reporting: 'https://playdeveloperreporting.googleapis.com/v1beta1',
});

export interface ServiceAccount {
  clientEmail: string;
  keyId?: string;
  key: KeyObject;
}

export interface PlayApi {
  packageName: string;
  call: HostApi<Exclude<PlayHost, 'token'>>;
}

export interface PlayOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Test only: point the fixed Google hosts at fakes. Never read from the environment. */
  endpoints?: Partial<Record<PlayHost, string>>;
}

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

/** An RS256 JWT asserting the service account for the jwt-bearer grant, valid for an hour. */
export function signPlayJwt(account: ServiceAccount, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(account.keyId ? { kid: account.keyId } : {}) }));
  const claims = b64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPES, aud: TOKEN_AUDIENCE, iat, exp: iat + 3600 }));
  const input = header + '.' + claims;
  return input + '.' + b64url(sign('RSA-SHA256', Buffer.from(input, 'utf8'), account.key));
}

function plainId(value: string): boolean {
  return /^[A-Za-z0-9]{1,100}$/.test(value);
}

/** Read the service-account key; errors name the variable, never the value. Inline wins over the file. */
export function loadPlayAccount(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => {
    if (statSync(path).size > MAX_KEY_FILE_BYTES) throw new Error('too large');
    return readFileSync(path, 'utf8');
  },
): { account?: ServiceAccount; error: string } {
  const inline = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim() ?? '';
  const file = env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE?.trim() ?? '';
  let variable = 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON';
  let text = inline;
  if (!inline) {
    if (!file) return { error: 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_FILE is not set.' };
    variable = 'GOOGLE_PLAY_SERVICE_ACCOUNT_FILE';
    try {
      text = readFile(file);
    } catch {
      return { error: 'GOOGLE_PLAY_SERVICE_ACCOUNT_FILE could not be read (a key file of at most 64 KB is expected).' };
    }
  }
  const shape = variable + ' is not a service-account key (JSON with type service_account, client_email and an RSA private_key).';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: shape };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.type !== 'service_account') return { error: shape };
  const email = parsed.client_email;
  if (typeof email !== 'string' || email.length > 320 || !email.includes('@') || !printable(email)) return { error: shape };
  if (typeof parsed.private_key !== 'string') return { error: shape };
  let key: KeyObject;
  try {
    key = createPrivateKey(parsed.private_key);
  } catch {
    return { error: shape };
  }
  if (key.asymmetricKeyType !== 'rsa') return { error: shape };
  const kid = parsed.private_key_id;
  return { account: { clientEmail: email, keyId: typeof kid === 'string' && plainId(kid) ? kid : undefined, key }, error: '' };
}

/** com.example.app: two or more segments, each a letter then letters, digits or _. */
export function isPackageName(value: string): boolean {
  if (value.length > 150) return false;
  const parts = value.split('.');
  return parts.length >= 2 && parts.every((part) => /^[A-Za-z][A-Za-z0-9_]*$/.test(part));
}

/** production, beta, alpha, internal, a closed-testing track, or a form factor track such as wear:production. */
export function isTrackName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_:-]{0,99}$/.test(value);
}

export function createPlayApi(env: Record<string, string | undefined> = process.env, options: PlayOptions = {}): PlayApi {
  const endpoints: Record<PlayHost, string> = { ...DEFAULT_ENDPOINTS };
  for (const [host, url] of Object.entries(options.endpoints ?? {}) as Array<[PlayHost, string]>) {
    endpoints[host] = parseServiceUrl('endpoint ' + host, url);
  }
  const now = options.now ?? Date.now;
  const packageName = env.PLAY_PACKAGE_NAME?.trim() ?? '';
  const loaded = loadPlayAccount(env);
  let configError = loaded.error;
  if (!configError && !packageName) configError = 'PLAY_PACKAGE_NAME is not set.';
  if (!configError && !isPackageName(packageName)) configError = 'PLAY_PACKAGE_NAME is not an Android package name (com.example.app).';

  const cache = new TokenCache(async () => requestToken({
    service: 'Google',
    url: endpoints.token,
    form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signPlayJwt(loaded.account!, now()) },
    authHint: 'that the service account and its key exist and are enabled',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    now,
  }), now);

  const call = createBearerApi<Exclude<PlayHost, 'token'>>({
    service: 'Google Play',
    bases: { publisher: endpoints.publisher, reporting: endpoints.reporting },
    configError,
    cache,
    secrets: [],
    authHint: 'the service account key',
    forbiddenHint: 'The service account lacks Play Console permission for this app (see docs/integrations/GOOGLE-PLAY.md), or the API is not enabled.',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
  });
  return { packageName, call };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function releaseView(value: unknown): Obj {
  const r = obj(value);
  const fraction = typeof r.userFraction === 'number' && Number.isFinite(r.userFraction) ? r.userFraction : undefined;
  return {
    name: str(r.name, 100),
    status: str(r.status, 20),
    version_codes: list(r.versionCodes).filter((v) => typeof v === 'string' || typeof v === 'number').slice(0, 20).map(String),
    rollout_percent: fraction !== undefined ? Math.round(fraction * 10000) / 100 : str(r.status, 20) === 'completed' ? 100 : undefined,
  };
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const trackSchema = z.object({ track: z.string().refine(isTrackName).default('production') });
const reviewsSchema = z.object({ max: z.number().int().min(1).max(100).default(100) });
const crashSchema = z.object({ days: z.number().int().min(1).max(MAX_CRASH_DAYS).default(7) });
const rolloutSchema = z.object({
  track: z.string().refine(isTrackName).default('production'),
  percent: z.number().min(1).max(100),
});

function ymd(ms: number): { year: number; month: number; day: number } {
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function registerPlayTools(server: McpServer, api: PlayApi, now: () => number = Date.now): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const app = () => '/applications/' + api.packageName;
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
        return errorResult(error instanceof ServiceError ? error.message : 'The Google Play request failed.');
      }
    });
  };

  /** Run inside an edit; commit only when asked and the work succeeded, delete it otherwise. */
  const withEdit = async <T>(work: (editPath: string) => Promise<T>, commit: boolean): Promise<T> => {
    const edit = await api.call<{ id?: unknown }>('publisher', 'POST', app() + '/edits', undefined, {});
    const id = typeof edit.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(edit.id) ? edit.id : '';
    if (!id) throw new ServiceError('Google Play returned no usable edit id.');
    const editPath = app() + '/edits/' + id;
    let committed = false;
    try {
      const result = await work(editPath);
      if (commit) {
        await api.call('publisher', 'POST', editPath + ':commit', undefined, {});
        committed = true;
      }
      return result;
    } finally {
      if (!committed) await api.call('publisher', 'DELETE', editPath).catch(() => undefined);
    }
  };

  /** Find the staged (inProgress or halted) release of a track, change it, and commit. */
  const changeStaged = async (track: string, change: (release: Obj) => Obj) => withEdit(async (editPath) => {
    const current = await api.call<{ releases?: unknown }>('publisher', 'GET', editPath + '/tracks/' + track);
    const releases = list(current.releases).map(obj);
    const index = releases.findIndex((r) => r.status === 'inProgress' || r.status === 'halted');
    if (index < 0) throw new ServiceError('The ' + track + ' track has no staged rollout (a release in progress or halted) to change.');
    const before = releaseView(releases[index]);
    releases[index] = change({ ...releases[index] });
    const updated = await api.call<{ releases?: unknown }>('publisher', 'PUT', editPath + '/tracks/' + track, undefined, { track, releases });
    const after = list(updated.releases).map(obj).find((r) => r.name === releases[index]!.name) ?? releases[index];
    return { track, before, after: releaseView(after) };
  }, true);

  tool('play_tracks', {
    title: 'Google Play tracks',
    description: 'Every release track (production, beta, internal...) with each release' + "'" + 's status and rollout percent.',
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const tracks = await withEdit(async (editPath) => {
      const res = await api.call<{ tracks?: unknown }>('publisher', 'GET', editPath + '/tracks');
      return list(res.tracks).slice(0, 50).map((value) => {
        const t = obj(value);
        return { track: str(t.track, 100), releases: list(t.releases).slice(0, 10).map(releaseView) };
      });
    }, false);
    return dataResult('google play tracks', { package: api.packageName, tracks });
  });

  tool('play_reviews_summary', {
    title: 'Google Play reviews summary',
    description: 'Count, average stars and star spread of the most recent reviews (the last week, up to 100). No reviewer names or texts.',
    schema: reviewsSchema,
    invalid: 'max is 1-100.',
  }, async ({ max }) => {
    const res = await api.call<{ reviews?: unknown }>('publisher', 'GET', app() + '/reviews', { maxResults: max });
    const stars: number[] = [];
    for (const review of list(res.reviews).slice(0, max)) {
      for (const comment of list(obj(review).comments)) {
        const rating = obj(obj(comment).userComment).starRating;
        if (typeof rating === 'number' && Number.isInteger(rating) && rating >= 1 && rating <= 5) {
          stars.push(rating);
          break;
        }
      }
    }
    const spread: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    for (const s of stars) spread[String(s)] = (spread[String(s)] ?? 0) + 1;
    const average = stars.length ? Math.round((stars.reduce((a, b) => a + b, 0) / stars.length) * 100) / 100 : undefined;
    return dataResult('google play reviews summary', { package: api.packageName, reviews: stars.length, average_stars: average, stars: spread });
  });

  tool('play_crash_rate', {
    title: 'Google Play crash rate',
    description: 'Daily crash rate and user-perceived crash rate from Play Vitals (Play Developer Reporting API) for the last N days ' +
      '(default 7, max 30). Vitals lag about two days.',
    schema: crashSchema,
    invalid: 'days is 1-' + MAX_CRASH_DAYS + '.',
  }, async ({ days }) => {
    // Daily vitals are only complete up to about two days ago, and Google wants America/Los_Angeles for DAILY.
    const end = now() - 2 * 86_400_000;
    const tz = { id: 'America/Los_Angeles' };
    let res: { rows?: unknown };
    try {
      res = await api.call<{ rows?: unknown }>('reporting', 'POST', '/apps/' + api.packageName + '/crashRateMetricSet:query', undefined, {
        timelineSpec: {
          aggregationPeriod: 'DAILY',
          startTime: { ...ymd(end - (days - 1) * 86_400_000), timeZone: tz },
          endTime: { ...ymd(end + 86_400_000), timeZone: tz },
        },
        metrics: ['crashRate', 'userPerceivedCrashRate', 'distinctUsers'],
      });
    } catch (error) {
      if (error instanceof ServiceError && (error.message.includes('(HTTP 403)') || error.message.includes('(HTTP 404)'))) {
        return dataResult('google play crash rate', {
          package: api.packageName,
          available: false,
          reason: 'Crash rate is not available with this key: enable the Play Developer Reporting API and give the service account "View app information" in Play Console.',
        });
      }
      throw error;
    }
    const rows = list(res.rows).slice(0, MAX_CRASH_DAYS).map((value) => {
      const row = obj(value);
      const t = obj(row.startTime);
      const metric = (name: string): number | undefined => {
        const found = list(row.metrics).map(obj).find((m) => m.metric === name);
        const raw = obj(found?.decimalValue).value;
        const n = typeof raw === 'string' ? Number(raw) : NaN;
        return Number.isFinite(n) ? n : undefined;
      };
      const date = [t.year, t.month, t.day].every((v) => typeof v === 'number')
        ? String(t.year) + '-' + String(t.month).padStart(2, '0') + '-' + String(t.day).padStart(2, '0')
        : undefined;
      return { date, crash_rate: metric('crashRate'), user_perceived_crash_rate: metric('userPerceivedCrashRate'), users: metric('distinctUsers') };
    });
    return dataResult('google play crash rate', { package: api.packageName, available: true, days: rows });
  });

  tool('play_update_rollout', {
    title: 'Change a Google Play rollout',
    description: 'Set the rollout percent (1-100) of the staged release on a track (default production). 100 completes the rollout ' +
      'to everyone; a halted rollout is resumed. Real users get the update. Requires approval.',
    schema: rolloutSchema,
    invalid: 'Invalid rollout: percent is 1-100, track a track name such as production or beta.',
  }, async ({ track, percent }) => {
    const fraction = Math.round(percent * 100) / 10000;
    const result = await changeStaged(track, (release) => {
      if (fraction >= 1) {
        const { userFraction: _dropped, ...rest } = release;
        void _dropped;
        return { ...rest, status: 'completed' };
      }
      return { ...release, status: 'inProgress', userFraction: fraction };
    });
    return dataResult('google play rollout changed', result);
  });

  tool('play_halt_rollout', {
    title: 'Halt a Google Play rollout',
    description: 'Halt the staged rollout on a track (default production): users who have not got the update stop getting it. ' +
      'Users who already have it keep it. Resume with play_update_rollout. Requires approval.',
    schema: trackSchema,
    invalid: 'track is a track name such as production or beta.',
  }, async ({ track }) => {
    const result = await changeStaged(track, (release) => ({ ...release, status: 'halted' }));
    return dataResult('google play rollout halted', result);
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerPlayTools(server, createPlayApi()));
}
