/**
 * `vigyl incident ...` and `vigyl status-page build` (Month 13): the same
 * incident store the daemon's /incident command uses, in
 * <workspace>/.vigyl/incidents.
 *
 *   list | show | open | status | resolve   the store
 *   timeline <id>                           every source merged, oldest first
 *   postmortem <id>                         a Markdown draft; --offline skips the model
 *   similar "<text>"                        BM25 over resolved incidents, on this machine
 *   update <id> <phase>                     a status-update draft; --send asks before posting
 *
 * Sending a status update from here prints the exact text and asks y/N in
 * the terminal; with no terminal to ask in, nothing is sent.
 */
import * as path from 'node:path';
import * as readline from 'node:readline';
import chalk from 'chalk';
import {
  ConfigError,
  IncidentError,
  IncidentService,
  LOG_DIR,
  createProvider,
  formatIncident,
  formatIncidentLine,
  formatMatches,
  formatTimeline,
  isIncidentSeverity,
  isIncidentStatus,
  isServiceName,
  loadConfig,
  resolveLlm,
  type IncidentSeverity,
  type StatusUpdatePoster,
  type VigylConfig,
} from '@vigylx/daemon';

export interface IncidentCommandOptions {
  loadConfig?: () => VigylConfig;
  /** Tests: no model is created unless this returns one. */
  llm?: (config: VigylConfig) => ConstructorParameters<typeof IncidentService>[0]['llm'];
  /** Tests answer the send prompt. */
  confirm?: (question: string) => Promise<boolean>;
  poster?: StatusUpdatePoster;
}

const NL = String.fromCharCode(10);
const ACTOR = 'terminal';

function fail(message: string): number {
  console.error(chalk.red('✗ ' + message));
  return 1;
}

function open(options: IncidentCommandOptions, withModel: boolean): { service: IncidentService; config: VigylConfig } | string {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    return err instanceof ConfigError ? err.message : String(err);
  }
  const make = options.llm ?? ((c: VigylConfig) => createProvider(resolveLlm(c)));
  const llm = withModel ? make(config) : undefined;
  const service = new IncidentService({
    workspaceRoot: config.workspace_root,
    incidents: config.incidents,
    statusPage: config.status_page,
    privateSource: { monitor: config.monitor, mcp_servers: config.mcp_servers },
    ...(llm === undefined ? {} : { llm }),
    historyFile: path.join(path.dirname(LOG_DIR), 'history.json'),
    ...(options.poster === undefined ? {} : { poster: options.poster }),
  });
  return { service, config };
}

async function guarded(run: () => Promise<number> | number): Promise<number> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof IncidentError) return fail(err.message);
    throw err;
  }
}

export async function incidentList(options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  const incidents = opened.service.list();
  if (incidents.length === 0) {
    console.log(chalk.gray('No incidents yet (' + opened.service.store.dir + ').'));
    return 0;
  }
  for (const incident of incidents) console.log(formatIncidentLine(incident));
  return 0;
}

export async function incidentShow(id: string, options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  return guarded(() => {
    const incident = opened.service.get(id.toLowerCase());
    if (incident === undefined) return fail('No incident ' + id + '.');
    console.log(formatIncident(incident));
    return 0;
  });
}

export async function incidentOpen(
  title: string,
  flags: { severity?: string; service?: string; publicTitle?: string },
  options: IncidentCommandOptions = {},
): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  let severity: IncidentSeverity | undefined;
  if (flags.severity !== undefined) {
    const upper = flags.severity.toUpperCase();
    if (!isIncidentSeverity(upper)) return fail('--severity is SEV1, SEV2, SEV3 or SEV4.');
    severity = upper;
  }
  if (flags.service !== undefined && !isServiceName(flags.service)) return fail('--service is letters, digits, dot, dash or underscore.');
  return guarded(() => {
    const incident = opened.service.open({
      title,
      owner: ACTOR,
      ...(severity === undefined ? {} : { severity }),
      ...(flags.service === undefined ? {} : { service: flags.service }),
      ...(flags.publicTitle === undefined ? {} : { publicTitle: flags.publicTitle }),
    });
    console.log(chalk.green('✓ Opened ' + incident.id));
    console.log(formatIncident(incident));
    return 0;
  });
}

export async function incidentStatus(id: string, status: string, note: string | undefined, options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  const value = status.toLowerCase();
  if (!isIncidentStatus(value)) return fail('The status is investigating, identified, monitoring or resolved.');
  return guarded(async () => {
    const incident = await opened.service.setStatus(id.toLowerCase(), value, ACTOR, note);
    console.log(chalk.green('✓ ' + incident.id + ' is ' + incident.status));
    return 0;
  });
}

export async function incidentResolve(
  id: string,
  flags: { cause?: string; fix?: string; symptoms?: string; note?: string },
  options: IncidentCommandOptions = {},
): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  return guarded(async () => {
    const key = id.toLowerCase();
    if (flags.cause !== undefined || flags.fix !== undefined || flags.symptoms !== undefined) {
      await opened.service.setDetails(
        key,
        {
          ...(flags.cause === undefined ? {} : { rootCause: flags.cause }),
          ...(flags.fix === undefined ? {} : { fix: flags.fix }),
          ...(flags.symptoms === undefined ? {} : { symptoms: flags.symptoms }),
        },
        ACTOR,
      );
    }
    const incident = await opened.service.setStatus(key, 'resolved', ACTOR, flags.note);
    console.log(chalk.green('✓ Resolved ' + incident.id + ' and added it to incident memory'));
    return 0;
  });
}

export async function incidentTimeline(id: string, options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  return guarded(() => {
    console.log(formatTimeline(opened.service.timeline(id.toLowerCase())));
    return 0;
  });
}

export async function incidentPostmortem(id: string, flags: { offline?: boolean; out?: string }, options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, flags.offline !== true);
  if (typeof opened === 'string') return fail(opened);
  return guarded(async () => {
    const result = await opened.service.postmortem(id.toLowerCase(), {
      useModel: flags.offline !== true,
      ...(flags.out === undefined ? {} : { out: path.resolve(flags.out) }),
    });
    console.log(chalk.green('✓ Wrote ' + result.file));
    console.log(
      result.drafted
        ? chalk.yellow('  Model-written sentences are marked [draft]. Lessons learned is left for the team.')
        : chalk.gray('  ' + (result.note ?? 'no model used') + ': the narrative parts are left for the team.'),
    );
    return 0;
  });
}

export async function incidentSimilar(text: string, options: IncidentCommandOptions = {}): Promise<number> {
  // A model is made only when embeddings are switched on; otherwise BM25, offline.
  let embeddings = false;
  try {
    embeddings = (options.loadConfig ?? loadConfig)().incidents.memory.embeddings;
  } catch {
    // open() reports it.
  }
  const opened = open(options, embeddings);
  if (typeof opened === 'string') return fail(opened);
  if (text.trim() === '') return fail('Say what you are seeing: vigyl incident similar "connection resets on checkout"');
  console.log(formatMatches(await opened.service.similar(text)));
  return 0;
}

function terminalConfirm(question: string): Promise<boolean> {
  if (process.stdin.isTTY !== true) return Promise.resolve(false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question + ' [y/N] ', (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes');
    });
  });
}

export async function incidentUpdate(
  id: string,
  phase: string,
  flags: { polish?: boolean; send?: string },
  options: IncidentCommandOptions = {},
): Promise<number> {
  const value = phase.toLowerCase();
  if (!isIncidentStatus(value)) return fail('The phase is investigating, identified, monitoring or resolved.');
  if (flags.send !== undefined && flags.send !== 'slack' && flags.send !== 'webhook') return fail('--send is slack or webhook.');
  const opened = open(options, flags.polish === true);
  if (typeof opened === 'string') return fail(opened);
  return guarded(async () => {
    const draft = await opened.service.draft(id.toLowerCase(), value, flags.polish === true);
    if (draft.label !== undefined) console.log(chalk.yellow(draft.label));
    console.log(draft.text);
    const target = flags.send as 'slack' | 'webhook' | undefined;
    if (target === undefined) return 0;
    if (!opened.service.sender.configured(target)) {
      return fail(target === 'slack' ? 'Set VIGYL_STATUS_SLACK_WEBHOOK_URL in .env first.' : 'Set VIGYL_STATUS_WEBHOOK_URL in .env first.');
    }
    const ask = options.confirm ?? terminalConfirm;
    const yes = await ask(NL + 'Post exactly this to ' + target + '?');
    if (!yes) {
      console.log(chalk.gray('Not sent.' + (process.stdin.isTTY === true || options.confirm !== undefined ? '' : ' (No terminal to ask in.)')));
      return 1;
    }
    const outcome = await opened.service.sender.sendConfirmed({ incidentId: draft.incidentId, phase: value, target, text: draft.text }, ACTOR);
    if (!outcome.ok) return fail(outcome.reason);
    console.log(chalk.green('✓ Sent the ' + value + ' update to ' + target));
    return 0;
  });
}

export async function statusPageBuild(options: IncidentCommandOptions = {}): Promise<number> {
  const opened = open(options, false);
  if (typeof opened === 'string') return fail(opened);
  if (opened.config.status_page.services.length === 0) {
    console.log(chalk.yellow('! No public services in status_page.services: the page will list none. See docs/STATUS-PAGE.md.'));
  }
  const { dir, data, badgesDir } = opened.service.buildStatusPage();
  console.log(chalk.green('✓ Wrote ' + path.join(dir, 'index.html') + ' and status.json'));
  console.log(chalk.gray('  Badges and a README snippet: ' + badgesDir + ' (docs/BADGES.md)'));
  console.log(chalk.gray('  ' + data.services.length + ' services, ' + data.incidents.length + ' incidents, uptime from ' + data.uptimeSource + '.'));
  return 0;
}
