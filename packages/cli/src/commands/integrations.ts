/**
 * `vigyl integrations` — each MCP server in vigyl.config.json: configured,
 * reachable, last success, last error (Month 11 foundation, guide 2.3).
 *
 * "Configured" means every `${NAME}` the entry's env refers to is set; only
 * the names are ever printed. Last success and last error are what the daemon
 * recorded in .vigyl/integrations.json. "Reachable" needs --check, which
 * starts each enabled server, lists its tools and stops it; without --check
 * nothing is started and nothing is written.
 */
import * as path from 'path';
import chalk from 'chalk';
import {
  ConfigError,
  IntegrationHealthStore,
  integrationsPath,
  loadConfig,
  missingEnvNames,
  probeMcpServer,
  referencedEnvNames,
  type IntegrationRecord,
  type McpServerConfig,
  type ProbeResult,
  type VigylConfig,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);

export interface IntegrationStatus {
  name: string;
  enabled: boolean;
  plugin: boolean;
  /** Part 3 feature 124: reached over Streamable HTTP. */
  remote: boolean;
  /** The env names the entry refers to. Never values. */
  envNames: string[];
  missing: string[];
  record: IntegrationRecord;
  /** Only with --check, and only for enabled servers. */
  probe?: ProbeResult;
}

export interface IntegrationsOptions {
  check?: boolean;
  json?: boolean;
  timeout?: string;
  loadConfig?: () => VigylConfig;
  env?: NodeJS.ProcessEnv;
  probe?: typeof probeMcpServer;
  now?: () => number;
}

/** "12s ago", "5m ago", "3h ago", "2d ago". */
export function ago(iso: string | undefined, now: number): string | undefined {
  if (iso === undefined) return undefined;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return undefined;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return seconds + 's ago';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
  return Math.floor(seconds / 86400) + 'd ago';
}

/** Did the last recorded call fail? */
export function failingNow(record: IntegrationRecord): boolean {
  if (!record.lastError) return false;
  return record.lastSuccess === undefined || Date.parse(record.lastError.at) > Date.parse(record.lastSuccess);
}

export function collectStatuses(config: VigylConfig, env: NodeJS.ProcessEnv): IntegrationStatus[] {
  const records = new IntegrationHealthStore(integrationsPath(config.workspace_root)).read();
  return (config.mcp_servers ?? []).map((server) => ({
    name: server.name,
    enabled: server.enabled !== false,
    plugin: server.plugin === true,
    remote: typeof server.url === 'string' && server.url !== '',
    envNames: referencedEnvNames(server),
    missing: missingEnvNames(server, env),
    record: records[server.name] ?? {},
  }));
}

function parseTimeout(raw: string | undefined): number | undefined | 'bad' {
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) return 'bad';
  return seconds * 1000;
}

function describe(status: IntegrationStatus, now: number): string {
  const parts: string[] = [];
  if (!status.enabled) parts.push(chalk.gray('disabled'));
  else if (status.missing.length > 0) parts.push(chalk.red('✗ missing ' + status.missing.join(', ')));
  else parts.push(chalk.green('✓ configured'));

  if (status.probe) {
    parts.push(
      status.probe.ok
        ? chalk.green('✓ reachable (' + status.probe.tools + ' tools, ' + status.probe.ms + ' ms)')
        : chalk.red('✗ unreachable: ' + status.probe.error),
    );
  }

  // Part 3 feature 121: the revision negotiated, from this probe or the daemon's last connection.
  const protocol = status.probe?.ok === true && status.probe.protocol !== undefined ? status.probe.protocol : status.record.protocol;
  if (protocol !== undefined) parts.push(chalk.gray('MCP ' + protocol.version + ' (' + protocol.transport + ')'));

  const ok = ago(status.record.lastSuccess, now);
  parts.push(ok ? chalk.gray('last ok ' + ok) : chalk.gray('no successful call yet'));
  const error = status.record.lastError;
  if (error) {
    const when = ago(error.at, now) ?? error.at;
    const colour = failingNow(status.record) ? chalk.yellow : chalk.gray;
    parts.push(colour('last error ' + when + ': ' + error.message));
  }
  return parts.join('   ');
}

export async function integrations(options: IntegrationsOptions = {}): Promise<number> {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const timeoutMs = parseTimeout(options.timeout);
  if (timeoutMs === 'bad') {
    console.error(chalk.red('✗ --timeout is whole seconds, 1 to 120.'));
    return 1;
  }

  const env = options.env ?? process.env;
  const statuses = collectStatuses(config, env);
  if (options.check === true) {
    const probe = options.probe ?? probeMcpServer;
    const servers = config.mcp_servers ?? [];
    await Promise.all(
      statuses.map(async (status, index) => {
        if (!status.enabled) return;
        const server = servers[index] as McpServerConfig;
        status.probe = await probe(server, {
          env,
          stateDir: path.join(config.workspace_root, '.vigyl'),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      }),
    );
  }

  const problems = statuses.filter((s) => s.enabled && (s.missing.length > 0 || (s.probe !== undefined && !s.probe.ok)));

  if (options.json === true) {
    console.log(JSON.stringify(statuses, null, 2));
    return problems.length > 0 ? 1 : 0;
  }

  if (statuses.length === 0) {
    console.log('No MCP servers in vigyl.config.json. See docs/CONFIGURATION.md, "Cloud MCP servers".');
    return 0;
  }

  const now = (options.now ?? Date.now)();
  const width = Math.max(...statuses.map((s) => s.name.length + (s.plugin || s.remote ? 9 : 0)), 8) + 2;
  console.log('');
  for (const status of statuses) {
    const label = status.name + (status.plugin ? ' (plugin)' : status.remote ? ' (remote)' : '');
    console.log('  ' + label.padEnd(width) + describe(status, now));
  }
  console.log('');
  if (options.check !== true) console.log(chalk.gray('  Add --check to start each server and list its tools.' + NL));
  return problems.length > 0 ? 1 : 0;
}

export interface DoctorIntegrationsOutcome {
  status: 'pass' | 'warn';
  detail: string;
  fix?: string[];
}

/** Doctor's read-only view: config and recorded state only, nothing started. */
export function integrationsDoctorOutcome(config: VigylConfig, env: NodeJS.ProcessEnv = process.env): DoctorIntegrationsOutcome {
  const statuses = collectStatuses(config, env).filter((s) => s.enabled);
  if (statuses.length === 0) return { status: 'pass', detail: 'No MCP servers enabled' };
  const issues: string[] = [];
  for (const s of statuses) {
    if (s.missing.length > 0) issues.push(s.name + ': missing ' + s.missing.join(', '));
    else if (failingNow(s.record)) issues.push(s.name + ': last call failed');
  }
  if (issues.length === 0) return { status: 'pass', detail: statuses.length + ' MCP server(s) configured' };
  return { status: 'warn', detail: issues.join('; '), fix: ['vigyl integrations --check'] };
}
