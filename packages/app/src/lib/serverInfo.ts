import { isPlan, type Plan } from './billing';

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
  plan: { tier: Plan; used: number; limit: number | null };
}

export interface ServerInfoActions {
  serverInfo(): Promise<ServerInfo>;
}

/** Only a refusal from the daemon is safe to display verbatim. */
export class ServerInfoRequestError extends Error {}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function isTimestamp(value: unknown): value is string {
  if (!isText(value, 40) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/.test(value)) return false;
  // Date.parse can roll an invalid day into the next month.
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

/** Validate the complete /server payload, including nested key sets. */
export function parseServerInfo(data: unknown): ServerInfo | null {
  if (!exact(data, [
    'status', 'serverId', 'name', 'platform', 'arch', 'version', 'startedAt', 'uptimeSeconds',
    'model', 'agents', 'integrations', 'slack', 'telegram', 'dashboard', 'plan',
  ])) return null;
  const { status, serverId, name, platform, arch, version, startedAt, uptimeSeconds,
    model, agents, integrations, slack, telegram, dashboard, plan } = data;
  if (status !== 'server_info' || typeof serverId !== 'string' || !/^srv_[0-9a-f]{16}$/.test(serverId)) return null;
  if (!isText(name, 255) || !isText(platform, 32) || !isText(arch, 32) || !isText(version, 32)) return null;
  if (!isTimestamp(startedAt) || !isCount(uptimeSeconds)) return null;
  if (!exact(model, ['provider', 'name']) || !isText(model.name, 100) ||
      (model.provider !== 'openai' && model.provider !== 'anthropic')) return null;
  if (!exact(agents, ['supervisor', 'machinePeer', 'monitor', 'mcpGuy'])) return null;
  const { supervisor, machinePeer, monitor, mcpGuy } = agents;
  if (!isText(supervisor, 64) || !isText(machinePeer, 64) || !isText(monitor, 64) || !isText(mcpGuy, 64)) return null;
  if (!Array.isArray(integrations) || integrations.length > 50) return null;
  const names: string[] = [];
  for (const item of integrations) {
    if (!isText(item, 64)) return null;
    names.push(item);
  }
  if (typeof slack !== 'boolean' || typeof telegram !== 'boolean') return null;
  if (!exact(dashboard, ['enabled', 'terminal']) || typeof dashboard.enabled !== 'boolean' || typeof dashboard.terminal !== 'boolean') return null;
  if (!exact(plan, ['tier', 'used', 'limit'])) return null;
  const { tier, used, limit } = plan;
  if (!isPlan(tier) || (tier === 'enterprise' && limit !== null)) return null;
  if (!isCount(used) || !(limit === null || (isCount(limit) && limit >= 1))) return null;

  return {
    status, serverId, name, platform, arch, version, startedAt, uptimeSeconds,
    model: { provider: model.provider, name: model.name },
    agents: { supervisor, machinePeer, monitor, mcpGuy },
    integrations: names, slack, telegram,
    dashboard: { enabled: dashboard.enabled, terminal: dashboard.terminal },
    plan: { tier, used, limit },
  };
}

export function formatUptime(seconds: number): string {
  if (seconds < 60) return seconds + ' s';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' min';
  return Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min';
}

export function formatPlan({ used, limit }: ServerInfo['plan']): string {
  return limit === null ? 'Unlimited' : used + ' / ' + limit + ' commands this month';
}
