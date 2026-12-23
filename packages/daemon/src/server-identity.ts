/**
 * Who this server is, for the app's multi-server panel (Month 6 Day 3).
 *
 * Two parts: a server id that stays the same across restarts, so the app can
 * tell two servers apart even when they share a hostname, and the `/server`
 * reply built from live facts. The reply is a fixed set of fields, each capped:
 * it is shown to every device on the team, members included, so it carries
 * names and states only. No paths, addresses, environment values or secrets.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { logger } from './logger';
import type { AgentState } from './agent-state';

export const SERVER_ID_FILE = 'server-id';

const SERVER_ID_PATTERN = new RegExp('^srv_[0-9a-f]{16}$');

/** True only for an id this module could have made: srv_ and 16 lowercase hex. */
export function isServerId(value: unknown): value is string {
  return typeof value === 'string' && SERVER_ID_PATTERN.test(value);
}

export function newServerId(): string {
  return 'srv_' + randomBytes(8).toString('hex');
}

export function serverIdPath(stateDir: string): string {
  return path.join(stateDir, SERVER_ID_FILE);
}

function writeServerId(stateDir: string, id: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = serverIdPath(stateDir);
  // Written beside the target and renamed over it, so a crash mid-write never
  // leaves a half id that the next start would have to throw away.
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, id, { mode: 0o600, flag: 'wx' });
    // Windows ignores POSIX modes.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

/**
 * The id stored in `<stateDir>/server-id`, made on first use. A file that does
 * not hold a valid id is replaced, with a warning: the app then sees this as a
 * new server, which is better than refusing to answer. If the id cannot be
 * written, it is still returned (logged), and the next start makes another.
 */
export function loadOrCreateServerId(stateDir: string): string {
  const file = serverIdPath(stateDir);
  let existing: string | undefined;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Server id file could not be read; writing a new one', {
        reason: (err as NodeJS.ErrnoException).code ?? 'unknown',
      });
    }
  }

  if (existing !== undefined) {
    const id = existing.trim();
    if (isServerId(id)) {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Best effort: an id we can read is still the right id.
      }
      return id;
    }
    logger.warn('Server id file is not a valid id; replacing it with a new one');
  }

  const id = newServerId();
  try {
    writeServerId(stateDir, id);
  } catch (err) {
    logger.warn('Server id could not be saved; it will change on the next start', {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
  return id;
}

// ---------------------------------------------------------------------------
// The /server reply
// ---------------------------------------------------------------------------

/** Which interfaces are up. run.ts knows; the WebSocket server does not. */
export interface ServerInterfaces {
  telegram: boolean;
  slack: boolean;
  dashboard: { enabled: boolean; terminal: boolean };
}

export const NO_INTERFACES: Readonly<ServerInterfaces> = Object.freeze({
  telegram: false,
  slack: false,
  dashboard: Object.freeze({ enabled: false, terminal: false }),
});

/** What the daemon itself contributes. Names only. */
export interface DaemonServerFacts {
  /** DAEMON_VERSION. */
  version: string;
  provider: 'openai' | 'anthropic';
  model: string;
  /** ms since the epoch; absent while the daemon is not started. */
  startedAt?: number;
  /** Names of the MCP servers that are actually connected. */
  mcpServers: readonly string[];
}

export interface ServerInfoInputs {
  serverId: string;
  hostname: string;
  platform: string;
  arch: string;
  version: string;
  startedAt: number;
  now: number;
  daemon: DaemonServerFacts;
  agents: Readonly<AgentState>;
  interfaces: ServerInterfaces;
  plan: { plan: 'free' | 'pro' | 'team' | 'enterprise'; used: number; limit: number | null };
}

export interface ServerInfo {
  status: 'server_info';
  serverId: string;
  name: string;
  platform: string;
  arch: string;
  version: string;
  startedAt: string;
  uptimeSeconds: number;
  model: { provider: 'openai' | 'anthropic'; name: string };
  agents: { supervisor: string; machinePeer: string; monitor: string; mcpGuy: string };
  integrations: string[];
  slack: boolean;
  telegram: boolean;
  dashboard: { enabled: boolean; terminal: boolean };
  plan: { tier: 'free' | 'pro' | 'team' | 'enterprise'; used: number; limit: number | null };
}

export const SERVER_INFO_LIMITS = Object.freeze({
  name: 255,
  platform: 32,
  arch: 32,
  version: 32,
  model: 100,
  agent: 32,
  integration: 64,
  integrations: 50,
});

/**
 * Printable text only, trimmed and cut to `max` characters. Control characters
 * (below 32, and 127) are dropped: a hostname is operator-controlled, and a
 * stray newline or escape must not reach the app's layout.
 */
export function cleanText(value: unknown, max: number, fallback = 'unknown'): string {
  const text = typeof value === 'string' ? value : '';
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) continue;
    out += ch;
  }
  const trimmed = Array.from(out.trim()).slice(0, max).join('').trim();
  return trimmed === '' ? fallback : trimmed;
}

function flag(value: unknown): boolean {
  return value === true;
}

const TIERS = ['free', 'pro', 'team', 'enterprise'] as const;

/** The contract's `data`, exactly: these keys, these types, these caps. */
export function buildServerInfo(input: ServerInfoInputs): ServerInfo {
  const integrations: string[] = [];
  for (const raw of input.daemon.mcpServers) {
    if (integrations.length >= SERVER_INFO_LIMITS.integrations) break;
    const name = cleanText(raw, SERVER_INFO_LIMITS.integration, '');
    if (name !== '' && !integrations.includes(name)) integrations.push(name);
  }

  const tier = TIERS.includes(input.plan.plan) ? input.plan.plan : 'free';
  const used = Number.isFinite(input.plan.used) ? Math.max(0, Math.floor(input.plan.used)) : 0;
  // Pro, Team and Enterprise are unlimited whatever the summary says.
  const limit =
    tier !== 'free' || input.plan.limit === null || !Number.isFinite(input.plan.limit)
      ? null
      : Math.max(1, Math.floor(input.plan.limit));

  const agent = (value: unknown): string => cleanText(value, SERVER_INFO_LIMITS.agent, 'idle');
  const interfaces = input.interfaces;

  return {
    status: 'server_info',
    serverId: input.serverId,
    name: cleanText(input.hostname, SERVER_INFO_LIMITS.name),
    platform: cleanText(input.platform, SERVER_INFO_LIMITS.platform),
    arch: cleanText(input.arch, SERVER_INFO_LIMITS.arch),
    version: cleanText(input.version, SERVER_INFO_LIMITS.version),
    startedAt: new Date(input.startedAt).toISOString(),
    uptimeSeconds: Math.max(0, Math.floor((input.now - input.startedAt) / 1000)),
    model: {
      provider: input.daemon.provider === 'anthropic' ? 'anthropic' : 'openai',
      name: cleanText(input.daemon.model, SERVER_INFO_LIMITS.model),
    },
    agents: {
      supervisor: agent(input.agents.supervisor),
      machinePeer: agent(input.agents.machinePeer),
      monitor: agent(input.agents.monitor),
      mcpGuy: agent(input.agents.mcpGuy),
    },
    integrations,
    slack: flag(interfaces.slack),
    telegram: flag(interfaces.telegram),
    dashboard: {
      enabled: flag(interfaces.dashboard?.enabled),
      terminal: flag(interfaces.dashboard?.enabled) && flag(interfaces.dashboard?.terminal),
    },
    plan: { tier, used, limit },
  };
}
