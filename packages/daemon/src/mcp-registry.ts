/**
 * The official MCP Registry (part 3, feature 127): search it, and turn an
 * entry into a disabled config entry through the plugin path.
 *
 * The registry is in preview (https://modelcontextprotocol.io/registry/about):
 * `GET /v0.1/servers?search=&limit=&version=latest` lists entries, and each
 * carries `_meta["io.modelcontextprotocol.registry/official"]` with a
 * `status` of active, deprecated or deleted. What the registry verifies is
 * the namespace: an `io.github.<user>/...` name was published by that GitHub
 * account, a reverse-DNS name by whoever proved the domain. It does no
 * security review of the code. So Vigyl shows that, and nothing stronger:
 *
 *   - "namespace verified" only for an active entry from the official
 *     registry; anything else (another registry, missing metadata,
 *     deprecated) is shown as unverified with a warning, and deleted entries
 *     are refused.
 *   - the permissions an entry asks for are its environment variables
 *     (secret or not) and, for a remote, its headers and URL.
 *
 * Installing an npm package goes through `installPlugin` (plugins.ts): the
 * exact version, `npm install --ignore-scripts`, and the sha512 that npm
 * publishes for that version checked after install. The entry is written
 * disabled, as a plugin, so every tool needs approval until trusted.
 * A remote entry becomes a disabled `url` entry with an empty oauth block.
 */
import type { PluginEntry } from './plugins';
import { PluginEntrySchema, isExactSemver, isNpmPackageName, isPluginName } from './plugins';
import { checkRemoteUrl } from './mcp-remote';

export const OFFICIAL_REGISTRY_URL = 'https://registry.modelcontextprotocol.io';
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const OFFICIAL_META_KEY = 'io.modelcontextprotocol.registry/official';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RegistryEnvVar {
  name: string;
  secret: boolean;
  description?: string;
}

export interface RegistryPackage {
  registryType: string;
  identifier: string;
  version?: string;
  transport?: string;
  env: RegistryEnvVar[];
}

export interface RegistryRemote {
  type: string;
  url: string;
  headers: string[];
}

export interface RegistryServer {
  name: string;
  title?: string;
  description: string;
  version: string;
  repository?: string;
  website?: string;
  packages: RegistryPackage[];
  remotes: RegistryRemote[];
  status?: 'active' | 'deprecated' | 'deleted';
  publishedAt?: string;
  isLatest?: boolean;
  /** Came from the official registry with its metadata. */
  official: boolean;
}

export interface Verification {
  verified: boolean;
  /** One line for the listing. */
  label: string;
  warnings: string[];
  refused?: string;
}

function str(value: unknown, max = 500): string | undefined {
  if (typeof value !== 'string') return undefined;
  let out = '';
  for (const ch of value.slice(0, max)) {
    const c = ch.charCodeAt(0);
    out += c < 32 || (c >= 127 && c < 160) || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  out = out.trim();
  return out === '' ? undefined : out;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** One `ServerResponse` ({ server, _meta }) into the shape shown here; undefined if it has no name or version. */
export function parseServerResponse(value: unknown, official: boolean): RegistryServer | undefined {
  const outer = record(value);
  const server = record(outer?.['server']);
  if (server === undefined) return undefined;
  const name = str(server['name'], 200);
  const version = str(server['version'], 100);
  if (name === undefined || version === undefined) return undefined;
  const meta = record(record(outer?.['_meta'])?.[OFFICIAL_META_KEY]);
  const statusRaw = meta?.['status'];
  const status = statusRaw === 'active' || statusRaw === 'deprecated' || statusRaw === 'deleted' ? statusRaw : undefined;
  const packages: RegistryPackage[] = [];
  for (const item of Array.isArray(server['packages']) ? server['packages'] : []) {
    const p = record(item);
    const registryType = str(p?.['registryType'], 40);
    const identifier = str(p?.['identifier'], 300);
    if (p === undefined || registryType === undefined || identifier === undefined) continue;
    const env: RegistryEnvVar[] = [];
    for (const e of Array.isArray(p['environmentVariables']) ? p['environmentVariables'] : []) {
      const v = record(e);
      const envName = str(v?.['name'], 128);
      if (v === undefined || envName === undefined) continue;
      const description = str(v['description'], 200);
      env.push({ name: envName, secret: v['isSecret'] === true, ...(description === undefined ? {} : { description }) });
    }
    const pv = str(p['version'], 100);
    const transport = str(record(p['transport'])?.['type'], 40);
    packages.push({ registryType, identifier, ...(pv === undefined ? {} : { version: pv }), ...(transport === undefined ? {} : { transport }), env });
  }
  const remotes: RegistryRemote[] = [];
  for (const item of Array.isArray(server['remotes']) ? server['remotes'] : []) {
    const r = record(item);
    const type = str(r?.['type'], 40);
    const url = str(r?.['url'], 500);
    if (r === undefined || type === undefined || url === undefined) continue;
    const headers: string[] = [];
    for (const h of Array.isArray(r['headers']) ? r['headers'] : []) {
      const headerName = str(record(h)?.['name'], 128);
      if (headerName !== undefined) headers.push(headerName);
    }
    remotes.push({ type, url, headers });
  }
  const title = str(server['title'], 200);
  const repository = str(record(server['repository'])?.['url'], 300);
  const website = str(server['websiteUrl'], 300);
  const publishedAt = str(meta?.['publishedAt'], 40);
  return {
    name,
    description: str(server['description'], 300) ?? '',
    version,
    ...(title === undefined ? {} : { title }),
    ...(repository === undefined ? {} : { repository }),
    ...(website === undefined ? {} : { website }),
    packages,
    remotes,
    ...(status === undefined ? {} : { status }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    ...(typeof meta?.['isLatest'] === 'boolean' ? { isLatest: meta['isLatest'] as boolean } : {}),
    official: official && meta !== undefined,
  };
}

/** Who the registry says published it: a GitHub account or a domain. */
export function namespaceOf(name: string): { kind: 'github' | 'domain' | 'unknown'; owner: string } {
  const slash = name.indexOf('/');
  const namespace = slash > 0 ? name.slice(0, slash) : name;
  if (namespace.startsWith('io.github.')) return { kind: 'github', owner: namespace.slice('io.github.'.length) };
  const parts = namespace.split('.');
  if (parts.length >= 2 && parts.every((part) => part !== '')) return { kind: 'domain', owner: [...parts].reverse().join('.') };
  return { kind: 'unknown', owner: namespace };
}

export function verify(server: RegistryServer): Verification {
  const warnings: string[] = [];
  if (server.status === 'deleted') {
    return { verified: false, label: 'deleted from the registry', warnings, refused: 'The registry deleted this server (its moderation removes spam and malware). It cannot be added.' };
  }
  const ns = namespaceOf(server.name);
  const verified = server.official && server.status === 'active' && ns.kind !== 'unknown';
  if (!server.official) warnings.push('Not from the official MCP Registry, or it has no registry metadata: nobody verified who published it.');
  if (server.status === 'deprecated') warnings.push('Its publisher marked it deprecated.');
  if (ns.kind === 'unknown') warnings.push('Its name has no namespace the registry can verify.');
  warnings.push('The registry checks only who owns the name, not what the code does.');
  const label = verified
    ? 'namespace verified (' + (ns.kind === 'github' ? 'GitHub account ' + ns.owner : 'domain ' + ns.owner) + ')'
    : 'unverified';
  return { verified, label, warnings };
}

/** The permissions it asks for, as lines. */
export function requestedPermissions(server: RegistryServer): string[] {
  const lines: string[] = [];
  for (const p of server.packages) {
    for (const e of p.env) lines.push((e.secret ? 'secret ' : 'setting ') + e.name + (e.description === undefined ? '' : ': ' + e.description));
  }
  for (const r of server.remotes) {
    lines.push('connects to ' + r.url + ' (' + r.type + ')');
    for (const h of r.headers) lines.push('header ' + h);
  }
  return lines;
}

async function fetchJson(fetchFn: FetchLike, url: string): Promise<unknown> {
  const controller = new AbortController();
  // Not unref'd: the request awaits it, and it is always cleared.
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { headers: { Accept: 'application/json' }, signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error(url.split('?')[0] + ' answered HTTP ' + response.status);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error('the registry response was too large');
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/** The registry base, https only. */
export function registryBase(raw: string | undefined): string {
  const base = (raw ?? OFFICIAL_REGISTRY_URL).trim().replace(/[/]+$/, '');
  if (!base.startsWith('https://')) throw new Error('A registry URL must be https.');
  return base;
}

export async function searchMcpRegistry(query: string, options: { registry?: string; fetch?: FetchLike; limit?: number } = {}): Promise<RegistryServer[]> {
  const base = registryBase(options.registry);
  const official = base === OFFICIAL_REGISTRY_URL;
  const params = new URLSearchParams({ search: query, version: 'latest', limit: String(options.limit ?? 20) });
  const body = record(await fetchJson(options.fetch ?? fetch, base + '/v0.1/servers?' + params.toString()));
  const list = Array.isArray(body?.['servers']) ? (body['servers'] as unknown[]) : [];
  return list.map((item) => parseServerResponse(item, official)).filter((s): s is RegistryServer => s !== undefined);
}

export async function getRegistryServer(name: string, options: { registry?: string; fetch?: FetchLike; version?: string } = {}): Promise<RegistryServer> {
  const base = registryBase(options.registry);
  const url = base + '/v0.1/servers/' + encodeURIComponent(name) + '/versions/' + encodeURIComponent(options.version ?? 'latest');
  const parsed = parseServerResponse(await fetchJson(options.fetch ?? fetch, url), base === OFFICIAL_REGISTRY_URL);
  if (parsed === undefined) throw new Error('The registry returned no usable entry for ' + name + '.');
  return parsed;
}

/** A plugin name from a registry name: its last part, lowercased, dashes for the rest. */
export function pluginNameFor(registryName: string): string {
  const last = registryName.slice(registryName.lastIndexOf('/') + 1).toLowerCase();
  let out = '';
  for (const ch of last) {
    const c = ch.charCodeAt(0);
    const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    out += ok ? ch : '-';
  }
  out = out.split('-').filter((p) => p !== '').join('-').slice(0, 40).replace(/-+$/, '');
  return out === '' ? 'mcp-server' : out;
}

/** What npm says about one exact version: its integrity, bin and homepage. */
export interface NpmVersionInfo {
  integrity: string;
  bin?: string;
  homepage?: string;
}

export async function npmVersionInfo(pkg: string, version: string, options: { fetch?: FetchLike } = {}): Promise<NpmVersionInfo> {
  if (!isNpmPackageName(pkg)) throw new Error('"' + pkg + '" is not an npm package name.');
  if (!isExactSemver(version)) throw new Error('The registry entry names version "' + version + '", not an exact version: Vigyl installs only exact versions.');
  const body = record(await fetchJson(options.fetch ?? fetch, NPM_REGISTRY_URL + '/' + pkg.replace('/', '%2F') + '/' + version));
  const integrity = str(record(body?.['dist'])?.['integrity'], 200);
  if (integrity === undefined) throw new Error('npm has no integrity for ' + pkg + '@' + version + '.');
  const binField = body?.['bin'];
  let bin: string | undefined;
  if (typeof binField === 'string') bin = binField;
  else {
    const bins = record(binField);
    const values = bins === undefined ? [] : Object.values(bins).filter((v): v is string => typeof v === 'string');
    if (values.length === 1) bin = values[0];
  }
  const homepage = str(body?.['homepage'], 300);
  return { integrity, ...(bin === undefined ? {} : { bin: bin.startsWith('./') ? bin.slice(2) : bin }), ...(homepage === undefined ? {} : { homepage }) };
}

/** The npm package to install, if the entry has exactly the shape the plugin path takes. */
export function npmPackageOf(server: RegistryServer): RegistryPackage | undefined {
  return server.packages.find((p) => p.registryType === 'npm' && (p.transport === undefined || p.transport === 'stdio'));
}

/** A plugin registry entry for the plugin installer, validated by its own schema. */
export function pluginEntryFor(server: RegistryServer, pkg: RegistryPackage, npm: NpmVersionInfo, name: string): PluginEntry {
  if (!isPluginName(name)) throw new Error('"' + name + '" is not a usable name; pass --name with 1-40 lowercase letters, digits or dashes.');
  if (npm.bin === undefined) throw new Error(pkg.identifier + ' does not name exactly one bin; it cannot be started as a plugin.');
  const homepageCandidates = [server.repository, server.website, npm.homepage].filter((u): u is string => typeof u === 'string' && u.startsWith('https://'));
  const parsed = PluginEntrySchema.safeParse({
    name,
    description: (server.description || server.title || server.name).slice(0, 300),
    package: pkg.identifier,
    version: pkg.version ?? server.version,
    integrity: npm.integrity,
    command: 'node',
    bin: npm.bin,
    env: pkg.env.map((e) => e.name),
    // Feature 103 needs a manifest. A registry entry gets the narrowest one:
    // no tools, no network, no files, only the variables it declares. Nothing
    // it offers runs until the operator approves real permissions
    // (vigyl plugin approve), so this fails closed.
    permissions: { tools: {}, env: pkg.env.map((e) => e.name), network: 'none', files: 'none' },
    homepage: homepageCandidates[0] ?? OFFICIAL_REGISTRY_URL + '/v0.1/servers/' + encodeURIComponent(server.name) + '/versions/latest',
  });
  if (!parsed.success) throw new Error('This entry cannot be installed as a plugin: ' + parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; '));
  return parsed.data;
}

/** A disabled config entry for a remote server: url, an empty oauth block, trusting nothing. */
export function remoteEntryFor(server: RegistryServer, name: string): Record<string, unknown> {
  const remote = server.remotes.find((r) => r.type === 'streamable-http');
  if (remote === undefined) throw new Error(server.name + ' has no Streamable HTTP remote (only ' + (server.remotes.map((r) => r.type).join(', ') || 'none') + ').');
  if (remote.url.includes('{')) throw new Error(server.name + "'s URL has template variables to fill in; add it to vigyl.config.json by hand.");
  const checked = checkRemoteUrl(remote.url);
  if (!checked.ok) throw new Error(server.name + ': ' + checked.error);
  return { name, url: checked.url.toString(), oauth: {}, enabled: false, trust_tools: [] };
}
