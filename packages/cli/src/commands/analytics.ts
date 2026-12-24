/**
 * `vigyl analytics [--days 30] [--json]` (Month 16, feature 56): MTTR,
 * self-heal success, approval latency, top failing services and per-person
 * counts, from this machine's audit log and incidents only. Read-only.
 *
 * A metric with fewer than 5 data points prints "not enough data". The
 * "estimated time saved" line appears only when analytics.minutes_per_heal
 * is set, and says it is that assumption times the counted heals.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  AuditLog,
  ConfigError,
  IncidentStore,
  MAX_ANALYTICS_DAYS,
  TeamManager,
  WebhookStore,
  analyticsJson,
  computeAnalytics,
  formatAnalytics,
  listDevices,
  loadConfig,
  ownerLabel,
  type VigylConfig,
} from '@vigylx/daemon';

export interface AnalyticsCommandOptions {
  loadConfig?: () => VigylConfig;
  /** Clock (tests). */
  now?: () => number;
  /** Where the report goes (tests). */
  write?: (text: string) => void;
}

const NL = String.fromCharCode(10);

function quiet<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

export function parseDays(value: string | undefined): number | undefined {
  if (value === undefined) return 30;
  if (!/^[0-9]+$/.test(value)) return undefined;
  const days = Number(value);
  return days >= 1 && days <= MAX_ANALYTICS_DAYS ? days : undefined;
}

export function analyticsReport(flags: { days?: string; json?: boolean } = {}, options: AnalyticsCommandOptions = {}): number {
  const days = parseDays(flags.days);
  if (days === undefined) {
    console.error(chalk.red('✗ --days is a whole number from 1 to ' + MAX_ANALYTICS_DAYS + '.'));
    return 1;
  }
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const workspaceRoot = config.workspace_root;
  const stateDir = path.join(workspaceRoot, '.vigyl');
  const devices = quiet(() => listDevices(workspaceRoot), []);
  const members = quiet(() => new TeamManager({ stateDir, seatLimit: () => null }).members(), []);
  const webhooks = quiet(() => new WebhookStore(workspaceRoot).list(), []);
  const result = computeAnalytics({
    audit: new AuditLog({ stateDir }).entries(),
    incidents: new IncidentStore({ stateDir }).list(),
    now: (options.now ?? Date.now)(),
    days,
    minutesPerHeal: config.analytics?.minutes_per_heal ?? 0,
    label: (owner) => ownerLabel(owner, { devices, members, webhooks }),
  });
  const write = options.write ?? ((text: string) => void process.stdout.write(text));
  write((flags.json === true ? JSON.stringify(analyticsJson(result), null, 2) : formatAnalytics(result)) + NL);
  return 0;
}
