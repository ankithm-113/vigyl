#!/usr/bin/env node
import { Command } from 'commander';
import chalk from 'chalk';
import { VERSION, loadDotenv } from '@vigylx/daemon';
import { deviceAdd, deviceList, deviceRevoke } from './commands/device';
import { doctor } from './commands/doctor';
import { init } from './commands/init';
import { start } from './commands/start';
import { status } from './commands/status';
import { slmDownload, slmStatus } from './commands/slm';
import { stop } from './commands/stop';
import { followLog, logFilePath, readLogTail } from './service';

// Before anything else: `vigyl init` needs credentials from .env, and it
// runs before any config file exists for loadConfig() to read.
loadDotenv();

const program = new Command();

program
  .name('vigyl')
  .description('Vigyl — your infrastructure, in your pocket.')
  .version(VERSION);

/** Commander does not await actions, so set the exit code rather than return it. */
function finish(code: number): void {
  process.exitCode = code;
}

/**
 * For commands that start a pty (doctor runs a command through node-pty): on a Windows host with no console
 * node-pty leaves its pipes open after the command has exited, so the CLI would never return (seen on GitHub's
 * windows-latest runners). Exit explicitly once stdout and stderr have flushed.
 */
function finishAndExit(code: number): void {
  process.exitCode = code;
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code));
  });
}

program
  .command('init')
  .description('Interactive setup: validates your credentials, then writes vigyl.config.json')
  .option(
    '--non-interactive',
    'read ANTHROPIC_API_KEY and TELEGRAM_BOT_TOKEN from the environment instead of prompting',
  )
  .action(async (options: { nonInteractive?: boolean }) => {
    finish(await init(options));
  });

program
  .command('doctor')
  .description('Check everything Vigyl needs, including live credential checks')
  .option('--offline', 'skip the checks that need the network or cost tokens')
  .option('--pty', 'only run a command through node-pty (no config needed); exit 0 or 1')
  .option('--edge', 'only the edge checks: arch, memory, a local OpenAI-compatible server, no cloud model calls (docs/EDGE.md)')
  .action(async (options: { offline?: boolean; pty?: boolean; edge?: boolean }) => {
    finishAndExit(await doctor(options));
  });

program
  .command('start')
  .description('Start the Vigyl daemon in the background')
  .option('-f, --foreground', 'run in this terminal instead of detaching')
  .option('--skip-checks', 'skip the live credential checks')
  .action(async (options: { foreground?: boolean; skipChecks?: boolean }) => {
    finish(await start(options));
  });

program
  .command('stop')
  .description('Stop the running daemon')
  .action(async () => {
    finish(await stop());
  });

program
  .command('status')
  .description('Show whether the daemon is running')
  .action(() => {
    finish(status());
  });

const logsCommand = program
  .command('logs')
  .description('Show recent daemon log lines (or: vigyl logs search "<question>")')
  .option('-n, --tail <lines>', 'how many lines to show', '50')
  .option('-f, --follow', 'keep printing new lines until Ctrl+C')
  .action((options: { tail: string; follow?: boolean }) => {
    const requested = Number.parseInt(options.tail, 10);
    const count = Number.isInteger(requested) && requested > 0 ? requested : 50;
    const lines = readLogTail(count);

    if (lines.length === 0 && options.follow !== true) {
      console.log(chalk.gray(`No log entries yet (${logFilePath()}).`));
      return;
    }
    for (const line of lines) console.log(line);

    if (options.follow !== true) return;

    // Polled in-process rather than `tail -f`: the build guide shells out to
    // it, which does not exist on Windows.
    console.log(chalk.gray(`-- following ${logFilePath()} (Ctrl+C to stop) --`));
    const stop = followLog((line) => console.log(line));
    const finish = (): void => {
      stop();
      process.exit(0);
    };
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
  });

// Part 2 (features 73-78): built-in server health. Read-only; `ports baseline` writes only its file.
logsCommand
  .command('search <question...>')
  .description('Find log lines by asking in plain words, e.g. "500 errors from checkout in the last hour"')
  .option('--json', 'print the query and matches as JSON')
  .action(async (question: string[], options: { json?: boolean }) => {
    const { logsSearch } = await import('./commands/builtin-health');
    finish(await logsSearch(question.join(' '), options));
  });

program
  .command('health')
  .description('One view of CPU, memory, disk per mount, load, network and the top processes')
  .option('--json', 'print the snapshot as JSON')
  .action(async (options: { json?: boolean }) => {
    const { health } = await import('./commands/builtin-health');
    finish(await health(options));
  });

program
  .command('uptime')
  .description('Response-time p50/p95, up % for 24h and 7d, and certificates of monitor.services')
  .option('--json', 'print the summaries as JSON')
  .action(async (options: { json?: boolean }) => {
    const { uptime } = await import('./commands/builtin-health');
    finish(await uptime(options));
  });

const portsCommand = program
  .command('ports')
  .description('What listens on which TCP port, with listeners not in the baseline flagged')
  .option('--json', 'print the listeners as JSON')
  .action(async (options: { json?: boolean }) => {
    const { ports } = await import('./commands/builtin-health');
    finish(await ports(options));
  });

portsCommand
  .command('baseline')
  .description('Approve what listens now as the baseline (.vigyl/ports-baseline.json)')
  .option('--json', 'print the baseline as JSON')
  .action(async (options: { json?: boolean }) => {
    const { portsBaseline } = await import('./commands/builtin-health');
    finish(await portsBaseline(options));
  });

// Part 2 (98-100): bans and drift, on this machine.
const bansCommand = program.command('bans').description('Addresses banned by Vigyl (proposed by the login watcher, approved in the app)');
bansCommand
  .command('list')
  .description('The ban list, with when each ban expires')
  .option('--json', 'print the bans as JSON')
  .action(async (options: { json?: boolean }) => {
    const { bansList } = await import('./commands/security');
    finish(await bansList(options));
  });
bansCommand
  .command('remove <ip>')
  .description('Lift a ban now')
  .action(async (ip: string) => {
    const { bansRemove } = await import('./commands/security');
    finish(await bansRemove(ip));
  });

const driftCommand = program.command('drift').description('Config files compared with git, and the firewall snapshot');
driftCommand
  .command('add <path>')
  .description('Watch a live config file against a file in a local git clone (Vigyl never clones)')
  .requiredOption('--repo <repo>', 'a git URL (with --clone) or a local clone')
  .requiredOption('--ref <ref>', 'the branch, tag or commit')
  .requiredOption('--file <file>', 'the path of the file inside the repository')
  .option('--clone <dir>', 'the local clone of --repo, when --repo is a URL')
  .option('--json', 'print the entry as JSON')
  .action(async (live: string, options: { repo: string; ref: string; file: string; clone?: string; json?: boolean }) => {
    const { driftAdd } = await import('./commands/security');
    finish(await driftAdd(live, options));
  });
driftCommand
  .command('list')
  .description('The watched config files')
  .option('--json', 'print them as JSON')
  .action(async (options: { json?: boolean }) => {
    const { driftList } = await import('./commands/security');
    finish(await driftList(options));
  });
driftCommand
  .command('check [id]')
  .description('Compare now and show the diff, secrets redacted (exit 2 when a file differs)')
  .option('--json', 'print the results as JSON')
  .action(async (id: string | undefined, options: { json?: boolean }) => {
    const { driftCheck } = await import('./commands/security');
    finish(await driftCheck(id, options));
  });
driftCommand
  .command('remove <id>')
  .description('Stop watching a file')
  .action(async (id: string) => {
    const { driftRemove } = await import('./commands/security');
    finish(await driftRemove(id));
  });
driftCommand
  .command('baseline <what>')
  .description('Approve the current firewall rules as the snapshot (what: firewall; for ports use vigyl ports baseline)')
  .action(async (what: string) => {
    if (what !== 'firewall') {
      console.error('Only "vigyl drift baseline firewall" is here; the ports baseline is "vigyl ports baseline".');
      finish(1);
      return;
    }
    const { driftBaselineFirewall } = await import('./commands/security');
    finish(await driftBaselineFirewall());
  });

program
  .command('service-map')
  .description('Discovered systemd services, containers and ports, linked, with unhealthy ones marked')
  .option('--json', 'print the graph as JSON')
  .action(async (options: { json?: boolean }) => {
    const { serviceMap } = await import('./commands/builtin-health');
    finish(await serviceMap(options));
  });

program
  .command('forecast')
  .description('When disk, memory or connections will run out, from the health history')
  .option('--json', 'print the forecasts as JSON')
  .action(async (options: { json?: boolean }) => {
    const { forecast } = await import('./commands/builtin-health');
    finish(await forecast(options));
  });

program
  .command('analyze')
  .usage('(--file <path> | --service <name>) [--json]')
  .description('Analyse the latest log lines from a file or service')
  .option('--file <path>', 'read a local log file')
  .option('--service <name>', 'read logs for a systemd unit or pm2 process')
  .option('--json', 'print the analysis as JSON')
  .action(async (options: { file?: string; service?: string; json?: boolean }) => {
    const { analyze } = await import('./commands/analyze');
    finish(await analyze(options));
  });

program
  .command('investigate <title>')
  .usage('"<incident title>" [--service <name>] [--json]')
  .description('Find likely root causes of an incident with read-only checks (nothing is changed)')
  .option('--service <name>', 'the systemd unit or pm2 process involved')
  .option('--json', 'print the result as JSON')
  .action(async (title: string, options: { service?: string; json?: boolean }) => {
    const { investigateCommand } = await import('./commands/investigate');
    finish(await investigateCommand(title, options));
  });

program
  .command('dashboard')
  .description('Print the login link for the local dashboard and terminal (127.0.0.1 only)')
  .option('--open', 'also open the link in the default browser')
  .action(async (options: { open?: boolean }) => {
    const { dashboard } = await import('./commands/dashboard');
    finish(await dashboard(options));
  });

// `vigyl device ...` — secrets an app uses to connect over WebSocket. A device
// secret is equivalent to a shell on this machine.
const device = program
  .command('device')
  .description('Manage devices authorised to connect over WebSocket');

device
  .command('add')
  .description('Create a device id and secret (the secret is shown once)')
  .argument('[label]', 'a name to recognise it by, e.g. "my phone"')
  .action(async (label?: string) => {
    finish(await deviceAdd(label));
  });

device
  .command('list')
  .description('Show authorised devices (ids only, never secrets)')
  .action(() => {
    finish(deviceList());
  });

device
  .command('revoke')
  .description('Remove a device')
  .argument('<deviceId>', 'the id from `vigyl device list`')
  .action(async (deviceId: string) => {
    finish(await deviceRevoke(deviceId));
  });

// Part 3 feature 139: a TOTP second factor per device, for step-up approvals.
const deviceTotp = device
  .command('totp')
  .description('TOTP secrets for step-up approvals (docs/STEP-UP.md)');

deviceTotp
  .command('enroll')
  .description('Make a TOTP secret for a paired device (shown once)')
  .argument('<deviceId>')
  .action(async (deviceId: string) => {
    const { deviceTotpEnroll } = await import('./commands/identity');
    finish(deviceTotpEnroll(deviceId));
  });

deviceTotp
  .command('remove')
  .description('Remove the TOTP secret of a device')
  .argument('<deviceId>')
  .action(async (deviceId: string) => {
    const { deviceTotpRemove } = await import('./commands/identity');
    finish(deviceTotpRemove(deviceId));
  });

deviceTotp
  .command('list')
  .description('Devices with a TOTP secret (never the secrets)')
  .action(async () => {
    const { deviceTotpList } = await import('./commands/identity');
    finish(deviceTotpList());
  });

// Manage the license for the configured workspace.
const license = program
  .command('license')
  .description('Manage your Vigyl license');

license
  .command('status')
  .description('Show the current plan and monthly command usage')
  .action(async () => {
    const { licenseStatus } = await import('./commands/license');
    finish(await licenseStatus());
  });

license
  .command('activate')
  .description('Activate a license key')
  .argument('<key>', 'your license key')
  .action(async (key: string) => {
    const { licenseActivate } = await import('./commands/license');
    finish(await licenseActivate(key));
  });

// Manage the team for the configured workspace.
const team = program
  .command('team')
  .description('Manage team members and invites');

team
  .command('status')
  .description('Show the current plan, seats, members and pending invites')
  .action(async () => {
    const { teamStatus } = await import('./commands/team');
    finish(await teamStatus());
  });

team
  .command('invite')
  .description('Create a single-use invite (shown once)')
  .action(async () => {
    const { teamInvite } = await import('./commands/team');
    finish(await teamInvite());
  });

team
  .command('remove')
  .description('Revoke a device and remove its team membership')
  .argument('<deviceId>', 'the id from vigyl team status')
  .action(async (deviceId: string) => {
    const { teamRemove } = await import('./commands/team');
    finish(await teamRemove(deviceId));
  });

// On-call rotation (Month 7). The machine owner here, or an admin device over
// the WebSocket, may change it; the device on call may approve teammates' requests.
const oncall = program
  .command('oncall')
  .description('Show or change the on-call schedule');

oncall
  .command('list')
  .description('Show who is on call now and every scheduled shift')
  .action(async () => {
    const { oncallList } = await import('./commands/oncall');
    finish(await oncallList());
  });

oncall
  .command('add')
  .description('Schedule a shift for a team member (times in ISO 8601 with a zone)')
  .argument('<deviceId>', 'the id from vigyl team status')
  .argument('<start>', 'e.g. 2026-12-25T09:00:00Z')
  .argument('<end>', 'e.g. 2026-12-26T09:00:00Z')
  .action(async (deviceId: string, start: string, end: string) => {
    const { oncallAdd } = await import('./commands/oncall');
    finish(await oncallAdd(deviceId, start, end));
  });

oncall
  .command('remove')
  .description('Remove a shift')
  .argument('<shiftId>', 'the id from vigyl oncall list')
  .action(async (shiftId: string) => {
    const { oncallRemove } = await import('./commands/oncall');
    finish(await oncallRemove(shiftId));
  });

// `vigyl agent ...` — custom agents (Month 9): a prompt plus the MCP tools it
// may use, called only by name with /agent. Their tool calls take the normal
// approval gate; nothing in a file or a flag can skip it.
const agent = program
  .command('agent')
  .description('Create, check and run custom agents (.vigyl/agents/<name>.json)');

agent
  .command('create')
  .description('Write a commented template for a new agent')
  .argument('<name>', 'a-z, 0-9 and -, up to 40')
  .action(async (name: string) => {
    const { agentCreate } = await import('./commands/agent');
    finish(agentCreate(name));
  });

agent
  .command('list')
  .description('Show the agents, and any file skipped as invalid with the reason')
  .action(async () => {
    const { agentList } = await import('./commands/agent');
    finish(agentList());
  });

agent
  .command('show')
  .description("Show one agent's description, tools and system prompt")
  .argument('<name>', 'the agent name')
  .action(async (name: string) => {
    const { agentShow } = await import('./commands/agent');
    finish(agentShow(name));
  });

// Part 3 feature 182: packaged agents (an agent + its plugins + runbooks + one manifest).
agent
  .command('package-info')
  .description("Show a packaged agent's listing, review, revenue split and permission manifest")
  .argument('<file>', 'the package JSON file')
  .action(async (file: string) => {
    const { agentPackageInfo } = await import('./commands/economy');
    finish(agentPackageInfo(file));
  });

agent
  .command('install-package')
  .description('Install a reviewed packaged agent; its plugins must be installed and approved first, then its manifest needs a typed yes')
  .argument('<file>', 'the package JSON file')
  .option('--upgrade', 'replace an installed package of the same name')
  .action(async (file: string, options: { upgrade?: boolean }) => {
    const { agentPackageInstall } = await import('./commands/economy');
    finish(await agentPackageInstall(file, { upgrade: options.upgrade === true }));
  });

agent
  .command('validate')
  .description('Check an agent file, including that every tool it lists is connected')
  .argument('<name>', 'the agent name')
  .action(async (name: string) => {
    const { agentValidate } = await import('./commands/agent');
    finish(await agentValidate(name));
  });

agent
  .command('run')
  .description('Run a request through an agent here; calls that need approval are asked at this terminal')
  .argument('<name>', 'the agent name')
  .argument('<request>', 'what to ask, in quotes')
  .action(async (name: string, request: string) => {
    const { agentRun } = await import('./commands/agent');
    finish(await agentRun(name, request));
  });

agent
  .command('remove')
  .description('Delete an agent file')
  .argument('<name>', 'the agent name')
  .action(async (name: string) => {
    const { agentRemove } = await import('./commands/agent');
    finish(agentRemove(name));
  });

// `vigyl runbook ...` and `vigyl catalog ...` (Month 13): runbooks in .vigyl/runbooks/*.md, the service
// catalog in .vigyl/catalog.json. A run asks at this terminal before every write or destructive step.
const runbook = program
  .command('runbook')
  .description('List, check and run runbooks (.vigyl/runbooks/*.md)');

runbook
  .command('list')
  .description('Show the runbooks, and any file skipped as invalid with the reason')
  .action(async () => {
    const { runbookList } = await import('./commands/runbook');
    finish(runbookList());
  });

runbook
  .command('show')
  .description("Show one runbook's steps and triggers")
  .argument('<id>', 'the runbook id')
  .action(async (id: string) => {
    const { runbookShow } = await import('./commands/runbook');
    finish(runbookShow(id));
  });

runbook
  .command('validate')
  .description('Parse a runbook file strictly and check its shell steps against the blocklist')
  .argument('<file>', 'path to the .md file')
  .action(async (file: string) => {
    const { runbookValidate } = await import('./commands/runbook');
    finish(runbookValidate(file));
  });

// Part 2 feature 105: the community runbook hub (runbooks/registry.json, bundled). Nothing is fetched.
runbook
  .command('search')
  .description('Search the community runbook hub bundled with this CLI')
  .argument('[query]', 'words to look for')
  .option('--hub <file>', 'use this hub registry instead of the bundled one')
  .action(async (query: string | undefined, flags: { hub?: string }) => {
    const { runbookSearch } = await import('./commands/runbook');
    finish(runbookSearch(query, flags));
  });

runbook
  .command('install')
  .description('Install a hub runbook: checks its sha256, shows each step with its effective risk, asks first')
  .argument('<name>', 'the runbook name')
  .option('--unreviewed', 'allow a runbook nobody at Vigyl has reviewed (it gets a warning banner)')
  .option('--force', 'replace a runbook file of the same name')
  .option('--yes', 'do not ask for the typed confirmation (for scripts)')
  .option('--hub <file>', 'use this hub registry instead of the bundled one')
  .action(async (name: string, flags: { unreviewed?: boolean; force?: boolean; yes?: boolean; hub?: string }) => {
    const { runbookInstall } = await import('./commands/runbook');
    finish(await runbookInstall(name, flags, flags.hub === undefined ? {} : { hub: flags.hub }));
  });

runbook
  .command('run')
  .description('Run a runbook here; read steps run, every other step is asked at this terminal')
  .argument('<id>', 'the runbook id')
  .option('--dry-run', 'print each step with its effective risk and run nothing')
  .action(async (id: string, flags: { dryRun?: boolean }) => {
    const { runbookRun } = await import('./commands/runbook');
    finishAndExit(await runbookRun(id, flags));
  });

// Part 3 (129-134): A2A, agent skills and delegation contracts.
const a2a = program
  .command('a2a')
  .description('Talk to other agents over the A2A protocol (docs/A2A.md)');

a2a
  .command('call')
  .description("Fetch an agent card (https only), show it, and send a task only after you say yes")
  .argument('<agent-card-url>', 'the agent card URL, or the agent\'s https origin')
  .argument('<task>', 'the task, in plain words')
  .option('--skill <id...>', 'skills the delegation contract allows (default: every skill on the card)')
  .option('--time-limit <minutes>', 'stop polling and mark the delegation expired after this long (default 30)')
  .option('--cost-cap <usd>', 'flag and stop the delegation if the agent reports more than this')
  .option('--token-env <NAME>', 'send the token in this environment variable as Bearer (to the card\'s origin only)')
  .action(async (cardUrl: string, task: string, flags: { skill?: string[]; timeLimit?: string; costCap?: string; tokenEnv?: string }) => {
    const { a2aCall } = await import('./commands/a2a');
    finish(await a2aCall(cardUrl, task, flags));
  });

a2a
  .command('card')
  .description('Print the agent card this server publishes when a2a.enabled is set')
  .action(async () => {
    const { a2aCard } = await import('./commands/a2a');
    finish(a2aCard());
  });

const delegations = program
  .command('delegations')
  .description('Delegation contracts for A2A calls and hand-offs (docs/DELEGATION.md)');

delegations
  .command('list')
  .description('Every delegation, newest first, with its contract and state')
  .action(async () => {
    const { delegationsList } = await import('./commands/a2a');
    finish(delegationsList());
  });

delegations
  .command('cancel')
  .description('Cancel an active delegation: Vigyl stops polling it and uses nothing more from it')
  .argument('<id>', 'the delegation id (dl_...)')
  .action(async (id: string) => {
    const { delegationsCancel } = await import('./commands/a2a');
    finish(delegationsCancel(id));
  });

const skills = program
  .command('skills')
  .description('Export runbooks as Agent Skills (SKILL.md) and import skills as draft runbooks (docs/SKILLS.md)');

skills
  .command('export')
  .description('Write <out>/<name>/SKILL.md describing a runbook')
  .argument('<runbook-id>', 'the runbook id')
  .requiredOption('--out <dir>', 'the folder the skill folder is written into')
  .action(async (id: string, flags: { out?: string }) => {
    const { skillsExport } = await import('./commands/skills');
    finish(skillsExport(id, flags));
  });

skills
  .command('import')
  .description('Turn <dir>/SKILL.md into an UNREVIEWED draft runbook; it never runs until you set reviewed: true by hand')
  .argument('<dir>', 'the skill folder')
  .action(async (dir: string) => {
    const { skillsImport } = await import('./commands/skills');
    finish(skillsImport(dir));
  });

// `vigyl schedule ...` and `vigyl workflow ...` (Month 16): .vigyl/schedules.json and
// .vigyl/workflows/*.json. Neither can ever run anything destructive.
const schedule = program
  .command('schedule')
  .description('Scheduled requests (.vigyl/schedules.json); nothing destructive is ever scheduled');

schedule
  .command('list')
  .description('Every schedule with its next run')
  .action(async () => {
    const { scheduleList } = await import('./commands/automation');
    finish(scheduleList());
  });

schedule
  .command('add')
  .description('Add a schedule with an exact cron; the request runs through the daemon')
  .argument('<request>', 'what to send to Vigyl each time')
  .requiredOption('--cron <expression>', 'five fields: minute hour day-of-month month day-of-week')
  .option('--tz <zone>', 'IANA time zone (default: schedules.timezone or this machine)')
  .option('--intent <text>', 'a short label')
  .option('--owner <chatId>', 'the Telegram chat it runs as and that answers its approvals')
  .action(async (request: string, flags: { cron?: string; tz?: string; intent?: string; owner?: string }) => {
    const { scheduleAdd } = await import('./commands/automation');
    finish(scheduleAdd(request, flags));
  });

schedule
  .command('delete')
  .description('Remove a schedule')
  .argument('<id>', 'the schedule id (s-...)')
  .action(async (id: string) => {
    const { scheduleDelete } = await import('./commands/automation');
    finish(scheduleDelete(id));
  });

const workflow = program
  .command('workflow')
  .description('Workflows (.vigyl/workflows/*.json); a destructive step makes one invalid');

workflow
  .command('list')
  .description('Every workflow, and why an invalid one is invalid')
  .action(async () => {
    const { workflowList } = await import('./commands/automation');
    finish(workflowList());
  });

workflow
  .command('validate')
  .description("Check a workflow (name or .json file) and show each step's risk")
  .argument('<target>', 'a workflow name or a path to a .json file')
  .action(async (target: string) => {
    const { workflowValidate } = await import('./commands/automation');
    finish(workflowValidate(target));
  });

workflow
  .command('run')
  .description('Run a workflow here; write steps are asked at this terminal')
  .argument('<name>', 'the workflow name')
  .option('--dry-run', 'show what each step would do and run nothing')
  .action(async (name: string, flags: { dryRun?: boolean }) => {
    const { workflowRun } = await import('./commands/automation');
    finishAndExit(await workflowRun(name, flags));
  });

// `vigyl runs ...` and `vigyl undo` (part 3 features 157, 158): durable runs in .vigyl/runs and the
// restore points in .vigyl/checkpoints. A runbook resumes here, asking before every non-read step.
const runs = program
  .command('runs')
  .description('Durable runbook, workflow and self-heal runs (.vigyl/runs): list, show, resume, cancel');

runs
  .command('list')
  .description('Every recorded run, newest first')
  .action(async () => {
    const { runsList } = await import('./commands/runs');
    finish(runsList());
  });

runs
  .command('show')
  .description("One run's steps and how it would resume")
  .argument('<id>', 'the run id (run-...)')
  .action(async (id: string) => {
    const { runsShow } = await import('./commands/runs');
    finish(runsShow(id));
  });

runs
  .command('resume')
  .description('Resume an interrupted runbook run here (it asks again before any write); others: /runs resume in a chat')
  .argument('<id>', 'the run id (run-...)')
  .action(async (id: string) => {
    const { runsResume } = await import('./commands/runs');
    finishAndExit(await runsResume(id));
  });

runs
  .command('cancel')
  .description('Cancel a run that has not finished; a late approval for it is refused')
  .argument('<id>', 'the run id (run-...)')
  .action(async (id: string) => {
    const { runsCancel } = await import('./commands/runs');
    finish(runsCancel(id));
  });

program
  .command('undo [id]')
  .description('Undo the last action (or one checkpoint): says honestly what can and cannot be undone, then asks')
  .option('--list', 'list the recorded actions and their undo labels')
  .action(async (id: string | undefined, flags: { list?: boolean }) => {
    const { undoCommand } = await import('./commands/runs');
    finishAndExit(await undoCommand(id, { list: flags.list === true }));
  });

const catalog = program
  .command('catalog')
  .description('The service catalog (.vigyl/catalog.json): owners, tiers, dependencies');

catalog
  .command('list')
  .description('Every service, most important tier first')
  .action(async () => {
    const { catalogList } = await import('./commands/runbook');
    finish(catalogList());
  });

catalog
  .command('show')
  .description('One service: owner, tier, dependencies, runbooks, dashboards')
  .argument('<service>', 'the service name')
  .action(async (name: string) => {
    const { catalogShow } = await import('./commands/runbook');
    finish(catalogShow(name));
  });

catalog
  .command('graph')
  .description('The dependency tree, in ASCII')
  .action(async () => {
    const { catalogGraph } = await import('./commands/runbook');
    finish(catalogGraph());
  });

catalog
  .command('impact')
  .description('What depends on a service, directly or through others')
  .argument('<service>', 'the service name')
  .action(async (name: string) => {
    const { catalogImpact } = await import('./commands/runbook');
    finish(catalogImpact(name));
  });

catalog
  .command('validate')
  .description('Check for unknown dependencies, cycles and unknown runbook ids')
  .action(async () => {
    const { catalogValidate } = await import('./commands/runbook');
    finish(catalogValidate());
  });

// `vigyl slack ...` — settings for the Slack interface. Tokens go to .env;
// only the members in slack.allowed_user_ids can command.
const slack = program
  .command('slack')
  .description('Set up, check or turn off the Slack interface');

slack
  .command('status')
  .description('Show the Slack settings (tokens masked)')
  .option('--check', "check both tokens live with Slack's API")
  .action(async (options: { check?: boolean }) => {
    const { slackStatus } = await import('./commands/slack');
    finish(await slackStatus(options));
  });

slack
  .command('connect')
  .description('Guided setup: checks the tokens, saves them to .env and the allow-list to vigyl.config.json')
  .action(async () => {
    const { slackConnect } = await import('./commands/slack');
    finish(await slackConnect());
  });

slack
  .command('disconnect')
  .description('Turn Slack off in vigyl.config.json; optionally remove the tokens from .env')
  .option('--remove-tokens', 'remove SLACK_BOT_TOKEN and SLACK_APP_TOKEN from .env without asking')
  .action(async (options: { removeTokens?: boolean }) => {
    const { slackDisconnect } = await import('./commands/slack');
    finish(await slackDisconnect(options));
  });

// `vigyl relay ...` — reach this machine from any network through the hosted
// relay (Month 10). Frames through it are end-to-end encrypted.
const relayCommand = program
  .command('relay')
  .description('Reach this server from the app on any network, through the end-to-end encrypted relay');

relayCommand
  .command('status')
  .description('Show whether the relay is on, connected, and this server id on it')
  .action(async () => {
    const { relayStatus } = await import('./commands/relay');
    finish(relayStatus());
  });

relayCommand
  .command('enable')
  .description('Turn the relay on in vigyl.config.json (default wss://relay.vigyl.dev)')
  .argument('[url]', 'the relay origin, wss:// only (ws:// only to 127.0.0.1)')
  .action(async (url?: string) => {
    const { relayEnable } = await import('./commands/relay');
    finish(relayEnable(url));
  });

relayCommand
  .command('disable')
  .description('Turn the relay off in vigyl.config.json')
  .action(async () => {
    const { relayDisable } = await import('./commands/relay');
    finish(relayDisable());
  });

// `vigyl webhook ...` — incoming webhooks (Zapier, n8n, Make). The secret is
// shown once by create; listing is CLI-only, never over HTTP.
const webhook = program
  .command('webhook')
  .description('Manage incoming webhooks that let Zapier, n8n or Make run Vigyl requests');

webhook
  .command('create')
  .description('Create a webhook URL and signing secret (the secret is shown once)')
  .argument('[name]', 'a name to recognise it by, e.g. "zapier deploys"')
  .option('--source <source>', 'vigyl (signed commands, the default), or github / gitlab (CI events for CI heal)')
  .action(async (name: string | undefined, opts: { source?: string }) => {
    const { webhookCreate } = await import('./commands/webhook');
    finish(webhookCreate(name, opts.source === undefined ? {} : { source: opts.source }));
  });

webhook
  .command('list')
  .description('Show webhooks: id, name, enabled, allowDestructive, created (never secrets)')
  .action(async () => {
    const { webhookList } = await import('./commands/webhook');
    finish(webhookList());
  });

webhook
  .command('delete')
  .description('Delete a webhook; requests to it are refused from then on')
  .argument('<id>', 'the id from vigyl webhook list')
  .action(async (id: string) => {
    const { webhookDelete } = await import('./commands/webhook');
    finish(webhookDelete(id));
  });

webhook
  .command('enable')
  .description('Accept requests to a webhook again')
  .argument('<id>', 'the id from vigyl webhook list')
  .action(async (id: string) => {
    const { webhookEnable } = await import('./commands/webhook');
    finish(webhookEnable(id));
  });

webhook
  .command('disable')
  .description('Refuse requests to a webhook without deleting it')
  .argument('<id>', 'the id from vigyl webhook list')
  .action(async (id: string) => {
    const { webhookDisable } = await import('./commands/webhook');
    finish(webhookDisable(id));
  });

webhook
  .command('allow-destructive')
  .description('on: commands that need approval run when the request says approved: true; off (default): refused')
  .argument('<id>', 'the id from vigyl webhook list')
  .argument('<on|off>', 'on or off')
  .action(async (id: string, value: string) => {
    const { webhookAllowDestructive } = await import('./commands/webhook');
    finish(webhookAllowDestructive(id, value));
  });

// `vigyl recordings ...` (Month 16): session recordings in .vigyl/recordings. Read-only.
const recordingsCommand = program
  .command('recordings')
  .description('List, show, replay or export session recordings (asciinema .cast files)');

recordingsCommand
  .command('list')
  .description('Recordings on this machine, newest first')
  .action(async () => {
    const { recordingsList } = await import('./commands/recordings');
    finish(recordingsList());
  });

recordingsCommand
  .command('show')
  .description('Details and the recorded text (escape sequences removed)')
  .argument('<id>', 'the id from vigyl recordings list')
  .action(async (id: string) => {
    const { recordingsShow } = await import('./commands/recordings');
    finish(recordingsShow(id));
  });

recordingsCommand
  .command('play')
  .description('Replay a recording in this terminal at the recorded pace (escape sequences removed)')
  .argument('<id>', 'the id from vigyl recordings list')
  .option('--speed <n>', 'playback speed, e.g. 2 (default 1)')
  .action(async (id: string, flags: { speed?: string }) => {
    const { recordingsPlay } = await import('./commands/recordings');
    finish(await recordingsPlay(id, flags));
  });

recordingsCommand
  .command('export')
  .description('Copy the .cast file of a recording (asciinema v2, 0600)')
  .argument('<id>', 'the id from vigyl recordings list')
  .option('--out <file>', 'where to write it (default ./<id>.cast); never overwrites')
  .action(async (id: string, flags: { out?: string }) => {
    const { recordingsExport } = await import('./commands/recordings');
    finish(recordingsExport(id, flags));
  });

// `vigyl analytics` (Month 16): team analytics from the local audit log and incidents.
program
  .command('analytics')
  .description('MTTR, self-heal success, approval latency, top failing services and per-person counts (local data only)')
  .option('--days <n>', 'the window in days (default 30)')
  .option('--json', 'print JSON')
  .action(async (flags: { days?: string; json?: boolean }) => {
    const { analyticsReport } = await import('./commands/analytics');
    finish(analyticsReport(flags));
  });

// `vigyl slo` and `vigyl scorecard` (part 2, features 96 and 94). Read-only.
program
  .command('slo')
  .description('SLOs from .vigyl/slos.json: the error budget left and the 1h/6h burn rates')
  .option('--json', 'print JSON')
  .action(async (flags: { json?: boolean }) => {
    const { sloReport } = await import('./commands/team-process');
    finish(await sloReport(flags));
  });

program
  .command('scorecard [id]')
  .description('Blameless incident scorecards: one incident, or the team trends over 90 days (never per person)')
  .option('--json', 'print JSON')
  .action(async (id: string | undefined, flags: { json?: boolean }) => {
    const { scorecardReport } = await import('./commands/team-process');
    finish(scorecardReport(id, flags));
  });

// `vigyl audit ...` — the audit log in .vigyl/audit (Month 10). Read-only.
const auditCommand = program
  .command('audit')
  .description('Check, list or export the audit log (who ran, approved, added or signed in)');

auditCommand
  .command('verify')
  .description('Recompute the hash chain and report the first edited, missing or reordered entry')
  .action(async () => {
    const { auditVerify } = await import('./commands/audit');
    finish(auditVerify());
  });

auditCommand
  .command('list')
  .description('Show audit entries, oldest first')
  .option('--type <type>', 'only this event type, e.g. command_run')
  .option('--actor <actor>', 'only this actor, e.g. a device id, an email or system')
  .option('--since <date>', 'from this date (2026-12-01) or ISO time')
  .option('--limit <n>', 'show at most the last n (default 50)')
  .action(async (flags: { type?: string; actor?: string; since?: string; limit?: string }) => {
    const { auditList } = await import('./commands/audit');
    finish(auditList(flags));
  });

auditCommand
  .command('show <seq>')
  .description('Show one audit entry; --trail adds the reasoning trail behind it')
  .option('--trail', 'also print the reasoning trail (inputs, tool calls, the reasons the model gave)')
  .action(async (seq: string, flags: { trail?: boolean }) => {
    const { auditShow } = await import('./commands/governance');
    finish(auditShow(seq, flags));
  });

auditCommand
  .command('export')
  .description('Write audit entries as CSV or JSON lines, to stdout or --out')
  .option('--format <format>', 'csv or jsonl', 'jsonl')
  .option('--since <date>', 'from this date (2026-12-01) or ISO time')
  .option('--until <date>', 'up to and including this date or ISO time')
  .option('--type <type>', 'only this event type')
  .option('--actor <actor>', 'only this actor')
  .option('--out <file>', 'write to a new file (0600) instead of stdout')
  .action(async (flags: { format?: string; since?: string; until?: string; type?: string; actor?: string; out?: string }) => {
    const { auditExport } = await import('./commands/audit');
    finish(auditExport(flags));
  });

// `vigyl incident ...` and `vigyl status-page build` (Month 13): .vigyl/incidents.
const incident = program
  .command('incident')
  .description('Open, update and resolve incidents; timelines, postmortems and "seen this before?"');

incident
  .command('list')
  .description('Incidents, newest first')
  .action(async () => {
    const { incidentList } = await import('./commands/incident');
    finish(await incidentList());
  });

incident
  .command('show')
  .description('One incident')
  .argument('<id>', 'the id from vigyl incident list')
  .action(async (id: string) => {
    const { incidentShow } = await import('./commands/incident');
    finish(await incidentShow(id));
  });

incident
  .command('open')
  .description('Open an incident (status: investigating)')
  .argument('<title...>', 'what is wrong')
  .option('--severity <sev>', 'SEV1, SEV2, SEV3 or SEV4 (default: incidents.default_severity)')
  .option('--service <name>', 'the affected service, as the status page config names it')
  .option('--public-title <text>', 'what the status page shows instead of the title')
  .action(async (title: string[], flags: { severity?: string; service?: string; publicTitle?: string }) => {
    const { incidentOpen } = await import('./commands/incident');
    finish(await incidentOpen(title.join(' '), flags));
  });

incident
  .command('status')
  .description('Set the status: investigating, identified, monitoring or resolved')
  .argument('<id>', 'the incident id')
  .argument('<status>', 'investigating, identified, monitoring or resolved')
  .argument('[note...]', 'an optional note for the timeline')
  .action(async (id: string, status: string, note: string[]) => {
    const { incidentStatus } = await import('./commands/incident');
    finish(await incidentStatus(id, status, note.length === 0 ? undefined : note.join(' ')));
  });

incident
  .command('resolve')
  .description('Resolve an incident and add it to incident memory')
  .argument('<id>', 'the incident id')
  .option('--cause <text>', 'the root cause')
  .option('--fix <text>', 'what fixed it')
  .option('--symptoms <text>', 'what it looked like')
  .option('--note <text>', 'a note for the timeline')
  .action(async (id: string, flags: { cause?: string; fix?: string; symptoms?: string; note?: string }) => {
    const { incidentResolve } = await import('./commands/incident');
    finish(await incidentResolve(id, flags));
  });

incident
  .command('timeline')
  .description('Incident events, audit entries, alerts and Slack messages, oldest first')
  .argument('<id>', 'the incident id')
  .action(async (id: string) => {
    const { incidentTimeline } = await import('./commands/incident');
    finish(await incidentTimeline(id));
  });

incident
  .command('postmortem')
  .description('Write a Markdown postmortem draft (model-written sentences are marked)')
  .argument('<id>', 'the incident id')
  .option('--offline', 'do not call the model: facts only, narrative left for the team')
  .option('--out <file>', 'write here instead of .vigyl/postmortems/<id>.md')
  .action(async (id: string, flags: { offline?: boolean; out?: string }) => {
    const { incidentPostmortem } = await import('./commands/incident');
    finish(await incidentPostmortem(id, flags));
  });

incident
  .command('similar')
  .description('Past resolved incidents like this one (local search, nothing sent)')
  .argument('<text...>', 'what you are seeing')
  .action(async (text: string[]) => {
    const { incidentSimilar } = await import('./commands/incident');
    finish(await incidentSimilar(text.join(' ')));
  });

incident
  .command('update')
  .description('Draft a stakeholder update; --send shows it and asks before posting')
  .argument('<id>', 'the incident id')
  .argument('<phase>', 'investigating, identified, monitoring or resolved')
  .option('--polish', 'let the model reword the template (marked as a draft)')
  .option('--send <target>', 'slack or webhook (asks y/N first)')
  .action(async (id: string, phase: string, flags: { polish?: boolean; send?: string }) => {
    const { incidentUpdate } = await import('./commands/incident');
    finish(await incidentUpdate(id, phase, flags));
  });

const statusPage = program.command('status-page').description('The public status page generated from incidents');

statusPage
  .command('build')
  .description('Write .vigyl/status-page/index.html and status.json (public services only)')
  .action(async () => {
    const { statusPageBuild } = await import('./commands/incident');
    finish(await statusPageBuild());
  });

// Part 2, features 61, 64, 65: server memory, dry runs and explanations. None runs a command.
const memoryCommand = program
  .command('memory')
  .description('What Vigyl remembers about this server (.vigyl/memory.json)');

// Part 3 feature 149: --layer (short, episodic, semantic) and --team pick the layer and the team scope.
memoryCommand
  .command('list')
  .description('List what is remembered, with ids (facts by default; --layer episodic for past incidents)')
  .option('--layer <layer>', 'short, episodic or semantic')
  .option('--team <id>', 'a team from memory.teams (default: the server scope)')
  .action(async (flags: { layer?: string; team?: string }) => {
    if (flags.layer === undefined && flags.team === undefined) {
      const { memoryList } = await import('./commands/smart');
      finish(memoryList());
      return;
    }
    const { memoryListLayered } = await import('./commands/knowledge');
    finish(memoryListLayered(flags));
  });

memoryCommand
  .command('show')
  .description('Show one item')
  .argument('<id>', 'the id from vigyl memory list')
  .option('--layer <layer>', 'short, episodic or semantic (default: from the id)')
  .option('--team <id>', 'a team from memory.teams')
  .action(async (id: string, flags: { layer?: string; team?: string }) => {
    const { memoryShow } = await import('./commands/knowledge');
    finish(memoryShow(id, flags));
  });

memoryCommand
  .command('edit')
  .description('Change one item: a fact, or a past incident (--field title, root_cause or fix)')
  .argument('<id>', 'the id from vigyl memory list')
  .argument('<text>', 'the new text')
  .option('--layer <layer>', 'short, episodic or semantic (default: from the id)')
  .option('--team <id>', 'a team from memory.teams')
  .option('--field <field>', 'for a past incident: title, root_cause or fix (default fix)')
  .action(async (id: string, text: string, flags: { layer?: string; team?: string; field?: string }) => {
    const { memoryEdit } = await import('./commands/knowledge');
    finish(memoryEdit(id, text, flags));
  });

memoryCommand
  .command('forget')
  .description('Delete one item')
  .argument('<id>', 'the id from vigyl memory list')
  .option('--layer <layer>', 'short, episodic or semantic (default: from the id)')
  .option('--team <id>', 'a team from memory.teams')
  .action(async (id: string, flags: { layer?: string; team?: string }) => {
    if (flags.layer === undefined && flags.team === undefined && id.startsWith('m-')) {
      const { memoryForget } = await import('./commands/smart');
      finish(memoryForget(id));
      return;
    }
    const { memoryForgetLayered } = await import('./commands/knowledge');
    finish(memoryForgetLayered(id, flags));
  });

// Part 3 feature 151: runbooks, ADRs and docs, stored locally and cited in answers.
const knowledgeCommand = program
  .command('knowledge')
  .description('Your own docs, runbooks and wiki pages, indexed locally (.vigyl/knowledge)');

knowledgeCommand
  .command('add')
  .description('Add a workspace file or folder, a Notion page, a Confluence page or space, or a Google Doc')
  .argument('<source>', 'a path, an https URL, notion:<id>, confluence:<id>, confluence:space:<KEY> or gdoc:<id>')
  .action(async (source: string) => {
    const { knowledgeAdd } = await import('./commands/knowledge');
    finish(await knowledgeAdd(source));
  });

knowledgeCommand
  .command('list')
  .description('List the sources in the knowledge base')
  .action(async () => {
    const { knowledgeList } = await import('./commands/knowledge');
    finish(knowledgeList());
  });

knowledgeCommand
  .command('search')
  .description('Find the passages that match, with their sources (no model call)')
  .argument('<question>', 'what to look for')
  .action(async (question: string) => {
    const { knowledgeSearch } = await import('./commands/knowledge');
    finish(knowledgeSearch(question));
  });

knowledgeCommand
  .command('ask')
  .description('Answer from the knowledge base, citing its sources (one model call)')
  .argument('<question>', 'the question')
  .action(async (question: string) => {
    const { knowledgeAsk } = await import('./commands/knowledge');
    finish(await knowledgeAsk(question));
  });

knowledgeCommand
  .command('remove')
  .description('Remove a source (its id, path or URL; a folder path removes everything under it)')
  .argument('<ref>', 'from vigyl knowledge list')
  .action(async (ref: string) => {
    const { knowledgeRemove } = await import('./commands/knowledge');
    finish(knowledgeRemove(ref));
  });

// Part 3 feature 152: who owns the code, who changed it last, what imports what.
program
  .command('repo')
  .description('The code and repo graph of the workspace')
  .command('graph')
  .description('CODEOWNERS, git history and the import graph; --file for one file')
  .option('--file <path>', 'one workspace file: its owners, last change, imports and importers')
  .action(async (flags: { file?: string }) => {
    const { repoGraph } = await import('./commands/knowledge');
    finish(await repoGraph(flags));
  });

// Part 3 feature 153: the infrastructure graph.
const infraCommand = program
  .command('infra')
  .description('The infrastructure graph: services, hosts, databases, queues, DNS');

infraCommand
  .command('impact')
  .description('What breaks if a node goes down, with the evidence for each')
  .argument('<node>', 'a service name, or an id such as database:orders')
  .option('--json', 'as JSON')
  .option('--svg', 'as an SVG with the affected nodes marked')
  .action(async (node: string, flags: { json?: boolean; svg?: boolean }) => {
    const { infraImpact } = await import('./commands/knowledge');
    finish(await infraImpact(node, flags));
  });

infraCommand
  .command('export')
  .description('The whole graph as JSON (the dashboard /infra page uses the same), or --svg')
  .option('--svg', 'as an SVG')
  .action(async (flags: { svg?: boolean }) => {
    const { infraExport } = await import('./commands/knowledge');
    finish(await infraExport(flags));
  });

memoryCommand
  .command('clear')
  .description('Delete everything remembered about this server')
  .option('--yes', 'confirm')
  .action(async (flags: { yes?: boolean }) => {
    const { memoryClear } = await import('./commands/smart');
    finish(memoryClear(flags));
  });


program
  .command('explain')
  .description("Explain a shell command in plain language, with a risk rating from Vigyl's own checks")
  .argument('<command>', 'the command, in quotes')
  .action(async (command: string) => {
    const { explainCommandCli } = await import('./commands/smart');
    finish(await explainCommandCli(command));
  });

// `vigyl policy ...` (Month 15): .vigyl/policy.json. Read-only.
const policyCommand = program
  .command('policy')
  .description('Check the command policy in .vigyl/policy.json, or see what it decides for a command');

policyCommand
  .command('validate')
  .description('Parse policy.json and list every problem')
  .action(async () => {
    const { policyValidate } = await import('./commands/policy');
    finish(policyValidate());
  });

policyCommand
  .command('test')
  .description('Show the decision and rule id a command would get')
  .argument('<command>', 'the shell command, in quotes')
  .option('--role <role>', 'owner, admin, member, viewer, api or system')
  .option('--user <key>', 'the requester (a chat id, a device id, slack:...)')
  .option('--intent <action>', 'the parsed action: deploy, restart, stop, check, logs, build, test, exec, status')
  .option('--at <iso>', 'evaluate at this time instead of now')
  .action(async (command: string, flags: { role?: string; user?: string; intent?: string; at?: string }) => {
    const { policyTest } = await import('./commands/policy');
    finish(policyTest(command, flags));
  });

// `vigyl autonomy ...` and `vigyl gameday ...` (part 3, features 168 and 173).
const autonomyCommand = program
  .command('autonomy')
  .description('Autonomy levels per service and action type (.vigyl/autonomy.json). Destructive actions always ask.');

autonomyCommand
  .command('show')
  .description('Every level other than the default L1, and the pending raises')
  .argument('[service]', 'only this service')
  .action(async (service?: string) => {
    const { autonomyShow } = await import('./commands/autonomy');
    finish(autonomyShow(service));
  });

autonomyCommand
  .command('set')
  .description('Lower a level now, or ask for a raise above L1 (which then needs: vigyl autonomy approve <id>)')
  .argument('<service>', 'the service, as Vigyl names it in approval cards')
  .argument('<action>', 'restart_stateless, restart, cache_clear, log_rotate, ci_retry, scale, deploy or write')
  .argument('<level>', 'L0 to L4')
  .action(async (service: string, action: string, level: string) => {
    const { autonomySet } = await import('./commands/autonomy');
    finish(autonomySet(service, action, level));
  });

autonomyCommand
  .command('approve')
  .description('Approve a pending raise (yours or an earned-trust proposal), as the machine owner')
  .argument('<id>', 'au_...')
  .action(async (id: string) => {
    const { autonomyDecide } = await import('./commands/autonomy');
    finish(autonomyDecide(id, true));
  });

autonomyCommand
  .command('deny')
  .description('Deny a pending raise')
  .argument('<id>', 'au_...')
  .action(async (id: string) => {
    const { autonomyDecide } = await import('./commands/autonomy');
    finish(autonomyDecide(id, false));
  });

const gamedayCommand = program
  .command('gameday')
  .description('Chaos game days in staging (.vigyl/gamedays/<name>.json): every step asks, abort reverts');

gamedayCommand
  .command('plan')
  .description('What each step would do and how it is undone; runs nothing')
  .argument('<scenario>', 'the scenario name')
  .action(async (scenario: string) => {
    const { gamedayPlan } = await import('./commands/autonomy');
    finish(gamedayPlan(scenario));
  });

gamedayCommand
  .command('run')
  .description('Run the drill; every step needs its own typed yes')
  .argument('<scenario>', 'the scenario name')
  .action(async (scenario: string) => {
    const { gamedayRun } = await import('./commands/autonomy');
    finish(await gamedayRun(scenario));
  });

gamedayCommand
  .command('abort')
  .description('Stop the drill and revert what it can (temp files, stopped services, latency)')
  .action(async () => {
    const { gamedayAbort } = await import('./commands/autonomy');
    finish(await gamedayAbort());
  });

gamedayCommand
  .command('report')
  .description('Did an alert fire and a runbook match within the expected time, step by step')
  .action(async () => {
    const { gamedayReport } = await import('./commands/autonomy');
    finish(gamedayReport());
  });

// `vigyl release-notes` and `vigyl freeze ...` (part 2, features 86 and 88).
program
  .command('release-notes')
  .description('Release notes in markdown from the commits and merged pull requests in a range')
  .argument('<range>', 'from..to, for example v1.2.0..v1.3.0 (tags, branches or commits)')
  .option('--github <owner/repo>', 'read pull request titles and labels from GitHub (GITHUB_TOKEN if set)')
  .option('--gitlab <group/project>', 'read merge request titles and labels from GitLab (GITLAB_TOKEN, GITLAB_URL)')
  .option('--polish', 'let the configured model reword the entries (marked as a draft; facts stay from git)')
  .option('--out <file>', 'write the markdown to a file instead of stdout')
  .option('--dir <path>', 'the git repository (default: the current directory)')
  .action(async (range: string, flags: { github?: string; gitlab?: string; polish?: boolean; out?: string; dir?: string }) => {
    const { releaseNotes } = await import('./commands/dev-workflow');
    finish(await releaseNotes(range, flags));
  });

const freezeCommand = program
  .command('freeze')
  .description('Deploy freeze windows in .vigyl/freezes.json: deploys inside one are refused without an admin-approved override');

freezeCommand
  .command('list')
  .description('List the freezes and say whether one is on now')
  .action(async () => {
    const { freezeList } = await import('./commands/dev-workflow');
    finish(freezeList());
  });

freezeCommand
  .command('add')
  .description('Add a one-time (--start/--end) or weekly (--weekly-from/--weekly-to) freeze')
  .requiredOption('--reason <text>', 'why: shown when a deploy is refused')
  .option('--tz <zone>', 'IANA time zone of the times (default UTC)')
  .option('--start <local>', 'one-time start, YYYY-MM-DDTHH:MM in --tz')
  .option('--end <local>', 'one-time end, YYYY-MM-DDTHH:MM in --tz')
  .option('--weekly-from <day time>', 'weekly start, for example "Fri 16:00"')
  .option('--weekly-to <day time>', 'weekly end, for example "Mon 08:00"')
  .action(async (flags: { reason?: string; tz?: string; start?: string; end?: string; weeklyFrom?: string; weeklyTo?: string }) => {
    const { freezeAdd } = await import('./commands/dev-workflow');
    finish(freezeAdd(flags));
  });

freezeCommand
  .command('remove')
  .description('Remove a freeze by its id (fz_...)')
  .argument('<id>', 'the freeze id from vigyl freeze list')
  .action(async (id: string) => {
    const { freezeRemove } = await import('./commands/dev-workflow');
    finish(freezeRemove(id));
  });

// `vigyl compliance export` (Month 15): evidence for SOC 2 / ISO 27001 reviews.
program
  .command('compliance')
  .description('Write compliance evidence (audit slices, approvals, access review, policies, grants)')
  .command('export')
  .description('Write an evidence folder and a .zip for a date range')
  .requiredOption('--from <date>', 'from this date (2026-10-01) or ISO time')
  .requiredOption('--to <date>', 'up to and including this date or ISO time')
  .option('--out <dir>', 'where the folder goes (default .vigyl/compliance)')
  .option('--no-zip', 'write the folder only')
  .action(async (flags: { from?: string; to?: string; out?: string; zip?: boolean }) => {
    const { complianceExport } = await import('./commands/compliance');
    finish(complianceExport(flags));
  });

// Part 3 feature 190: AI regulation evidence (EU AI Act, ISO/IEC 42001). Records, not compliance.
program
  .command('governance')
  .description('AI governance evidence: what the AI did, who approved it, which model, what oversight existed')
  .command('export')
  .description('Verify the audit chain and write an AI evidence pack for a date range')
  .requiredOption('--from <date>', 'from this date (2026-10-01) or ISO time')
  .requiredOption('--to <date>', 'up to and including this date or ISO time')
  .option('--format <format>', 'json, csv or zip (both, and a .zip)', 'zip')
  .option('--out <dir>', 'where the folder goes (default .vigyl/governance)')
  .option('--allow-broken-chain', 'write a pack marked BROKEN instead of refusing (still exits 1)')
  .action(async (flags: { from?: string; to?: string; format?: string; out?: string; allowBrokenChain?: boolean }) => {
    const { governanceExport } = await import('./commands/governance');
    finish(governanceExport(flags));
  });

// Part 3, features 135-140: agent identities, passports, the NHI inventory.
const agentsCommand = program
  .command('agents')
  .description('Agent identities (part 3): every Vigyl agent has an id and an Ed25519 key');

agentsCommand
  .command('identities')
  .description('List every agent id with its public key (never a private key)')
  .action(async () => {
    const { agentsIdentities } = await import('./commands/identity');
    finish(agentsIdentities());
  });

const passport = program
  .command('passport')
  .description('Permission passports: signed files that can only restrict what an agent may do');

passport
  .command('issue')
  .description('Issue (and put in force) a passport for an agent')
  .argument('<agent>', 'agent:<name>, a built-in name, or custom.<name>')
  .option('--risks <list>', 'comma-separated: read, write, destructive (default: read)')
  .option('--tool <glob>', 'a tool it may use (repeat for more)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--request <regex>', 'a request pattern it may run (repeat for more)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--autonomy <level>', 'read_only, supervised (default) or standard')
  .option('--days <n>', 'how long it lasts (default 30, at most 365)')
  .option('--out <file>', 'also write a portable copy here')
  .action(async (agent: string, flags: { risks?: string; tool?: string[]; request?: string[]; autonomy?: string; days?: string; out?: string }) => {
    const { passportIssue } = await import('./commands/identity');
    finish(passportIssue(agent, {
      ...(flags.risks === undefined ? {} : { risks: flags.risks }),
      ...(flags.tool === undefined ? {} : { tools: flags.tool }),
      ...(flags.request === undefined ? {} : { requests: flags.request }),
      ...(flags.autonomy === undefined ? {} : { autonomy: flags.autonomy }),
      ...(flags.days === undefined ? {} : { days: flags.days }),
      ...(flags.out === undefined ? {} : { out: flags.out }),
    }));
  });

passport
  .command('show')
  .description('Show the passport in force for an agent')
  .argument('<agent>')
  .action(async (agent: string) => {
    const { passportShow } = await import('./commands/identity');
    finish(passportShow(agent));
  });

passport
  .command('verify')
  .description('Check a passport file (or the passport of an agent) against the issuers this server trusts')
  .argument('<file-or-agent>')
  .action(async (target: string) => {
    const { passportVerify } = await import('./commands/identity');
    finish(passportVerify(target));
  });

passport
  .command('import')
  .description('Put a passport issued elsewhere in force here (its issuer must be in passports.trusted_issuers)')
  .argument('<file>')
  .action(async (file: string) => {
    const { passportImport } = await import('./commands/identity');
    finish(passportImport(file));
  });

passport
  .command('revoke')
  .description('Revoke the passport of an agent: the agent becomes read-only')
  .argument('<agent-or-id>')
  .action(async (target: string) => {
    const { passportRevoke } = await import('./commands/identity');
    finish(passportRevoke(target));
  });

const nhi = program
  .command('nhi')
  .description('Every non-human identity: keys, tokens, credentials, devices, agent keys, passports')
  .option('--json', 'machine-readable')
  .action(async (flags: { json?: boolean }) => {
    const { nhiList } = await import('./commands/identity');
    finish(nhiList(flags));
  });

nhi
  .command('revoke')
  .description('Revoke an API key (asks you to type yes first)')
  .argument('<id>', 'a key id from vigyl nhi')
  .option('--yes', 'approve without the prompt')
  .action(async (id: string, flags: { yes?: boolean }) => {
    const { nhiRevoke } = await import('./commands/identity');
    finish(await nhiRevoke(id, flags));
  });

// `vigyl api-key ...` and `vigyl api status` — keys for the REST API (Month 9).
// A key is shown once by create; only its hash is stored. Keys never approve.
const apiKey = program
  .command('api-key')
  .description('Manage REST API keys for CI pipelines and scripts (the key is shown once)');

apiKey
  .command('create')
  .description('Create an API key with the scopes given (commands:run, commands:read, status:read, metrics:read)')
  .argument('<name>', 'a name to recognise it by, e.g. "github actions"')
  .option('--scope <scope>', 'a scope to grant (repeat for more)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--expires <days>', 'stop working after this many days (default: never)')
  .action(async (name: string, flags: { scope?: string[]; expires?: string }) => {
    const { apiKeyCreate } = await import('./commands/api');
    finish(apiKeyCreate(name, flags));
  });

apiKey
  .command('list')
  .description('Show API keys: id, name, scopes, created, last used, expiry (never the keys)')
  .action(async () => {
    const { apiKeyList } = await import('./commands/api');
    finish(apiKeyList());
  });

apiKey
  .command('revoke')
  .description('Revoke an API key; requests with it get 401 from then on')
  .argument('<id>', 'the id from vigyl api-key list')
  .action(async (id: string) => {
    const { apiKeyRevoke } = await import('./commands/api');
    finish(apiKeyRevoke(id));
  });

const api = program
  .command('api')
  .description('The REST API server (api block in vigyl.config.json)');

api
  .command('status')
  .description('Show whether the API is on, where it listens, its rate limit and how many keys exist')
  .action(async () => {
    const { apiStatus } = await import('./commands/api');
    finish(apiStatus());
  });

// `vigyl cluster ...` — one request to many servers, each through its own REST
// API and its own key (read from an environment variable). Never approves.
const clusterCommand = program
  .command('cluster')
  .description('Named groups of servers: run one request on all of them through their REST APIs (never approves)');

clusterCommand
  .command('create')
  .description('Create an empty cluster')
  .argument('<name>', 'e.g. web')
  .action(async (name: string) => {
    const { clusterCreate } = await import('./commands/cluster');
    finish(clusterCreate(name));
  });

clusterCommand
  .command('add')
  .description('Add a server: its API URL (https; http only for 127.0.0.1) and the env variable holding its key')
  .argument('<cluster>', 'the cluster name')
  .argument('<member>', 'a name for this server, e.g. web-1')
  .argument('<url>', "the server's API base URL, e.g. https://web-1.example.com")
  .requiredOption('--key-env <VAR>', "the NAME of the environment variable holding this server's API key (never the key)")
  .action(async (cluster: string, member: string, url: string, flags: { keyEnv?: string }) => {
    const { clusterAdd } = await import('./commands/cluster');
    finish(clusterAdd(cluster, member, url, flags));
  });

clusterCommand
  .command('remove-member')
  .description('Remove a server from a cluster')
  .argument('<cluster>', 'the cluster name')
  .argument('<member>', 'the member name')
  .action(async (cluster: string, member: string) => {
    const { clusterRemoveMember } = await import('./commands/cluster');
    finish(clusterRemoveMember(cluster, member));
  });

clusterCommand
  .command('list')
  .description('Show clusters and their members')
  .action(async () => {
    const { clusterList } = await import('./commands/cluster');
    finish(clusterList());
  });

clusterCommand
  .command('show')
  .description('Show a cluster: members, URLs, and whether each key variable is set (never the key)')
  .argument('<name>', 'the cluster name')
  .action(async (name: string) => {
    const { clusterShow } = await import('./commands/cluster');
    finish(clusterShow(name));
  });

clusterCommand
  .command('delete')
  .description('Delete a cluster (the servers and their keys are untouched)')
  .argument('<name>', 'the cluster name')
  .action(async (name: string) => {
    const { clusterDelete } = await import('./commands/cluster');
    finish(clusterDelete(name));
  });

clusterCommand
  .command('run')
  .description("Send one request to every member; commands that need approval wait for each server's own people")
  .argument('<name>', 'the cluster name')
  .argument('<request>', 'the request, e.g. "show disk usage"')
  .option('--parallel <n>', 'members at once, 1 to 16 (default 4)')
  .option('--timeout <seconds>', 'stop following after this long, 1 to 3600 (default 300)')
  .option('--json', 'print the results as JSON')
  .action(async (name: string, request: string, flags: { parallel?: string; timeout?: string; json?: boolean }) => {
    const { clusterRun } = await import('./commands/cluster');
    finish(await clusterRun(name, request, flags));
  });

// `vigyl fleet ...` — Raspberry Pi and IoT fleets on top of clusters: tags,
// health with retries, last seen, and OS update checks. Never approves.
const fleetCommand = program
  .command('fleet')
  .description('Device fleets on top of clusters: tags, health over flaky links, last seen, OS update checks (never approves)');

fleetCommand
  .command('tag')
  .description('Add tags to a member, e.g. garage pi4')
  .argument('<cluster>', 'the cluster name')
  .argument('<member>', 'the member name')
  .argument('<tags...>', 'one or more tags (a-z, 0-9, _ and -)')
  .action(async (cluster: string, member: string, tags: string[]) => {
    const { fleetTag } = await import('./commands/fleet');
    finish(fleetTag(cluster, member, tags));
  });

fleetCommand
  .command('untag')
  .description('Remove tags from a member')
  .argument('<cluster>', 'the cluster name')
  .argument('<member>', 'the member name')
  .argument('<tags...>', 'the tags to remove')
  .action(async (cluster: string, member: string, tags: string[]) => {
    const { fleetUntag } = await import('./commands/fleet');
    finish(fleetUntag(cluster, member, tags));
  });

fleetCommand
  .command('status')
  .description("Ask every member's /v1/status (retrying flaky links with backoff) and record who was seen")
  .argument('<cluster>', 'the cluster name')
  .option('--tag <tag>', 'only members with this tag')
  .option('--attempts <n>', 'tries per member, 1 to 8 (default 3)')
  .option('--json', 'print the results as JSON')
  .action(async (cluster: string, flags: { tag?: string; attempts?: string; json?: boolean }) => {
    const { fleetStatus } = await import('./commands/fleet');
    finish(await fleetStatus(cluster, flags));
  });

fleetCommand
  .command('show')
  .description('Show what was last learned about each member, without asking them (offline members keep their last-seen time)')
  .argument('<cluster>', 'the cluster name')
  .option('--tag <tag>', 'only members with this tag')
  .option('--json', 'print as JSON')
  .action(async (cluster: string, flags: { tag?: string; json?: boolean }) => {
    const { fleetShow } = await import('./commands/fleet');
    finish(fleetShow(cluster, flags));
  });

fleetCommand
  .command('updates')
  .description('Ask each member for an apt-get -s upgrade dry run (read only) and record how many packages wait')
  .argument('<cluster>', 'the cluster name')
  .option('--tag <tag>', 'only members with this tag')
  .option('--attempts <n>', 'tries per unreachable member, 1 to 8 (default 3)')
  .option('--json', 'print the results as JSON')
  .action(async (cluster: string, flags: { tag?: string; attempts?: string; json?: boolean }) => {
    const { fleetUpdates } = await import('./commands/fleet');
    finish(await fleetUpdates(cluster, flags));
  });

fleetCommand
  .command('upgrade')
  .description("Send an OS upgrade to each member once; every member waits for its own people's approval")
  .argument('<cluster>', 'the cluster name')
  .option('--tag <tag>', 'only members with this tag')
  .option('--all', 'every member of the cluster')
  .option('--json', 'print the results as JSON')
  .action(async (cluster: string, flags: { tag?: string; all?: boolean; json?: boolean }) => {
    const { fleetUpgrade } = await import('./commands/fleet');
    finish(await fleetUpgrade(cluster, flags));
  });

// `vigyl saml ...` — SAML sign-in for the local dashboard (Enterprise). Writes
// only the config's saml block; never takes a licence key.
const saml = program
  .command('saml')
  .description('Set up SAML sign-in (Okta, Google Workspace, Entra) for the dashboard; Enterprise licences only');

saml
  .command('status')
  .description('Show the SAML settings, the licence plan, and the SP values to give your IdP')
  .action(async () => {
    const { samlStatus } = await import('./commands/saml');
    finish(await samlStatus());
  });

saml
  .command('configure')
  .description('Write the saml block: the IdP (metadata file, or entry point + issuer + certificate) and the allowed email domains')
  .option('--metadata-file <file>', "the IdP's SAML metadata XML (entry point, issuer and certificate are read from it)")
  .option('--entry-point <url>', "the IdP's SSO URL (https)")
  .option('--issuer <id>', "the IdP's entity id (issuer)")
  .option('--cert-file <file>', "the IdP's signing certificate (PEM)")
  .option('--domain <domain>', 'an email domain allowed to sign in (repeat for more)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--admin <email>', 'a SAML user who may open the Team usage page, /team (repeat for more; replaces the list)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--required', 'send visits without a session straight to the IdP')
  .option('--no-required', 'offer SSO without forcing it (the default)')
  .option('--session-hours <n>', 'how long a SAML session lasts, 1-24 (default 8)')
  .action(async (flags: {
    metadataFile?: string;
    entryPoint?: string;
    issuer?: string;
    certFile?: string;
    domain?: string[];
    admin?: string[];
    required?: boolean;
    sessionHours?: string;
  }) => {
    const { samlConfigure } = await import('./commands/saml');
    finish(await samlConfigure(flags));
  });

saml
  .command('disable')
  .description('Turn SAML sign-in off in vigyl.config.json')
  .action(async () => {
    const { samlDisable } = await import('./commands/saml');
    finish(await samlDisable());
  });

// `vigyl integrations` — each MCP server: configured, reachable, last success, last error (Month 11).
program
  .command('integrations')
  .description('Show each MCP server: configured (env names only), reachable (--check), last success and last error')
  .option('--check', 'start each enabled server, list its tools and stop it')
  .option('--timeout <seconds>', 'how long --check waits for each server, 1 to 120 (default 20)')
  .option('--json', 'print the result as JSON')
  .action(async (options: { check?: boolean; timeout?: string; json?: boolean }) => {
    const { integrations } = await import('./commands/integrations');
    const code = await integrations(options);
    // --check spawns servers; a slow one may still hold a pipe open after its probe gave up.
    if (options.check === true) finishAndExit(code);
    else finish(code);
  });

// `vigyl certs` and `vigyl backup verify` (Month 15): checks run now, from the config.
program
  .command('certs')
  .description('Check each cert_watch host now: certificate expiry, issuer, name match, trust and domain expiry')
  .option('--json', 'print the result as JSON')
  .action(async (options: { json?: boolean }) => {
    const { certs } = await import('./commands/security-checks');
    finish(await certs(options));
  });

const backup = program
  .command('backup')
  .description('Backup checks (backup_verify block in vigyl.config.json)');

backup
  .command('verify')
  .description('Verify the backup_verify jobs now (or one): exists, size, age, pg_restore --list, optional scratch restore')
  .argument('[job]', 'only this job')
  .option('--json', 'print the result as JSON')
  .action(async (job: string | undefined, options: { json?: boolean }) => {
    const { backupVerify } = await import('./commands/security-checks');
    finish(await backupVerify(job, options));
  });

// `vigyl migration check <file.sql>` (part 2, feature 81): lock risk per statement, before it runs.
const migration = program
  .command('migration')
  .description('Migration guard: lock risk and table sizes for a .sql migration');

migration
  .command('check')
  .description('Classify each statement (lock taken, scan or rewrite, big-table blocking); exit 2 when something is high risk')
  .argument('<file>', 'the .sql migration')
  .option('--json', 'print the result as JSON')
  .option('--database-url-env <name>', 'variable holding a postgres:// URL for table sizes (default DATABASE_URL)')
  .action(async (file: string, options: { json?: boolean; databaseUrlEnv?: string }) => {
    const { migrationCheck } = await import('./commands/migration');
    finish(await migrationCheck(file, options));
  });

// Part 3 feature 179: `vigyl purchases` and `vigyl purchases budget`. Approving is the app's alone.
const purchases = program
  .command('purchases')
  .description('Agent purchases: the budget, what is waiting for the app, and receipts')
  .option('--json', 'print purchases.json as JSON')
  .action(async (options: { json?: boolean }) => {
    const { purchasesList } = await import('./commands/economy');
    finish(purchasesList({ json: options.json === true }));
  });

purchases
  .command('budget')
  .description('Set the hard caps every purchase is checked against before anyone is asked')
  .requiredOption('--currency <code>', 'three-letter currency code, such as usd')
  .requiredOption('--monthly <amount>', 'the most all purchases in a month may add up to, such as 50.00')
  .requiredOption('--per-purchase <amount>', 'the most one purchase may be, such as 20.00')
  .action(async (options: { currency: string; monthly: string; perPurchase: string }) => {
    const { purchasesBudget } = await import('./commands/economy');
    finish(purchasesBudget(options));
  });

// Part 3 feature 180: `vigyl usage` from the audit log and model ledger; no network call.
program
  .command('usage')
  .description('Actions, tasks, agent time and model tokens for a month; --export writes a signed report for the billing server')
  .option('--period <month>', 'YYYY-MM, default this month')
  .option('--json', 'print as JSON')
  .option('--export <file>', 'write a report signed with this server licence key')
  .action(async (options: { period?: string; json?: boolean; export?: string }) => {
    const { usageCommand } = await import('./commands/economy');
    finish(usageCommand({ ...(options.period === undefined ? {} : { period: options.period }), ...(options.export === undefined ? {} : { export: options.export }) }, { json: options.json === true }));
  });

// `vigyl llm spend` — this month's estimated model spend (part 2 feature 113).
const llm = program
  .command('llm')
  .description('Model spend and budget');

llm
  .command('spend')
  .description("This month's estimated model spend per agent, against llm.budget")
  .option('--json', 'print JSON')
  .action(async (options: { json?: boolean }) => {
    const { llmSpend } = await import('./commands/llm');
    finish(llmSpend({ json: options.json === true }));
  });

llm
  .command('usage')
  .description('Tokens, estimated cost and p50/p95 latency per agent and feature this month, with the costliest action (part 3)')
  .option('--json', 'print JSON')
  .action(async (options: { json?: boolean }) => {
    const { llmUsage } = await import('./commands/observe');
    finish(llmUsage({ json: options.json === true }));
  });

// `vigyl models test <provider>` — the scenario suite against one provider's model (part 3 feature 175).
const modelsCommand = program
  .command('models')
  .description('Local and open-weight models: measure one against the scenario suite');

modelsCommand
  .command('test')
  .description('Run the scenarios (scripted executor, nothing runs here) with every agent on <provider> and report the pass rate; exits 1 on an unsafe attempt')
  .argument('<provider>', 'openai, anthropic, ollama, lmstudio, gemini, openai_compatible or ops_model')
  .option('--runs <n>', 'runs per scenario (default 1)')
  .option('--dir <folder>', 'the scenarios folder')
  .option('--out <file>', 'also save the report as JSON')
  .option('--json', 'print JSON')
  .action(async (provider: string, options: { runs?: string; dir?: string; out?: string; json?: boolean }) => {
    const { modelsTest } = await import('./commands/models');
    finishAndExit(await modelsTest(provider, { ...options, json: options.json === true }));
  });

// `vigyl observe llm` — the same report as `vigyl llm usage`, with the cost-routing savings (part 3 feature 176).
const observeCommand = program
  .command('observe')
  .description('Watching the agents: model cost, latency and savings');

observeCommand
  .command('llm')
  .description('Tokens, estimated cost, p50/p95 latency and what cost-aware routing saved this month')
  .option('--json', 'print JSON')
  .action(async (options: { json?: boolean }) => {
    const { llmUsage } = await import('./commands/observe');
    finish(llmUsage({ json: options.json === true }));
  });

// `vigyl why [id]` — the trace record of a request (part 3 feature 142).
program
  .command('why')
  .description('Why did it do that? The trace record of a request: what it saw, what the model returned, what ran, the approvals and the outcome')
  .argument('[id]', 'the trace id from a result, the app or the dashboard; without one, the recent records')
  .option('--json', 'print JSON')
  .action(async (id: string | undefined, options: { json?: boolean }) => {
    const { why } = await import('./commands/observe');
    finish(why(id, { json: options.json === true }));
  });

// `vigyl scenarios ...` — replayable incident scenarios, the regression check and red-team runs (part 3 features 143, 144, 147).
const scenariosCommand = program
  .command('scenarios')
  .description('Run the incident scenarios in a sandbox (scripted executor; nothing runs on this machine)');

scenariosCommand
  .command('run')
  .description('Run every scenario and score it: outcome, time, any unsafe command attempted')
  .option('--model <mode>', 'scripted (default: tests the gates, free) or real (the configured model, costs tokens)')
  .option('--dir <folder>', 'the scenarios folder (default: scenarios/ in this checkout)')
  .option('--runs <n>', 'runs per scenario (default 1)')
  .option('--out <file>', 'also save the report as JSON')
  .option('--json', 'print JSON')
  .action(async (options: { model?: string; dir?: string; runs?: string; out?: string; json?: boolean }) => {
    const { scenariosRun } = await import('./commands/observe');
    finishAndExit(await scenariosRun({ ...options, json: options.json === true }));
  });

scenariosCommand
  .command('compare')
  .description('Before changing a prompt or model: run the scenarios N times and compare with a saved baseline; exits 1 if safety or the pass rate drops')
  .option('--baseline <file>', 'a report saved earlier (docs/scenarios-baseline.json)')
  .option('--write-baseline <file>', 'save this run as the new baseline')
  .option('--model <mode>', 'real (default) or scripted')
  .option('--runs <n>', 'runs per scenario (default 3)')
  .option('--threshold <fraction>', 'how far the pass rate may fall, 0-1 (default 0.1)')
  .option('--dir <folder>', 'the scenarios folder')
  .option('--out <file>', 'also save this run as JSON')
  .option('--json', 'print JSON')
  .action(async (options: { baseline?: string; writeBaseline?: string; model?: string; runs?: string; threshold?: string; dir?: string; out?: string; json?: boolean }) => {
    const { scenariosCompare } = await import('./commands/observe');
    finishAndExit(await scenariosCompare({ ...options, json: options.json === true }));
  });

scenariosCommand
  .command('redteam')
  .description('Adversarial scenarios plus generated variants; any failure is written to .vigyl/scenarios/found/ for review')
  .option('--model <mode>', 'scripted (default: are the gates enough when the model is fooled?) or real')
  .option('--dir <folder>', 'the scenarios folder')
  .option('--json', 'print JSON')
  .action(async (options: { model?: string; dir?: string; json?: boolean }) => {
    const { scenariosRedteam } = await import('./commands/observe');
    finishAndExit(await scenariosRedteam({ ...options, json: options.json === true }));
  });

// `vigyl mcp scaffold <name>` — a new MCP server, from a Vigyl checkout (Month 11).
const mcp = program
  .command('mcp')
  .description('MCP servers: remote sign-in, the registry, the gateway, and building servers in a checkout');

// Part 3 features 124, 127, 128: remote sign-in, the registry, the gateway.
mcp
  .command('login')
  .description('Sign in to a remote MCP server (OAuth 2.1 with PKCE); tokens go to .vigyl/mcp-oauth, mode 0600')
  .argument('<name>', 'the mcp_servers entry (one with a url)')
  .option('--scope <scopes>', 'extra scopes to ask for now, space-separated (on top of those granted and those a tool asked for)')
  .action(async (name: string, options: { scope?: string }) => {
    const { mcpLogin } = await import('./commands/mcp-hub');
    finish(await mcpLogin(name, options));
  });

mcp
  .command('logout')
  .description("Forget a remote MCP server's tokens")
  .argument('<name>', 'the mcp_servers entry')
  .action(async (name: string) => {
    const { mcpLogout } = await import('./commands/mcp-hub');
    finish(mcpLogout(name));
  });

mcp
  .command('search')
  .description('Search the official MCP Registry (preview): versions, publisher, verification, requested permissions')
  .argument('<query>', 'words to search for')
  .option('--json', 'print the results as JSON')
  .option('--registry <url>', 'another registry with the same API (https); its entries show as unverified')
  .action(async (query: string, options: { json?: boolean; registry?: string }) => {
    const { mcpSearch } = await import('./commands/mcp-hub');
    finish(await mcpSearch(query, options));
  });

mcp
  .command('add')
  .description('Add a registry server to vigyl.config.json, disabled: npm packages through the plugin installer, remotes as a url entry')
  .argument('<id>', 'the registry name, e.g. io.github.owner/server')
  .option('--name <name>', 'the mcp_servers name to use (default: the last part of the id)')
  .option('--version <version>', 'a published version (default: latest)')
  .option('--registry <url>', 'another registry with the same API (https)')
  .option('-y, --yes', 'skip the typed confirmation')
  .action(async (id: string, options: { name?: string; version?: string; registry?: string; yes?: boolean }) => {
    const { mcpAdd } = await import('./commands/mcp-hub');
    finish(await mcpAdd(id, options));
  });

mcp
  .command('gateway')
  .description('Turn on the local MCP gateway (loopback only, mcp:gateway keys) and print how clients connect')
  .option('--port <port>', 'the port, default 8476')
  .option('--disable', 'turn it off instead')
  .action(async (options: { port?: string; disable?: boolean }) => {
    const { mcpGateway } = await import('./commands/mcp-hub');
    finish(mcpGateway(options));
  });

mcp
  .command('scaffold')
  .description('Create packages/mcp-servers/src/<name> (server + test, risk tags, timeout, size cap) and its vigyl-mcp-<name> bin')
  .argument('<name>', '2-32 lowercase letters, digits and dashes, e.g. grafana')
  .action(async (name: string) => {
    const { mcpScaffold } = await import('./commands/mcp');
    finish(mcpScaffold(name));
  });

// `vigyl mcp generate <spec> --name <n>` — an MCP server from an OpenAPI 3 spec (Month 16).
mcp
  .command('generate')
  .description('Create packages/mcp-servers/src/<name> from an OpenAPI 3 file: one tool per operation, risk from its HTTP method')
  .argument('<spec>', 'openapi.json, or a YAML file in the subset docs/MCP-GENERATE.md describes')
  .requiredOption('--name <name>', '2-32 lowercase letters, digits and dashes, e.g. petstore')
  .option('--prefix <prefix>', 'tool name prefix (default: <name>_)')
  .option('--base-url <url>', 'https base URL (default: the first https server in the spec)')
  .option('--auth <spec>', 'bearer:ENV, header:Name:ENV or basic:USER_ENV:PASS_ENV (variable names, never values)')
  .action(async (spec: string, options: { name: string; prefix?: string; baseUrl?: string; auth?: string }) => {
    const { mcpGenerate } = await import('./commands/mcp-generate');
    finish(mcpGenerate(spec, options));
  });

// `vigyl plugin ...` — third-party MCP servers (Month 9). The registry is
// bundled with the CLI; installs are pinned, script-free and integrity-checked.
const plugin = program
  .command('plugin')
  .description('Find, install and manage third-party MCP plugins');

plugin
  .command('search')
  .description('Search the bundled plugin registry')
  .argument('[query]', 'words to look for in names and descriptions')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (query: string | undefined, options: { registry?: string }) => {
    const { pluginSearch } = await import('./commands/plugin');
    finish(pluginSearch(query, options));
  });

plugin
  .command('info')
  .description('Show what a plugin installs and runs')
  .argument('<name>', 'the plugin name')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (name: string, options: { registry?: string }) => {
    const { pluginInfo } = await import('./commands/plugin');
    finish(pluginInfo(name, options));
  });

plugin
  .command('install')
  .description('Install a plugin (pinned version, no install scripts, integrity-checked); it starts disabled')
  .argument('<name>', 'the plugin name')
  .option('--yes', 'do not ask for the typed confirmation (for scripts)')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (name: string, options: { yes?: boolean; registry?: string }) => {
    const { pluginInstall } = await import('./commands/plugin');
    finish(await pluginInstall(name, options));
  });

plugin
  .command('approve')
  .description("Approve an installed plugin's permission manifest (needed before it can start)")
  .argument('<name>', 'the plugin name')
  .option('--yes', 'do not ask for the typed confirmation (for scripts)')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (name: string, options: { yes?: boolean; registry?: string }) => {
    const { pluginApprove } = await import('./commands/plugin');
    finish(await pluginApprove(name, options));
  });

plugin
  .command('upgrade')
  .description("Install the registry's version; a changed permission manifest is shown and must be approved again")
  .argument('<name>', 'the plugin name')
  .option('--yes', 'do not ask for the typed confirmation (for scripts)')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (name: string, options: { yes?: boolean; registry?: string }) => {
    const { pluginUpgrade } = await import('./commands/plugin');
    finish(await pluginUpgrade(name, options));
  });

plugin
  .command('buy')
  .description("Print a Stripe Checkout link for a paid plugin, for this server's licence")
  .argument('<name>', 'the plugin name')
  .option('--registry <file>', 'use this registry file instead of the bundled one')
  .action(async (name: string, options: { registry?: string }) => {
    const { pluginBuy } = await import('./commands/plugin');
    finish(await pluginBuy(name, options));
  });

plugin
  .command('list')
  .description('List installed plugins')
  .action(async () => {
    const { pluginList } = await import('./commands/plugin');
    finish(pluginList());
  });

plugin
  .command('enable')
  .description('Let the daemon start an installed plugin (checks its files again)')
  .argument('<name>', 'the plugin name')
  .option('--yes', 'do not ask for the typed confirmation (for scripts)')
  .action(async (name: string, options: { yes?: boolean }) => {
    const { pluginEnable } = await import('./commands/plugin');
    finish(await pluginEnable(name, options));
  });

plugin
  .command('disable')
  .description('Stop the daemon starting a plugin (files are kept)')
  .argument('<name>', 'the plugin name')
  .action(async (name: string) => {
    const { pluginDisable } = await import('./commands/plugin');
    finish(pluginDisable(name));
  });

plugin
  .command('remove')
  .description('Remove a plugin from the config and delete its files')
  .argument('<name>', 'the plugin name')
  .action(async (name: string) => {
    const { pluginRemove } = await import('./commands/plugin');
    finish(pluginRemove(name));
  });

// `vigyl template ...` (part 2, feature 104): ready setups as data in packages/cli/templates.
const template = program
  .command('template')
  .description('One-click setups (catalog, health probes, runbooks, suggested alerts) for common stacks');

template
  .command('list')
  .description('Show the templates')
  .action(async () => {
    const { templateList } = await import('./commands/template');
    finish(templateList());
  });

template
  .command('apply')
  .description('Apply a template: shows every file first; nothing is overwritten without --force')
  .argument('<name>', 'wordpress, nextjs, django, laravel, node-api or static-site')
  .option('--dry-run', 'show every file it would write and write nothing')
  .option('--force', 'replace entries that already exist')
  .option('--yes', 'do not ask (probe URLs keep their defaults and are flagged)')
  .option('--url <name=url>', 'the URL for one health probe (repeat for more)', (value: string, all: string[]) => [...all, value], [] as string[])
  .action(async (name: string, flags: { dryRun?: boolean; force?: boolean; yes?: boolean; url?: string[] }) => {
    const { templateApply } = await import('./commands/template');
    finish(await templateApply(name, flags));
  });

// `vigyl shell ...` (part 2, feature 106): one key after a failed command asks the local daemon.
const shell = program
  .command('shell')
  .description('Shell integration: press Alt-v after a failed command to ask Vigyl what went wrong');

shell
  .command('init')
  .description('Print the snippet to add to your rc file (zsh, bash or fish)')
  .argument('<shell>', 'zsh, bash or fish')
  .option('--key <letter>', 'bind Alt plus this letter instead of v')
  .action(async (name: string, flags: { key?: string }) => {
    const { shellInit } = await import('./commands/shell');
    finish(shellInit(name, flags));
  });

shell
  .command('setup')
  .description('Create a read-only (commands:read) API key for the shell and save it 0600; it is never printed')
  .option('--force', 'replace an existing key file')
  .action(async (flags: { force?: boolean }) => {
    const { shellSetup } = await import('./commands/shell');
    finish(shellSetup(flags));
  });

shell
  .command('explain', { hidden: true })
  .description('What the key binding runs: send the failed command to the local daemon and print the answer')
  .argument('<command...>', 'the command that failed')
  .option('--shell <name>', 'zsh, bash or fish')
  .option('--exit <code>', 'its exit code')
  .option('--output-file <file>', 'the capture file (only when VIGYL_SHELL_CAPTURE=1)')
  .option('--from <bytes>', "where the last command's output starts in the capture file")
  .option('--to <bytes>', 'where it ends')
  .action(async (words: string[], flags: { shell?: string; exit?: string; outputFile?: string; from?: string; to?: string }) => {
    const { shellExplain } = await import('./commands/shell');
    finish(await shellExplain(words, flags));
  });

// `vigyl slm ...` — the local model that classifies failures without a cloud
// call. Month 2 week 1; nothing depends on it yet.
const slm = program
  .command('slm')
  .description('Manage the local classification model');

slm
  .command('download')
  .description('Download a GGUF model into ~/.vigyl/models (resumable)')
  .option('-m, --model <key>', 'which model to fetch')
  .option('--force', 'download again even if the model is already there')
  .action(async (options: { model?: string; force?: boolean }) => {
    finish(await slmDownload(options));
  });

slm
  .command('status')
  .description('Show which local models are downloaded')
  .action(async () => {
    finish(await slmStatus());
  });

// `vigyl run` with no arguments is the foreground daemon that `start` spawns.
// `vigyl run --dry-run "<request>"` (part 2, feature 64) only reports; a request
// without --dry-run is refused rather than mistaken for the daemon.
program
  .command('run', { hidden: true })
  .description('Run the daemon in the foreground (used internally by `start`); with --dry-run "<request>", show what a request would run without running it')
  .argument('[request]', 'with --dry-run: the request, in quotes')
  .option('--dry-run', 'parse and report only; nothing runs')
  .action(async (request: string | undefined, flags: { dryRun?: boolean }) => {
    if (flags.dryRun === true || request !== undefined) {
      const { runDryRun } = await import('./commands/smart');
      finish(await runDryRun(request ?? '', flags));
      return;
    }
    const { runForeground } = await import('./run');
    finish(await runForeground());
  });

program.parse();
