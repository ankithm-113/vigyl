/**
 * Plugins (Month 9): third-party MCP servers, installed from npm.
 *
 * A plugin is somebody else's code running on this server with whatever the
 * daemon gives it, so the design starts from distrust:
 *
 *   - The registry is a static file in the Vigyl repo, bundled with the CLI.
 *     Nothing is fetched to decide what to install. Every entry pins an exact
 *     version and the sha512 integrity npm publishes for that tarball.
 *   - npm runs with --ignore-scripts, through execFile with no shell: nothing
 *     the package (or any dependency) declares runs at install time.
 *   - After the install the integrity npm recorded is compared with the
 *     registry's; on a mismatch the whole directory is deleted.
 *   - The plugin is written to the config disabled. Enabling is a second,
 *     separate decision (`vigyl plugin enable`).
 *   - At run time every plugin tool needs approval whatever it declares, its
 *     output is fenced as untrusted data, and it sees only the environment
 *     variables it names (mcp-guy.ts).
 *
 * Environment values are never stored here: the config records the names as
 * ${NAME} and the operator puts the values in .env.
 *
 * The build guide's version fetched a registry from plugins.vigyl.dev (which
 * does not exist) with no integrity check, installed the latest version with
 * install scripts on, and trusted the plugin's own list of tools.
 */
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { isEnvName } from './mcp-guy';
import {
  PluginPermissionsSchema,
  permissionsWithin,
  readPackageManifest,
  samePermissions,
  type PluginPermissions,
} from './plugin-permissions';

// ---------------------------------------------------------------------------
// Names and formats
// ---------------------------------------------------------------------------

const PLUGIN_NAME = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');
const STRIPE_PRICE_ID = new RegExp('^[A-Za-z0-9_]{1,200}$');
const GITHUB_LOGIN = new RegExp('^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$');
const NPM_NAME_PART = '[a-z0-9][a-z0-9._~-]*';
const NPM_PACKAGE = new RegExp('^(@' + NPM_NAME_PART + '/)?' + NPM_NAME_PART + '$');
const NUM = '(0|[1-9][0-9]*)';
const PRE_ID = '[0-9A-Za-z-]+';
const EXACT_SEMVER = new RegExp('^' + NUM + '[.]' + NUM + '[.]' + NUM + '(-' + PRE_ID + '([.]' + PRE_ID + ')*)?$');

/** A plugin name: also its directory name, so lowercase letters, digits and dashes only. */
export function isPluginName(name: string): boolean {
  return PLUGIN_NAME.test(name);
}

export function isNpmPackageName(name: string): boolean {
  return name.length <= 214 && NPM_PACKAGE.test(name);
}

/** 1.2.3 or 1.2.3-beta.1. No ranges, no tags, no "latest". */
export function isExactSemver(version: string): boolean {
  return EXACT_SEMVER.test(version);
}

/** sha512-<base64 of 64 bytes>, the form npm publishes as dist.integrity. */
export function isSha512Integrity(value: string): boolean {
  if (!value.startsWith('sha512-')) return false;
  const encoded = value.slice('sha512-'.length);
  if (encoded.length !== 88) return false;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length === 64 && bytes.toString('base64') === encoded;
}

/**
 * A path inside the package: forward slashes, no "..", not absolute, a .js
 * file. Checked again against the real directory after the install.
 */
export function isSafeBinPath(bin: string): boolean {
  if (bin === '' || bin.length > 200) return false;
  for (let i = 0; i < bin.length; i += 1) {
    const c = bin.charCodeAt(i);
    if (c < 32 || c === 92 || c === 58) return false; // control bytes, backslash, drive colon
  }
  if (bin.startsWith('/')) return false;
  const segments = bin.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return bin.endsWith('.js') || bin.endsWith('.cjs') || bin.endsWith('.mjs');
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

export const PluginEntrySchema = z
  .object({
    name: z.string().refine(isPluginName, 'must be 1-40 lowercase letters, digits or dashes'),
    description: z.string().min(1).max(300),
    package: z.string().refine(isNpmPackageName, 'must be an npm package name'),
    version: z.string().refine(isExactSemver, 'must be an exact version such as 1.2.3 (no ranges or tags)'),
    integrity: z.string().refine(isSha512Integrity, 'must be the sha512-... integrity npm publishes'),
    command: z.literal('node'),
    bin: z.string().refine(isSafeBinPath, 'must be a relative .js path inside the package'),
    env: z.array(z.string().refine(isEnvName, 'must be an environment variable name')).default([]),
    homepage: z.string().refine(isHttpsUrl, 'must be an https URL'),
    // Paid plugins (Month 16): a one-time price, the Stripe price the billing
    // server sells it at, the author's GitHub login and their share of each
    // sale (0.8 when absent). Free plugins leave all four out.
    price_cents: z.number().int().min(1).max(1_000_000).optional(),
    stripe_price: z.string().regex(STRIPE_PRICE_ID, 'must be a Stripe price id').optional(),
    author: z.string().regex(GITHUB_LOGIN, 'must be a GitHub login').optional(),
    author_payout_share: z.number().min(0).max(1).optional(),
    // Part 2 feature 103: what the plugin may do, shown before the typed yes
    // and enforced by the daemon (plugin-permissions.ts).
    permissions: PluginPermissionsSchema,
  })
  .strict()
  .refine((entry) => [...new Set(entry.env)].sort().join(',') === [...new Set(entry.permissions.env)].sort().join(','), {
    error: 'permissions.env must name exactly the variables in env',
    path: ['permissions', 'env'],
  })
  .refine((entry) => entry.price_cents === undefined
    ? entry.stripe_price === undefined && entry.author === undefined && entry.author_payout_share === undefined
    : entry.stripe_price !== undefined && entry.author !== undefined, {
    error: 'a paid plugin needs price_cents, stripe_price and author together; a free one has none of them',
  });

/** Is this a paid plugin? Its install then needs a licence that bought it. */
export function isPaidPlugin(entry: Pick<PluginEntry, 'price_cents'>): boolean {
  return entry.price_cents !== undefined;
}

/** The author's share of each sale: 0.8 unless the entry says otherwise. */
export function payoutShare(entry: Pick<PluginEntry, 'author_payout_share'>): number {
  return entry.author_payout_share ?? DEFAULT_AUTHOR_SHARE;
}

export const DEFAULT_AUTHOR_SHARE = 0.8;

export const PluginRegistrySchema = z
  .object({
    version: z.literal(1),
    plugins: z.array(PluginEntrySchema),
  })
  .strict()
  .refine((registry) => new Set(registry.plugins.map((p) => p.name)).size === registry.plugins.length, {
    error: 'plugin names must be unique',
    path: ['plugins'],
  });

export type PluginEntry = z.infer<typeof PluginEntrySchema>;
export type PluginRegistry = z.infer<typeof PluginRegistrySchema>;

export type PluginErrorCode =
  | 'invalid_registry'
  | 'unknown_plugin'
  | 'invalid_name'
  | 'already_installed'
  | 'not_installed'
  | 'name_taken'
  | 'npm_failed'
  | 'integrity_mismatch'
  | 'bad_bin'
  | 'purchase_required'
  | 'permissions_mismatch'
  | 'needs_approval';

export class PluginError extends Error {
  constructor(
    readonly code: PluginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PluginError';
  }
}

/** Validate a parsed registry. */
export function parseRegistry(raw: unknown, source = 'the plugin registry'): PluginRegistry {
  const result = PluginRegistrySchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new PluginError('invalid_registry', `${source} is not valid: ${problems.join('; ')}`);
  }
  return result.data;
}

export function loadRegistry(file: string): PluginRegistry {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    throw new PluginError('invalid_registry', `Cannot read the plugin registry at ${file}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PluginError('invalid_registry', `${file} is not valid JSON.`);
  }
  return parseRegistry(raw, file);
}

export function findPlugin(registry: PluginRegistry, name: string): PluginEntry {
  const entry = registry.plugins.find((plugin) => plugin.name === name);
  if (!entry) throw new PluginError('unknown_plugin', `No plugin called "${name}" in the registry.`);
  return entry;
}

export function searchRegistry(registry: PluginRegistry, query: string): PluginEntry[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [...registry.plugins];
  return registry.plugins.filter(
    (plugin) =>
      plugin.name.includes(q) || plugin.description.toLowerCase().includes(q) || plugin.package.includes(q),
  );
}

// ---------------------------------------------------------------------------
// Where plugins live
// ---------------------------------------------------------------------------

export function pluginsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'plugins');
}

export function pluginDir(workspaceRoot: string, name: string): string {
  if (!isPluginName(name)) throw new PluginError('invalid_name', `"${name}" is not a plugin name.`);
  return path.join(pluginsDir(workspaceRoot), name);
}

export const PLUGIN_RECORD_FILENAME = 'vigyl-plugin.json';

/** What was installed, written beside the package once it has been verified. */
export interface PluginRecord {
  name: string;
  package: string;
  version: string;
  integrity: string;
  installedAt: string;
}

export function readPluginRecord(workspaceRoot: string, name: string): PluginRecord | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginDir(workspaceRoot, name), PLUGIN_RECORD_FILENAME), 'utf-8'));
    return raw as PluginRecord;
  } catch {
    return undefined;
  }
}

/** Delete a plugin's directory. Only ever a directory under .vigyl/plugins. */
export function removePluginDir(workspaceRoot: string, name: string): boolean {
  const dir = pluginDir(workspaceRoot, name);
  const relative = path.relative(pluginsDir(workspaceRoot), dir);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PluginError('invalid_name', `Refusing to remove ${dir}.`);
  }
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------------------
// npm
// ---------------------------------------------------------------------------

export interface NpmRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs npm with these arguments. Tests pass a fake; nothing in a test reaches the network. */
export type NpmRunner = (args: readonly string[], options: { cwd: string }) => Promise<NpmRunResult>;

/** How long an install may take. */
export const NPM_TIMEOUT_MS = 10 * 60_000;

/**
 * The npm executable and any arguments that go before npm's own.
 *
 * On Windows npm is a .cmd file, which execFile cannot start without a shell,
 * so npm-cli.js is run with node itself (the copy that ships beside node.exe,
 * or the one this process was started by).
 */
export function npmInvocation(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  npmExecPath: string | undefined = process.env['npm_execpath'],
): { file: string; prefix: string[] } {
  if (platform !== 'win32') return { file: 'npm', prefix: [] };
  if (npmExecPath && npmExecPath.endsWith('npm-cli.js')) return { file: execPath, prefix: [npmExecPath] };
  return {
    file: execPath,
    prefix: [path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')],
  };
}

export function defaultNpmRunner(): NpmRunner {
  const { file, prefix } = npmInvocation();
  return (args, options) =>
    new Promise((resolve) => {
      execFile(
        file,
        [...prefix, ...args],
        {
          cwd: options.cwd,
          shell: false,
          timeout: NPM_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          // Belt and braces: the flag is on the command line as well.
          env: { ...process.env, npm_config_ignore_scripts: 'true' },
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error ? error.message : '') });
        },
      );
    });
}

/** The one npm command a plugin install runs. Exact version, no scripts, nothing saved. */
export function npmInstallArgs(entry: Pick<PluginEntry, 'package' | 'version'>, dir: string): string[] {
  return [
    'install',
    '--ignore-scripts',
    '--no-save',
    '--no-audit',
    '--no-fund',
    '--prefix',
    dir,
    `${entry.package}@${entry.version}`,
  ];
}

// ---------------------------------------------------------------------------
// Install and verify
// ---------------------------------------------------------------------------

export interface VerifyOutcome {
  ok: boolean;
  reason?: string;
}

/**
 * Does what npm installed match the registry?
 *
 * npm checks every tarball against the integrity in the registry's metadata
 * and records it in node_modules/.package-lock.json. Comparing that record
 * with the integrity pinned in Vigyl's registry catches a package that was
 * swapped, a different version, or a mirror serving something else.
 */
export function verifyInstalled(dir: string, entry: Pick<PluginEntry, 'package' | 'version' | 'integrity'>): VerifyOutcome {
  let lock: { packages?: Record<string, { version?: string; integrity?: string }> };
  try {
    lock = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '.package-lock.json'), 'utf-8'));
  } catch {
    return { ok: false, reason: 'npm left no record of what it installed (node_modules/.package-lock.json)' };
  }
  const record = lock.packages?.[`node_modules/${entry.package}`];
  if (!record) return { ok: false, reason: `${entry.package} is not in what npm installed` };
  if (record.version !== entry.version) {
    return { ok: false, reason: `npm installed version ${String(record.version)}, the registry pins ${entry.version}` };
  }
  if (record.integrity !== entry.integrity) {
    return { ok: false, reason: `the integrity of ${entry.package}@${entry.version} does not match the registry` };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', ...entry.package.split('/'), 'package.json'), 'utf-8')) as {
      name?: string;
      version?: string;
    };
    if (manifest.name !== entry.package || manifest.version !== entry.version) {
      return { ok: false, reason: 'the installed package.json does not match the registry' };
    }
  } catch {
    return { ok: false, reason: `${entry.package} has no readable package.json` };
  }
  return { ok: true };
}

/** The absolute path of the plugin's server, checked to stay inside the package. */
export function resolvePluginBin(dir: string, entry: Pick<PluginEntry, 'package' | 'bin'>): string {
  const packageDir = path.join(dir, 'node_modules', ...entry.package.split('/'));
  if (!isSafeBinPath(entry.bin)) throw new PluginError('bad_bin', `The plugin's bin path "${entry.bin}" is not allowed.`);
  const binPath = path.join(packageDir, ...entry.bin.split('/'));
  let realPackage: string;
  let realBin: string;
  try {
    realPackage = fs.realpathSync(packageDir);
    realBin = fs.realpathSync(binPath);
  } catch {
    throw new PluginError('bad_bin', `The plugin's server ${entry.bin} is not in the installed package.`);
  }
  const relative = path.relative(realPackage, realBin);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(realBin).isFile()) {
    throw new PluginError('bad_bin', `The plugin's server ${entry.bin} points outside the package.`);
  }
  return realBin;
}

/** An mcp_servers entry, as written to vigyl.config.json. */
export interface PluginServerEntry {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  plugin: true;
  enabled: boolean;
  trust_tools: string[];
  /** The manifest the operator approved; the daemon enforces it (feature 103). */
  permissions: PluginPermissions;
}

/** The config entry for a verified plugin: disabled, trusting nothing, env names only, its approved manifest. */
export function pluginServerEntry(entry: Pick<PluginEntry, 'name' | 'command' | 'env' | 'permissions'>, binPath: string): PluginServerEntry {
  const env: Record<string, string> = {};
  for (const name of entry.env) env[name] = '${' + name + '}';
  return {
    name: entry.name,
    command: entry.command,
    args: [binPath],
    env,
    plugin: true,
    enabled: false,
    trust_tools: [],
    permissions: entry.permissions,
  };
}

/**
 * A package may ship its own vigyl-plugin.json. It may not ask for more than
 * the registry entry (which is what the person approves); asking for less, or
 * for a stricter risk, is fine. Throws permissions_mismatch otherwise.
 */
export function checkPackageManifest(dir: string, entry: Pick<PluginEntry, 'name' | 'package' | 'permissions'>): PluginPermissions | undefined {
  const own = readPackageManifest(path.join(dir, 'node_modules', ...entry.package.split('/')));
  if (own.kind === 'absent') return undefined;
  if (own.kind === 'invalid') throw new PluginError('permissions_mismatch', `Refused ${entry.name}: ${own.reason}. Nothing was kept.`);
  const within = permissionsWithin(own.permissions, entry.permissions);
  if (!within.ok) {
    throw new PluginError(
      'permissions_mismatch',
      `Refused ${entry.name}: the package asks for more than the registry declares (${within.extra.join(', ')}). Nothing was kept.`,
    );
  }
  return own.permissions;
}

/** The approved manifest in a raw mcp_servers entry, if it is a valid one. */
export function approvedPermissions(server: Record<string, unknown>): PluginPermissions | undefined {
  const parsed = PluginPermissionsSchema.safeParse(server['permissions']);
  return parsed.success ? parsed.data : undefined;
}

/** Does the installed entry need a person to approve the registry's manifest (again)? */
export function needsReapproval(server: Record<string, unknown>, entry: Pick<PluginEntry, 'permissions'>): boolean {
  const approved = approvedPermissions(server);
  return approved === undefined || !samePermissions(approved, entry.permissions);
}

export interface InstallOptions {
  workspaceRoot: string;
  npm?: NpmRunner;
  now?: () => Date;
}

export interface InstalledPlugin {
  dir: string;
  binPath: string;
  server: PluginServerEntry;
  record: PluginRecord;
}

/**
 * Install one registry entry into <workspace>/.vigyl/plugins/<name>.
 *
 * Does not ask for confirmation (the CLI does) and does not touch the config
 * (the CLI writes the returned entry). Any failure removes the directory.
 */
export async function installPlugin(entry: PluginEntry, options: InstallOptions): Promise<InstalledPlugin> {
  const npm = options.npm ?? defaultNpmRunner();
  const dir = pluginDir(options.workspaceRoot, entry.name);
  if (fs.existsSync(dir)) {
    throw new PluginError('already_installed', `${entry.name} is already installed (${dir}). Remove it first.`);
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    // A package.json of our own pins npm's project root to this directory, so
    // it never walks up into the workspace's own project.
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: `vigyl-plugin-${entry.name}`, private: true, description: 'Installed by vigyl plugin install' }, null, 2) +
        String.fromCharCode(10),
    );

    const result = await npm(npmInstallArgs(entry, dir), { cwd: dir });
    if (result.code !== 0) {
      const detail = result.stderr.trim().split(String.fromCharCode(10)).slice(-3).join(' ');
      throw new PluginError('npm_failed', `npm could not install ${entry.package}@${entry.version}: ${detail || 'exit ' + result.code}`);
    }

    const verdict = verifyInstalled(dir, entry);
    if (!verdict.ok) {
      throw new PluginError('integrity_mismatch', `Refused ${entry.name}: ${verdict.reason}. Nothing was kept.`);
    }

    checkPackageManifest(dir, entry);
    const binPath = resolvePluginBin(dir, entry);
    const record: PluginRecord = {
      name: entry.name,
      package: entry.package,
      version: entry.version,
      integrity: entry.integrity,
      installedAt: (options.now ?? (() => new Date()))().toISOString(),
    };
    fs.writeFileSync(path.join(dir, PLUGIN_RECORD_FILENAME), JSON.stringify(record, null, 2) + String.fromCharCode(10));
    return { dir, binPath, server: pluginServerEntry(entry, binPath), record };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** sha512 integrity of some bytes, in npm's format. For tests and checks. */
export function sha512Integrity(bytes: Buffer | string): string {
  return 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
}

// ---------------------------------------------------------------------------
// The config file
// ---------------------------------------------------------------------------

/**
 * These edit the raw JSON of vigyl.config.json, not the validated config, so
 * a write never fills the file with defaults. They only ever touch entries
 * flagged plugin: true; a built-in server of the same name is refused.
 */
type RawConfig = Record<string, unknown>;
type RawServer = Record<string, unknown>;

function serversOf(raw: RawConfig): RawServer[] {
  const servers = raw['mcp_servers'];
  if (servers === undefined) return [];
  if (!Array.isArray(servers)) throw new PluginError('name_taken', 'mcp_servers in the config is not a list.');
  return servers as RawServer[];
}

export function listPluginServers(raw: RawConfig): RawServer[] {
  return serversOf(raw).filter((server) => server['plugin'] === true);
}

export function findPluginServer(raw: RawConfig, name: string): RawServer | undefined {
  const server = serversOf(raw).find((candidate) => candidate['name'] === name);
  if (server && server['plugin'] !== true) {
    throw new PluginError('name_taken', `"${name}" in mcp_servers is not a plugin; the plugin commands leave it alone.`);
  }
  return server;
}

export function addPluginServer(raw: RawConfig, entry: PluginServerEntry): RawConfig {
  const servers = serversOf(raw);
  if (servers.some((server) => server['name'] === entry.name)) {
    throw new PluginError('name_taken', `mcp_servers already has a server called "${entry.name}".`);
  }
  return { ...raw, mcp_servers: [...servers, { ...entry }] };
}

export function setPluginEnabled(raw: RawConfig, name: string, enabled: boolean): RawConfig {
  if (!findPluginServer(raw, name)) throw new PluginError('not_installed', `${name} is not an installed plugin.`);
  return {
    ...raw,
    mcp_servers: serversOf(raw).map((server) => (server['name'] === name ? { ...server, enabled } : server)),
  };
}

/** Record a newly approved manifest (and, on an upgrade, the new server path). */
export function setPluginPermissions(raw: RawConfig, name: string, permissions: PluginPermissions, args?: string[]): RawConfig {
  if (!findPluginServer(raw, name)) throw new PluginError('not_installed', `${name} is not an installed plugin.`);
  return {
    ...raw,
    mcp_servers: serversOf(raw).map((server) =>
      server['name'] === name ? { ...server, permissions, ...(args === undefined ? {} : { args }) } : server,
    ),
  };
}

/**
 * Install a new version of a plugin over an old one. The old directory is
 * moved aside and put back if anything fails. Does not touch the config or
 * ask anything: the CLI shows the manifest diff and asks first.
 */
export async function upgradePlugin(entry: PluginEntry, options: InstallOptions): Promise<InstalledPlugin> {
  const dir = pluginDir(options.workspaceRoot, entry.name);
  const aside = path.join(pluginsDir(options.workspaceRoot), '.upgrade-' + entry.name);
  fs.rmSync(aside, { recursive: true, force: true });
  const had = fs.existsSync(dir);
  if (had) fs.renameSync(dir, aside);
  try {
    const installed = await installPlugin(entry, options);
    fs.rmSync(aside, { recursive: true, force: true });
    return installed;
  } catch (err) {
    if (had) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(aside, dir);
    }
    throw err;
  }
}

export function removePluginServer(raw: RawConfig, name: string): RawConfig {
  if (!findPluginServer(raw, name)) return raw;
  return { ...raw, mcp_servers: serversOf(raw).filter((server) => server['name'] !== name) };
}
