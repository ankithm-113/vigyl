/**
 * `vigyl slo` and `vigyl scorecard [incident id]` (part 2, features 94 and
 * 96). Read-only, from this machine's .vigyl folder.
 *
 * An uptime SLI is worked out here from the recorded probe samples. A
 * Prometheus SLI needs the running daemon's MCP hub, so its numbers come from
 * the daemon's last evaluation (.vigyl/slo/status.json), with its time.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  IncidentStore,
  SloConfigSchema,
  evaluateSlos,
  formatScorecard,
  formatSloReport,
  formatTrends,
  loadConfig,
  loadSlos,
  readFollowUps,
  readSloStatusCache,
  scorecard,
  scorecardsFrom,
  type SloStatus,
  type VigylConfig,
} from '@vigylx/daemon';

export interface TeamCommandOptions {
  loadConfig?: () => VigylConfig;
  now?: () => Date;
  write?: (text: string) => void;
}

const NL = String.fromCharCode(10);
const INCIDENT_ID = new RegExp('^inc-[0-9]{8}-[0-9a-f]{6}$');

function stateDirOf(options: TeamCommandOptions): string | undefined {
  try {
    return path.join((options.loadConfig ?? loadConfig)().workspace_root, '.vigyl');
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

export async function sloReport(flags: { json?: boolean } = {}, options: TeamCommandOptions = {}): Promise<number> {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const load = loadSlos(stateDir);
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ .vigyl/slos.json: ' + load.errors.join('; ')));
    return 1;
  }
  const { statuses } = await evaluateSlos({ stateDir, settings: config.slo ?? SloConfigSchema.parse({}), ...(options.now ? { now: options.now } : {}) });
  // Prometheus SLIs: the daemon's last reading when it has one.
  const cached = new Map(readSloStatusCache(stateDir).map((status) => [status.service + ' ' + status.source, status]));
  const merged: SloStatus[] = statuses.map((status) => {
    if (status.source !== 'prometheus') return status;
    const fromDaemon = cached.get(status.service + ' prometheus');
    if (fromDaemon === undefined || fromDaemon.budgetRemaining === undefined) {
      return { ...status, notes: ['not evaluated here: a Prometheus SLI is read by the running daemon (start it, then ask /slo)'] };
    }
    return { ...fromDaemon, notes: [...fromDaemon.notes, 'from the running daemon at ' + fromDaemon.evaluatedAt] };
  });
  const write = options.write ?? ((text: string) => void process.stdout.write(text));
  write((flags.json === true ? JSON.stringify({ slos: merged }, null, 2) : formatSloReport(merged)) + NL);
  return 0;
}

export function scorecardReport(id: string | undefined, flags: { json?: boolean } = {}, options: TeamCommandOptions = {}): number {
  const stateDir = stateDirOf(options);
  if (stateDir === undefined) return 1;
  const incidents = new IncidentStore({ stateDir });
  const write = options.write ?? ((text: string) => void process.stdout.write(text));
  if (id === undefined) {
    const { trends } = scorecardsFrom(stateDir, incidents.list(), (options.now ?? (() => new Date()))().getTime());
    write((flags.json === true ? JSON.stringify(trends, null, 2) : formatTrends(trends)) + NL);
    return 0;
  }
  if (!INCIDENT_ID.test(id)) {
    console.error(chalk.red('✗ Not an incident id. Try: vigyl incident list'));
    return 1;
  }
  const incident = incidents.get(id);
  if (incident === undefined) {
    console.error(chalk.red('✗ No incident ' + id + '.'));
    return 1;
  }
  const followUps = readFollowUps(stateDir, id);
  const card = scorecard(incident, followUps === undefined ? {} : { followUps });
  write((flags.json === true ? JSON.stringify(card, null, 2) : formatScorecard(card)) + NL);
  return 0;
}
