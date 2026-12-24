/**
 * `vigyl fleet` — Raspberry Pi and IoT fleets on top of clusters (part 2
 * feature 115).
 *
 * A fleet is a cluster (`vigyl cluster create/add`) whose members can carry
 * tags. `status` asks every member's GET /v1/status with its own key,
 * retrying flaky links with backoff, and remembers who was last seen when.
 * `updates` asks each member for an `apt-get -s upgrade` dry run (read only,
 * retried like status). `upgrade` sends the real upgrade once per member:
 * every member decides on its own phone or Telegram, because an API key
 * never approves anything. Nothing here can approve.
 */
import chalk from 'chalk';
import {
  APT_DRY_RUN_REQUEST,
  APT_UPGRADE_REQUEST,
  ClusterStore,
  DEFAULT_HEALTH_ATTEMPTS,
  FleetStore,
  MAX_HEALTH_ATTEMPTS,
  backoffDelay,
  cleanLine,
  defaultClusterDir,
  fleetHealth,
  fleetSummary,
  parseAptSimulation,
  type Cluster,
  type ClusterMember,
  type FleetMemberRecord,
  type MemberHealth,
  type UpdateCheck,
} from '@vigylx/daemon';
import { redactKeys, runCluster, type MemberResult } from './cluster';

const DIGITS = new RegExp('^[0-9]{1,3}$');
export const FLEET_COMMAND_TIMEOUT_MS = 10 * 60_000;
/** Lines of member output kept for parsing apt-get. */
const APT_OUTPUT_LINES = 400;

export interface FleetCommandOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  pollIntervalMs?: number;
}

export interface FleetFlags {
  tag?: string;
  json?: boolean;
  attempts?: string;
}

function dirOf(options: FleetCommandOptions): string {
  return options.dir ?? defaultClusterDir();
}

function fail(err: unknown): number {
  const message = err instanceof Error ? err.message : String(err);
  console.error(chalk.red('✗ ' + redactKeys(message, [])));
  return 1;
}

function load(name: string, options: FleetCommandOptions): Cluster {
  const cluster = new ClusterStore(dirOf(options)).get(name);
  if (cluster === undefined) throw new Error('No cluster named ' + name + '. A fleet is a cluster: vigyl cluster create ' + name);
  if (cluster.members.length === 0) throw new Error(cluster.name + ' has no members. Add one: vigyl cluster add ' + cluster.name + ' <member> <url> --key-env <VAR>');
  return cluster;
}

function selected(cluster: Cluster, tag: string | undefined, options: FleetCommandOptions): ClusterMember[] {
  const members = new FleetStore(dirOf(options)).select(cluster, tag);
  if (members.length === 0) throw new Error('No member of ' + cluster.name + ' has the tag ' + tag + '. Tag one: vigyl fleet tag ' + cluster.name + ' <member> ' + tag);
  return members;
}

function attemptsFrom(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_HEALTH_ATTEMPTS;
  const text = raw.trim();
  const value = DIGITS.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_HEALTH_ATTEMPTS) throw new Error('--attempts is a whole number, 1 to ' + MAX_HEALTH_ATTEMPTS + '.');
  return value;
}

function keysOf(members: readonly ClusterMember[], env: NodeJS.ProcessEnv): string[] {
  return members.map((m) => env[m.key_env]).filter((k): k is string => typeof k === 'string' && k !== '');
}

/** "3 min ago", "2 h ago", "4 d ago". */
export function ago(then: number | undefined, now: number): string {
  if (then === undefined) return 'never';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return seconds + ' s ago';
  if (seconds < 3600) return Math.round(seconds / 60) + ' min ago';
  if (seconds < 86_400) return Math.round(seconds / 3600) + ' h ago';
  return Math.round(seconds / 86_400) + ' d ago';
}

// ---------------------------------------------------------------------------
// Tags

export function fleetTag(cluster: string, member: string, tags: string[], options: FleetCommandOptions = {}): number {
  try {
    const after = new FleetStore(dirOf(options)).tag(load(cluster, options), member, tags.map((t) => t.trim().toLowerCase()));
    console.log(chalk.green('✓ ' + member + ' tags: ' + (after.length === 0 ? '(none)' : after.join(', '))));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function fleetUntag(cluster: string, member: string, tags: string[], options: FleetCommandOptions = {}): number {
  try {
    const after = new FleetStore(dirOf(options)).untag(load(cluster, options), member, tags.map((t) => t.trim().toLowerCase()));
    console.log(chalk.green('✓ ' + member + ' tags: ' + (after.length === 0 ? '(none)' : after.join(', '))));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// Status (network) and show (stored)

function healthLine(result: MemberHealth, record: FleetMemberRecord, now: number): string {
  const head = '  ' + chalk.white(result.member) + '  ';
  if (result.state === 'online') {
    const s = result.status ?? {};
    const facts = [s.version === undefined ? '' : 'v' + s.version, s.busy ? 'busy' : '', s.pendingApprovals ? s.pendingApprovals + ' approval(s) waiting' : '']
      .filter((x) => x !== '').join(', ');
    return head + chalk.green('online') + (result.attempts > 1 ? chalk.yellow('  after ' + result.attempts + ' tries') : '') + (facts ? chalk.gray('  ' + facts) : '');
  }
  if (result.state === 'offline') {
    return head + chalk.red('offline') + chalk.gray('  last seen ' + ago(record.lastSeen, now) + ', ' + record.failures + ' check(s) in a row  ' + (result.message ?? ''));
  }
  return head + chalk.red('error') + chalk.gray('  ' + (result.message ?? ''));
}

export async function fleetStatus(name: string, flags: FleetFlags, options: FleetCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  try {
    const cluster = load(name, options);
    const members = selected(cluster, flags.tag, options);
    const attempts = attemptsFrom(flags.attempts);
    const results = await fleetHealth(members, {
      env, attempts, now,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.random ? { random: options.random } : {}),
    });
    const store = new FleetStore(dirOf(options));
    store.recordHealth(cluster.name, results);
    const records = store.records(cluster.name);
    const summary = fleetSummary(results);
    const keys = keysOf(members, env);
    if (flags.json === true) {
      const members = results.map((r) => ({ ...r, lastSeen: records[r.member.toLowerCase()]?.lastSeen, failures: records[r.member.toLowerCase()]?.failures }));
      console.log(redactKeys(JSON.stringify({ cluster: cluster.name, tag: flags.tag, summary, members }, null, 2), keys));
    } else {
      console.log(chalk.white('Fleet ' + cluster.name + (flags.tag ? ' [' + flags.tag + ']' : '') + ': ' + summary.total + ' member(s)'));
      for (const result of results) console.log(redactKeys(healthLine(result, records[result.member.toLowerCase()] ?? { tags: [], state: 'unknown', failures: 0 }, now()), keys));
      const line = summary.online + ' online / ' + summary.offline + ' offline / ' + summary.error + ' error';
      console.log((summary.online === summary.total ? chalk.green(line) : chalk.red(line)) +
        chalk.gray('  versions: ' + (Object.entries(summary.versions).map(([v, n]) => v + ' x' + n).join(', ') || 'unknown')));
    }
    return summary.online === summary.total ? 0 : 1;
  } catch (err) {
    return fail(err);
  }
}

export function fleetShow(name: string, flags: FleetFlags, options: FleetCommandOptions = {}): number {
  const now = (options.now ?? Date.now)();
  try {
    const cluster = load(name, options);
    const members = flags.tag === undefined ? cluster.members : selected(cluster, flags.tag, options);
    const records = new FleetStore(dirOf(options)).records(cluster.name);
    if (flags.json === true) {
      console.log(JSON.stringify({ cluster: cluster.name, members: members.map((m) => ({ member: m.name, url: m.url, ...(records[m.name.toLowerCase()] ?? { tags: [], state: 'unknown', failures: 0 }) })) }, null, 2));
      return 0;
    }
    console.log(chalk.white('Fleet ' + cluster.name) + chalk.gray('  (stored results; run vigyl fleet status ' + cluster.name + ' to check now)'));
    for (const m of members) {
      const r = records[m.name.toLowerCase()] ?? { tags: [], state: 'unknown' as const, failures: 0 };
      const state = r.state === 'online' ? chalk.green('online') : r.state === 'unknown' ? chalk.gray('unknown') : chalk.red(r.state);
      const updates = r.updates === undefined ? '' : r.updates.upgradable !== undefined ? ', ' + r.updates.upgradable + ' update(s) ' + ago(r.updates.checkedAt, now) : ', updates: ' + r.updates.state;
      console.log('  ' + chalk.white(m.name) + '  ' + state + chalk.gray('  seen ' + ago(r.lastSeen, now) + updates + (r.tags.length ? '  [' + r.tags.join(', ') + ']' : '')));
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// OS updates

function updateCheck(result: MemberResult, at: number): UpdateCheck {
  switch (result.state) {
    case 'completed': {
      if (result.output === undefined) {
        return { checkedAt: at, state: 'no_output', message: result.outputOmitted ? 'output omitted: the key has no commands:read scope' : 'no output' };
      }
      const sim = parseAptSimulation(result.output);
      if (sim.upgradable === undefined) return { checkedAt: at, state: 'failed', message: 'apt-get printed no summary (not a Debian-based system?)' };
      return { checkedAt: at, state: 'ok', upgradable: sim.upgradable, packages: sim.packages };
    }
    case 'approval_required':
    case 'running':
      return { checkedAt: at, state: 'waiting', message: result.message ?? result.state };
    case 'unreachable':
      return { checkedAt: at, state: 'unreachable', message: result.message ?? 'unreachable' };
    default:
      return { checkedAt: at, state: 'failed', message: cleanLine(result.message ?? result.state) ?? result.state };
  }
}

/** Run the request on the members; members that could not be reached are retried with backoff when `retry` is set. */
async function runWithRetries(cluster: Cluster, members: ClusterMember[], request: string, attempts: number, options: FleetCommandOptions): Promise<MemberResult[]> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const byName = new Map<string, MemberResult>();
  let pending = members;
  for (let attempt = 1; attempt <= attempts && pending.length > 0; attempt++) {
    if (attempt > 1) await sleep(backoffDelay(attempt - 1, 1000, 8000, options.random));
    const results = await runCluster({ name: cluster.name, members: pending }, request, { parallel: 4, timeoutMs: FLEET_COMMAND_TIMEOUT_MS, outputLines: APT_OUTPUT_LINES }, {
      ...(options.env ? { env: options.env } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
    });
    for (const result of results) byName.set(result.member, result);
    pending = pending.filter((m) => byName.get(m.name)?.state === 'unreachable');
  }
  return members.map((m) => byName.get(m.name)!);
}

export async function fleetUpdates(name: string, flags: FleetFlags, options: FleetCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  try {
    const cluster = load(name, options);
    const members = selected(cluster, flags.tag, options);
    const attempts = attemptsFrom(flags.attempts);
    const results = await runWithRetries(cluster, members, APT_DRY_RUN_REQUEST, attempts, options);
    const store = new FleetStore(dirOf(options));
    const checks = results.map((result) => ({ member: result.member, check: updateCheck(result, now()) }));
    for (const { member, check } of checks) store.recordUpdates(cluster.name, member, check);
    const keys = keysOf(members, env);
    if (flags.json === true) {
      console.log(redactKeys(JSON.stringify({ cluster: cluster.name, tag: flags.tag, request: APT_DRY_RUN_REQUEST, members: checks }, null, 2), keys));
    } else {
      console.log(chalk.white('Update check on ' + cluster.name + (flags.tag ? ' [' + flags.tag + ']' : '') + ' (' + APT_DRY_RUN_REQUEST + ', a dry run)'));
      for (const { member, check } of checks) {
        const text = check.state === 'ok'
          ? (check.upgradable === 0 ? chalk.green('up to date') : chalk.yellow(check.upgradable + ' package(s) to upgrade') + chalk.gray('  ' + (check.packages ?? []).slice(0, 8).join(', ')))
          : chalk.red(check.state) + chalk.gray('  ' + (check.message ?? ''));
        console.log(redactKeys('  ' + chalk.white(member) + '  ' + text, keys));
      }
      const pendingUpgrades = checks.filter((c) => (c.check.upgradable ?? 0) > 0).length;
      if (pendingUpgrades > 0) console.log(chalk.gray('  To upgrade, run: vigyl fleet upgrade ' + cluster.name + (flags.tag ? ' --tag ' + flags.tag : ' --all') + '  (each member approves its own)'));
    }
    return checks.every((c) => c.check.state === 'ok') ? 0 : 1;
  } catch (err) {
    return fail(err);
  }
}

export async function fleetUpgrade(name: string, flags: FleetFlags & { all?: boolean }, options: FleetCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  try {
    if (flags.tag === undefined && flags.all !== true) throw new Error('Give --tag <tag> to upgrade one group, or --all for every member.');
    const cluster = load(name, options);
    const members = selected(cluster, flags.tag, options);
    // Sent once: an upgrade is not retried, so a request that did arrive is never sent twice.
    const results = await runWithRetries(cluster, members, APT_UPGRADE_REQUEST, 1, options);
    const keys = keysOf(members, env);
    if (flags.json === true) {
      console.log(redactKeys(JSON.stringify({ cluster: cluster.name, tag: flags.tag, results }, null, 2), keys));
    } else {
      console.log(chalk.white('Upgrade sent to ' + members.length + ' member(s) of ' + cluster.name + (flags.tag ? ' [' + flags.tag + ']' : '')));
      for (const r of results) {
        const text = r.state === 'approval_required' ? chalk.yellow("waiting for approval on that member's phone or Telegram")
          : r.state === 'completed' ? chalk.green('completed') : chalk.red(r.state) + chalk.gray('  ' + (r.message ?? ''));
        console.log(redactKeys('  ' + chalk.white(r.member) + '  ' + text, keys));
      }
      console.log(chalk.gray('  vigyl fleet cannot approve. Unreachable members were not retried; run the command again for them when they are back.'));
    }
    return results.every((r) => r.ok) ? 0 : results.some((r) => r.waiting) && results.every((r) => r.ok || r.waiting) ? 2 : 1;
  } catch (err) {
    return fail(err);
  }
}
