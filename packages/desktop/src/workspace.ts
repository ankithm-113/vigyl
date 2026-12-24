/**
 * Reading a workspace the way the daemon does, without loading the daemon.
 *
 * The daemon's loadConfig() is not used here on purpose: it runs dotenv in the
 * calling process (that would pull the workspace's API keys and bot token into
 * the desktop app's environment), and @vigylx/daemon's index loads node-pty,
 * a native module built for Node, not for Electron. So the app reads only the
 * few fields it needs from vigyl.config.json, with the same bounds the
 * daemon's schema uses, and reads nothing else from the file.
 *
 * Environment overrides (VIGYL_WORKSPACE, VIGYL_DASHBOARD_PORT in .env) are
 * not read. If the daemon ends up on a different port than the config says,
 * the token file shows it and the app refuses to log in rather than guess.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { dashboardOrigin, validPort } from './navigation';

export const CONFIG_FILENAME = 'vigyl.config.json';
export const DASHBOARD_FILENAME = 'dashboard.json';
const MAX_CONFIG_BYTES = 1024 * 1024;

const DashboardSchema = z
  .object({
    enabled: z.boolean().default(true),
    port: z.number().int().min(1024).max(65535).default(8473),
    terminal: z.boolean().default(false),
  })
  .loose();

// Only the fields the app needs. Every other key is ignored and never kept.
const ConfigSubsetSchema = z
  .object({
    workspace_root: z.string().min(1).max(4096).optional(),
    dashboard: DashboardSchema.prefault({}),
  })
  .loose();

export interface WorkspaceInfo {
  /** The folder holding vigyl.config.json; the CLI runs with this as cwd. */
  configDir: string;
  /** workspace_root from the config; the daemon's state (and token) lives under it. */
  workspaceRoot: string;
  dashboard: { enabled: boolean; port: number; terminal: boolean };
}

export type WorkspaceResult = { ok: true; info: WorkspaceInfo } | { ok: false; reason: string };

export function readWorkspace(configDir: string): WorkspaceResult {
  const file = path.join(configDir, CONFIG_FILENAME);
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return { ok: false, reason: CONFIG_FILENAME + ' is not a readable config file.' };
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return { ok: false, reason: 'No ' + CONFIG_FILENAME + ' in this folder. Run `vigyl init` there first.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: CONFIG_FILENAME + ' is not valid JSON.' };
  }
  const result = ConfigSubsetSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    return { ok: false, reason: CONFIG_FILENAME + ': ' + (issue?.path.join('.') ?? '') + ' ' + (issue?.message ?? 'is invalid') };
  }
  const root = result.data.workspace_root;
  if (root === undefined || !path.isAbsolute(root)) {
    return {
      ok: false,
      reason: CONFIG_FILENAME + ' has no absolute workspace_root. The app does not read VIGYL_WORKSPACE from .env; put the path in the config.',
    };
  }
  const d = result.data.dashboard;
  return {
    ok: true,
    info: { configDir, workspaceRoot: root, dashboard: { enabled: d.enabled, port: d.port, terminal: d.terminal } },
  };
}

export interface DashboardToken {
  port: number;
  token: string;
  pid: number;
}

export interface TokenDeps {
  readFile: (file: string) => string;
  stat: (file: string) => { uid: number; mode: number };
  getuid: (() => number) | undefined;
  isAlive: (pid: number) => boolean;
  platform: NodeJS.Platform;
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else. Not our daemon either way.
    return false;
  }
}

const realTokenDeps: TokenDeps = {
  readFile: (file) => fs.readFileSync(file, 'utf-8'),
  stat: (file) => fs.statSync(file),
  getuid: typeof process.getuid === 'function' ? () => (process.getuid as () => number)() : undefined,
  isAlive,
  platform: process.platform,
};

export type TokenResult = { ok: true; token: DashboardToken } | { ok: false; reason: string };

/**
 * The daemon's owner-only token file, checked the way readDashboardToken()
 * checks it, plus: on POSIX it must belong to this user and not be readable by
 * group or others, its daemon must be alive, and its port must be the one the
 * config names (that port is the only origin the window may visit).
 */
export function readToken(info: WorkspaceInfo, deps: TokenDeps = realTokenDeps): TokenResult {
  const file = path.join(info.workspaceRoot, '.vigyl', DASHBOARD_FILENAME);
  let parsed: unknown;
  try {
    if (deps.platform !== 'win32' && deps.getuid !== undefined) {
      const st = deps.stat(file);
      if (st.uid !== deps.getuid()) return { ok: false, reason: 'The dashboard token file belongs to another user; not using it.' };
      if ((st.mode & 0o077) !== 0) return { ok: false, reason: 'The dashboard token file is readable by other users; not using it.' };
    }
    parsed = JSON.parse(deps.readFile(file));
  } catch {
    return { ok: false, reason: 'The dashboard is not running (no token file). Start Vigyl first.' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, reason: 'The dashboard token file is not valid.' };
  const record = parsed as Record<string, unknown>;
  const { port, token, pid } = record;
  if (typeof port !== 'number' || typeof token !== 'string' || typeof pid !== 'number' || token === '') {
    return { ok: false, reason: 'The dashboard token file is not valid.' };
  }
  if (token.length > 512 || !/^[A-Za-z0-9_-]+$/.test(token)) return { ok: false, reason: 'The dashboard token file is not valid.' };
  if (!validPort(port)) return { ok: false, reason: 'The dashboard token file names an invalid port.' };
  if (!deps.isAlive(pid)) return { ok: false, reason: 'The dashboard is not running (its process has exited). Start Vigyl again.' };
  if (port !== info.dashboard.port) {
    return {
      ok: false,
      reason:
        'The dashboard is on port ' + port + ' but ' + CONFIG_FILENAME + ' says ' + info.dashboard.port +
        ' (is VIGYL_DASHBOARD_PORT set in .env?). Put the port in the config so the app can trust it.',
    };
  }
  return { ok: true, token: { port, token, pid } };
}

/** The one URL the token is ever placed in. */
export function loginUrl(port: number, token: string): string {
  return dashboardOrigin(port) + '/login?token=' + encodeURIComponent(token);
}

/** Where `vigyl logs` reads from, relative to the folder the CLI ran in. */
export function logsDir(configDir: string): string {
  return path.join(configDir, '.vigyl', 'logs');
}

/** The daemon's PID file, read for the cheap 10-second status poll. */
export function daemonPidAlive(configDir: string, alive: (pid: number) => boolean = isAlive): boolean {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(configDir, '.vigyl', 'daemon.pid'), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return false;
    const pid = (parsed as Record<string, unknown>)['pid'];
    return typeof pid === 'number' && alive(pid);
  } catch {
    return false;
  }
}
