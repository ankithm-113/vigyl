/**
 * Plugin permission manifests (part 2, feature 103).
 *
 * Every plugin declares what it may do, the operator approves that list on
 * install, and the daemon holds the plugin to it:
 *
 *   tools    each tool's risk: read, write or destructive. A tool the
 *            manifest does not name is refused (never registered). A tool's
 *            runtime annotations may make it stricter, never looser: the
 *            effective risk is the higher of the two.
 *   env      the environment variable names the plugin's process may see.
 *            Nothing else of the daemon's environment reaches it.
 *   network  "none" or a list of hosts. The process is started with
 *            HTTP(S)_PROXY pointed at a small CONNECT proxy in the daemon that
 *            only lets those hosts through (plugin-proxy.ts). That is a guard
 *            for HTTP clients that honour the proxy variables, not a sandbox:
 *            code that opens its own sockets is not stopped by it.
 *   files    "none" or workspace-relative globs. ADVISORY ONLY: the process
 *            runs with its own directory as cwd, but nothing stops it reading
 *            or writing elsewhere with the daemon user's rights.
 *
 * The approved manifest is stored in the plugin's mcp_servers entry. Any
 * change (an upgrade, or a package whose own vigyl-plugin.json asks for more)
 * needs a person to approve it again.
 *
 * Pure apart from readPackageManifest(); no imports from plugins.ts or
 * mcp-guy.ts, which both use it.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';

export const TOOL_RISKS = ['read', 'write', 'destructive'] as const;
export type ToolRisk = (typeof TOOL_RISKS)[number];

const RANK: Readonly<Record<ToolRisk, number>> = { read: 0, write: 1, destructive: 2 };

/** The file a package may ship at its root to declare its own permissions. */
export const PACKAGE_MANIFEST_FILENAME = 'vigyl-plugin.json';

const TOOL_NAME = new RegExp('^[A-Za-z][A-Za-z0-9_.-]{0,63}$');
const ENV_NAME = new RegExp('^[A-Za-z_][A-Za-z0-9_]{0,127}$');
const LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const HOST_NAME = new RegExp('^([*][.])?' + LABEL + '([.]' + LABEL + ')*$');
const PORT = new RegExp('^[0-9]{1,5}$');
const IPV4 = new RegExp('^[0-9]{1,3}([.][0-9]{1,3}){3}$');

/** "api.example.com", "*.example.com" or either with ":port". Lower case, no scheme, no path. */
export function isHostPattern(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const colon = value.lastIndexOf(':');
  const host = colon === -1 ? value : value.slice(0, colon);
  if (colon !== -1) {
    const port = value.slice(colon + 1);
    if (!PORT.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
  }
  if (host.startsWith('*.') && host.split('.').length < 3) return false; // "*.com" is too wide
  return HOST_NAME.test(host) || IPV4.test(host);
}

/** A workspace-relative glob: no leading slash, no "..", no backslash, no control bytes. */
export function isFileGlob(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 92 || code === 127) return false;
  }
  if (value.startsWith('/') || value.startsWith('~') || new RegExp('^[A-Za-z]:').test(value)) return false;
  return !value.split('/').some((segment) => segment === '..');
}

export const PluginPermissionsSchema = z
  .object({
    tools: z
      .record(z.string().regex(TOOL_NAME, 'tool names are letters, digits, _ . and -'), z.enum(TOOL_RISKS))
      .refine((tools) => Object.keys(tools).length <= 200, 'at most 200 tools'),
    env: z.array(z.string().regex(ENV_NAME, 'must be an environment variable name')).max(50).default([]),
    network: z.union([
      z.literal('none'),
      z.array(z.string().refine(isHostPattern, 'must be a host such as api.example.com, *.example.com or host:port')).min(1).max(50),
    ]),
    files: z.union([
      z.literal('none'),
      z.array(z.string().refine(isFileGlob, 'must be a workspace-relative glob with no ".."')).min(1).max(50),
    ]),
  })
  .strict();

export type PluginPermissions = z.infer<typeof PluginPermissionsSchema>;
export type NetworkPermission = PluginPermissions['network'];

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionError';
  }
}

export function parsePermissions(raw: unknown, source = 'the permission manifest'): PluginPermissions {
  const result = PluginPermissionsSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new PermissionError(`${source} is not valid: ${problems.join('; ')}`);
  }
  return result.data;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** The same manifest always canonicalises to the same object (sorted keys and lists). */
export function canonicalPermissions(p: PluginPermissions): PluginPermissions {
  const tools: Record<string, ToolRisk> = {};
  for (const name of Object.keys(p.tools).sort()) tools[name] = p.tools[name] as ToolRisk;
  return {
    tools,
    env: sortedUnique(p.env),
    network: p.network === 'none' ? 'none' : sortedUnique(p.network.map((h) => h.toLowerCase())),
    files: p.files === 'none' ? 'none' : sortedUnique(p.files),
  };
}

/** sha256 of the canonical JSON: what an approval is recorded against. */
export function permissionsDigest(p: PluginPermissions): string {
  return createHash('sha256').update(JSON.stringify(canonicalPermissions(p))).digest('hex');
}

export function samePermissions(a: PluginPermissions, b: PluginPermissions): boolean {
  return permissionsDigest(a) === permissionsDigest(b);
}

/**
 * What changed, one line per difference, for the person asked to approve it.
 * Empty when nothing did.
 */
export function diffPermissions(before: PluginPermissions | undefined, after: PluginPermissions): string[] {
  const next = canonicalPermissions(after);
  if (before === undefined) return describePermissions(next).map((line) => '+ ' + line);
  const prev = canonicalPermissions(before);
  const lines: string[] = [];
  for (const [name, risk] of Object.entries(next.tools)) {
    const old = prev.tools[name];
    if (old === undefined) lines.push(`+ tool ${name} (${risk})`);
    else if (old !== risk) lines.push(`~ tool ${name}: ${old} -> ${risk}`);
  }
  for (const name of Object.keys(prev.tools)) if (next.tools[name] === undefined) lines.push(`- tool ${name}`);
  for (const name of next.env) if (!prev.env.includes(name)) lines.push(`+ env ${name}`);
  for (const name of prev.env) if (!next.env.includes(name)) lines.push(`- env ${name}`);
  const list = (value: 'none' | string[]): string[] => (value === 'none' ? [] : value);
  for (const kind of ['network', 'files'] as const) {
    const a = prev[kind];
    const b = next[kind];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (a === 'none' || b === 'none') {
      lines.push(`~ ${kind}: ${a === 'none' ? 'none' : a.join(', ')} -> ${b === 'none' ? 'none' : b.join(', ')}`);
      continue;
    }
    for (const value of list(b)) if (!list(a).includes(value)) lines.push(`+ ${kind} ${value}`);
    for (const value of list(a)) if (!list(b).includes(value)) lines.push(`- ${kind} ${value}`);
  }
  return lines;
}

/** The manifest as lines a person reads before saying yes. */
export function describePermissions(p: PluginPermissions): string[] {
  const c = canonicalPermissions(p);
  const tools = Object.entries(c.tools);
  return [
    `tools: ${tools.length === 0 ? 'none (every tool it offers is refused)' : tools.map(([name, risk]) => `${name} (${risk})`).join(', ')}`,
    `env: ${c.env.length === 0 ? 'none' : c.env.join(', ')}`,
    `network: ${c.network === 'none' ? 'none' : c.network.join(', ')} (best-effort proxy guard, not a sandbox)`,
    `files: ${c.files === 'none' ? 'none' : c.files.join(', ')} (advisory: not enforced)`,
  ];
}

/**
 * Does `inner` ask for nothing `outer` does not grant? Risks may differ (the
 * stricter one wins at run time); a new tool, variable, host or glob may not.
 */
export function permissionsWithin(inner: PluginPermissions, outer: PluginPermissions): { ok: true } | { ok: false; extra: string[] } {
  const extra: string[] = [];
  for (const name of Object.keys(inner.tools)) if (outer.tools[name] === undefined) extra.push('tool ' + name);
  for (const name of inner.env) if (!outer.env.includes(name)) extra.push('env ' + name);
  if (inner.network !== 'none') {
    for (const host of inner.network) {
      if (outer.network === 'none' || !outer.network.map((h) => h.toLowerCase()).includes(host.toLowerCase())) extra.push('network ' + host);
    }
  }
  if (inner.files !== 'none') {
    for (const glob of inner.files) if (outer.files === 'none' || !outer.files.includes(glob)) extra.push('files ' + glob);
  }
  return extra.length === 0 ? { ok: true } : { ok: false, extra };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function higherToolRisk(a: ToolRisk, b: ToolRisk): ToolRisk {
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * What a tool's own annotations say. A tool that declares nothing is a
 * writer, as everywhere else in the daemon.
 */
export function annotationRisk(annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined): ToolRisk {
  if (annotations?.destructiveHint === true) return 'destructive';
  if (annotations?.readOnlyHint === true) return 'read';
  return 'write';
}

/**
 * The risk a plugin tool runs at: the highest of the approved manifest, the
 * package's own manifest (when it ships one) and the runtime annotations.
 * Undefined when the approved manifest does not name the tool: it is refused.
 */
export function effectiveToolRisk(
  name: string,
  approved: PluginPermissions,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
  packageManifest?: PluginPermissions,
): ToolRisk | undefined {
  const declared = approved.tools[name];
  if (declared === undefined) return undefined;
  let risk = higherToolRisk(declared, annotationRisk(annotations));
  const own = packageManifest?.tools[name];
  if (own !== undefined) risk = higherToolRisk(risk, own);
  return risk;
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

function normalHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/**
 * May the plugin reach host:port? An entry without a port allows 80 and 443;
 * "*.example.com" allows subdomains of example.com, not example.com itself.
 */
export function hostAllowed(host: string, port: number, network: NetworkPermission): boolean {
  if (network === 'none') return false;
  const wanted = normalHost(host);
  if (wanted === '') return false;
  for (const entry of network) {
    const colon = entry.lastIndexOf(':');
    const pattern = (colon === -1 ? entry : entry.slice(0, colon)).toLowerCase();
    const ports = colon === -1 ? [80, 443] : [Number(entry.slice(colon + 1))];
    if (!ports.includes(port)) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (wanted.endsWith(suffix) && wanted.length > suffix.length) return true;
    } else if (wanted === pattern) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// The package's own manifest
// ---------------------------------------------------------------------------

export type PackageManifestResult =
  | { kind: 'absent' }
  | { kind: 'ok'; permissions: PluginPermissions }
  | { kind: 'invalid'; reason: string };

/** Read <packageDir>/vigyl-plugin.json: { "permissions": { ... } }. Never follows a symlink. */
export function readPackageManifest(packageDir: string): PackageManifestResult {
  const file = path.join(packageDir, PACKAGE_MANIFEST_FILENAME);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { kind: 'absent' };
  }
  if (!stat.isFile() || stat.size > 64 * 1024) return { kind: 'invalid', reason: `${PACKAGE_MANIFEST_FILENAME} is not a small regular file` };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    const inner = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>)['permissions'] : undefined;
    return { kind: 'ok', permissions: parsePermissions(inner, `the package's ${PACKAGE_MANIFEST_FILENAME}`) };
  } catch (err) {
    return { kind: 'invalid', reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Where an installed plugin lives, worked out from its server path
 * (<plugin dir>/node_modules/<package>/<bin>). Undefined for a server that
 * is not laid out that way (a hand-written entry).
 */
export function pluginLayoutFromBin(binPath: string | undefined): { root: string; packageDir: string } | undefined {
  if (binPath === undefined || binPath === '') return undefined;
  const parts = binPath.split(path.sep);
  const at = parts.lastIndexOf('node_modules');
  if (at <= 0 || at + 1 >= parts.length) return undefined;
  const first = parts[at + 1] as string;
  const pkgParts = first.startsWith('@') ? parts.slice(at + 1, at + 3) : [first];
  if (pkgParts.length === 0 || (first.startsWith('@') && pkgParts.length < 2)) return undefined;
  const root = parts.slice(0, at).join(path.sep) || path.sep;
  return { root, packageDir: path.join(root, 'node_modules', ...pkgParts) };
}

/** The directory a plugin's process runs in: <plugin dir>/work. */
export const PLUGIN_WORK_DIRNAME = 'work';
