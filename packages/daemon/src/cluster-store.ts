/**
 * Clusters (Month 10): named groups of Vigyl servers that `vigyl cluster run`
 * sends one request to, each through that server's own REST API.
 *
 * Kept in <config dir>/.vigyl/clusters.json (owner-only 0600, replaced
 * atomically, every entry validated). A member is a name, the base URL of its
 * API and the NAME of an environment variable that holds the API key made on
 * that server. The key itself is never in the file: a value that looks like a
 * key anywhere in it is refused, on write and on read.
 *
 * What the Month 10 guide did and this does not: it signed one shared client
 * token with the relay's secret (so every operator machine held a signing
 * secret), sent that one token to every member in the URL query string, and
 * kept clusters in ~/.vigyl.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { resolveConfigPath } from './config';

export const CLUSTERS_FILENAME = 'clusters.json';
export const MAX_CLUSTERS = 64;
export const MAX_CLUSTER_MEMBERS = 64;
export const MAX_MEMBER_URL_CHARS = 2048;

/** Cluster and member names: a letter or digit, then letters, digits, dot, dash or underscore. */
const NAME_PATTERN = new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
/** POSIX-style environment variable names. */
const ENV_NAME_PATTERN = new RegExp('^[A-Za-z_][A-Za-z0-9_]{0,127}$');
/** Anything shaped like a Vigyl API key, anywhere in a string. */
const KEY_LIKE = new RegExp('vgk_[A-Za-z0-9_-]{16,}', 'i');
/** A key_env that starts like a key is a key pasted into the wrong place. */
const KEY_PREFIX = new RegExp('^vgk_', 'i');

export class ClusterStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterStoreError';
  }
}

export interface ClusterMember {
  name: string;
  /** Base URL of the member's API, normalised: no trailing slash, no /v1. */
  url: string;
  /** The name of the environment variable holding this member's API key. */
  key_env: string;
}

export interface Cluster {
  name: string;
  members: ClusterMember[];
}

export function isClusterName(value: unknown): value is string {
  return typeof value === 'string' && NAME_PATTERN.test(value);
}

/** True for a usable variable name that is not itself an API key. */
export function isKeyEnvName(value: unknown): value is string {
  return typeof value === 'string' && ENV_NAME_PATTERN.test(value) && !KEY_PREFIX.test(value);
}

/** True when the text holds something shaped like a Vigyl API key. */
export function containsApiKeyLike(text: string): boolean {
  return KEY_LIKE.test(text);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Check and normalise a member's API URL. https is required; plain http only
 * for 127.0.0.1 or [::1] (a key and every command's output would otherwise
 * cross the network unencrypted). No credentials, query or fragment: a key in
 * a URL ends up in logs and shell history.
 */
export function normalizeMemberUrl(raw: string): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '' || text.length > MAX_MEMBER_URL_CHARS) {
    throw new ClusterStoreError('The URL must be 1 to ' + MAX_MEMBER_URL_CHARS + ' characters.');
  }
  if (containsApiKeyLike(text)) {
    throw new ClusterStoreError('The URL holds something that looks like an API key. Keys go in an environment variable, never in a URL.');
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ClusterStoreError('Not a valid URL: give the full address, e.g. https://server.example.com');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ClusterStoreError('The URL must start with https:// (http:// only for 127.0.0.1).');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new ClusterStoreError(
      "Plain http is allowed only for 127.0.0.1. Put a TLS reverse proxy in front of the member's API and use https:// (see docs/API.md, Exposure).",
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new ClusterStoreError('The URL must not hold a user name or password.');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new ClusterStoreError('The URL must not have a query string or fragment.');
  }
  let pathname = url.pathname;
  while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  if (pathname.endsWith('/v1')) pathname = pathname.slice(0, -3);
  while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  return url.origin + pathname;
}

const MemberSchema = z
  .object({
    name: z.string().regex(NAME_PATTERN),
    url: z.string().max(MAX_MEMBER_URL_CHARS).refine((value) => {
      try {
        return normalizeMemberUrl(value) === value;
      } catch {
        return false;
      }
    }, 'must be https (http only for 127.0.0.1), with no query, credentials or trailing slash'),
    key_env: z.string().refine(isKeyEnvName, 'must be the name of an environment variable, not a key'),
  })
  .strict();

const ClusterSchema = z
  .object({
    name: z.string().regex(NAME_PATTERN),
    members: z.array(MemberSchema).max(MAX_CLUSTER_MEMBERS),
  })
  .strict()
  .superRefine((cluster, ctx) => {
    const names = new Set<string>();
    const envs = new Set<string>();
    for (const member of cluster.members) {
      const lower = member.name.toLowerCase();
      if (names.has(lower)) ctx.addIssue({ code: 'custom', message: 'duplicate member ' + member.name });
      names.add(lower);
      // One key per server: two members reading the same variable would send one server's key to another.
      if (envs.has(member.key_env)) ctx.addIssue({ code: 'custom', message: 'two members share key_env ' + member.key_env });
      envs.add(member.key_env);
    }
  });

const FileSchema = z
  .object({
    clusters: z.array(ClusterSchema).max(MAX_CLUSTERS),
  })
  .strict()
  .superRefine((file, ctx) => {
    const names = new Set<string>();
    for (const cluster of file.clusters) {
      const lower = cluster.name.toLowerCase();
      if (names.has(lower)) ctx.addIssue({ code: 'custom', message: 'duplicate cluster ' + cluster.name });
      names.add(lower);
    }
  });

/** The directory that holds .vigyl/clusters.json: where vigyl.config.json is (VIGYL_CONFIG, else the cwd). */
export function defaultClusterDir(): string {
  return path.dirname(resolveConfigPath());
}

export function clustersPath(dir: string): string {
  return path.join(dir, '.vigyl', CLUSTERS_FILENAME);
}

function writeAtomic(file: string, data: unknown): void {
  const text = JSON.stringify(data, null, 2);
  if (containsApiKeyLike(text)) throw new ClusterStoreError('Refusing to write something that looks like an API key into ' + file + '.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    // The mode above is subject to the umask and ignored for an existing path.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export class ClusterStore {
  readonly file: string;

  constructor(dir: string = defaultClusterDir()) {
    this.file = clustersPath(dir);
  }

  /** Every cluster. A missing file is no clusters; a broken one is an error, never silently replaced. */
  list(): Cluster[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ClusterStoreError('Could not read ' + this.file + ': ' + (err as Error).message);
    }
    // Checked before parsing so the error can never quote the key back.
    if (containsApiKeyLike(raw)) {
      throw new ClusterStoreError(
        this.file + ' holds something that looks like an API key. Remove it, revoke that key on its server, ' +
          'and keep keys in environment variables (key_env names the variable).',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ClusterStoreError(this.file + ' is not valid JSON.');
    }
    const result = FileSchema.safeParse(parsed);
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue === undefined ? '' : issue.path.join('.') + ': ' + issue.message;
      throw new ClusterStoreError(this.file + ' is not a valid clusters file (' + where + ').');
    }
    return result.data.clusters;
  }

  get(name: string): Cluster | undefined {
    return this.list().find((cluster) => sameName(cluster.name, name));
  }

  private save(clusters: Cluster[]): void {
    const result = FileSchema.safeParse({ clusters });
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new ClusterStoreError(issue === undefined ? 'Invalid clusters.' : issue.path.join('.') + ': ' + issue.message);
    }
    writeAtomic(this.file, result.data);
  }

  create(name: string): Cluster {
    if (!isClusterName(name)) {
      throw new ClusterStoreError('A cluster name is 1-64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
    }
    const clusters = this.list();
    if (clusters.some((cluster) => sameName(cluster.name, name))) throw new ClusterStoreError('A cluster named ' + name + ' already exists.');
    if (clusters.length >= MAX_CLUSTERS) throw new ClusterStoreError('At most ' + MAX_CLUSTERS + ' clusters.');
    const cluster: Cluster = { name, members: [] };
    this.save([...clusters, cluster]);
    return cluster;
  }

  delete(name: string): boolean {
    const clusters = this.list();
    const kept = clusters.filter((cluster) => !sameName(cluster.name, name));
    if (kept.length === clusters.length) return false;
    this.save(kept);
    return true;
  }

  addMember(clusterName: string, member: { name: string; url: string; key_env: string }): ClusterMember {
    if (!isClusterName(member.name)) {
      throw new ClusterStoreError('A member name is 1-64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
    }
    if (typeof member.key_env === 'string' && KEY_PREFIX.test(member.key_env.trim())) {
      throw new ClusterStoreError(
        '--key-env takes the NAME of an environment variable (e.g. WEB1_VIGYL_KEY), not the key. Never paste a key into a command line; revoke it if it was shared.',
      );
    }
    if (!isKeyEnvName(member.key_env)) {
      throw new ClusterStoreError('--key-env must be an environment variable name: letters, digits and _, not starting with a digit (e.g. WEB1_VIGYL_KEY).');
    }
    const url = normalizeMemberUrl(member.url);
    const clusters = this.list();
    const cluster = clusters.find((candidate) => sameName(candidate.name, clusterName));
    if (cluster === undefined) throw new ClusterStoreError('No cluster named ' + clusterName + '.');
    if (cluster.members.some((existing) => sameName(existing.name, member.name))) {
      throw new ClusterStoreError(cluster.name + ' already has a member named ' + member.name + '.');
    }
    if (cluster.members.some((existing) => existing.key_env === member.key_env)) {
      throw new ClusterStoreError(
        'Another member of ' + cluster.name + ' already reads ' + member.key_env + '. Each server has its own key: give this one its own variable.',
      );
    }
    if (cluster.members.length >= MAX_CLUSTER_MEMBERS) throw new ClusterStoreError('At most ' + MAX_CLUSTER_MEMBERS + ' members in a cluster.');
    const added: ClusterMember = { name: member.name, url, key_env: member.key_env };
    cluster.members.push(added);
    this.save(clusters);
    return added;
  }

  removeMember(clusterName: string, memberName: string): boolean {
    const clusters = this.list();
    const cluster = clusters.find((candidate) => sameName(candidate.name, clusterName));
    if (cluster === undefined) throw new ClusterStoreError('No cluster named ' + clusterName + '.');
    const before = cluster.members.length;
    cluster.members = cluster.members.filter((member) => !sameName(member.name, memberName));
    if (cluster.members.length === before) return false;
    this.save(clusters);
    return true;
  }
}
