/**
 * `vigyl dashboard` — print (and optionally open) the login link for the
 * daemon's local dashboard (history, output and a terminal).
 *
 * The link carries a one-time-use-per-session token read from the owner-only
 * file the daemon writes, so only someone who can already read this machine's
 * .vigyl directory can log in. The dashboard listens on 127.0.0.1 only; from
 * another machine the way in is an SSH tunnel.
 */
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import chalk from 'chalk';
import { ConfigError, loadConfig, readDashboardToken, type VigylConfig } from '@vigylx/daemon';
import { isAlive } from '../service';

export interface DashboardCommandOptions {
  open?: boolean;
  loadConfig?: () => VigylConfig;
  /** Injected by tests so nothing is launched. */
  opener?: (url: string) => void;
  isAlive?: (pid: number) => boolean;
}

/** The platform's "open this URL" command. */
export function openerCommand(platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (platform === 'darwin') return { command: 'open', args: [] };
  // start is a cmd builtin; the empty string is the window title it expects.
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '""'] };
  return { command: 'xdg-open', args: [] };
}

function openInBrowser(url: string): void {
  const { command, args } = openerCommand();
  const child = spawn(command, [...args, url], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    console.error(chalk.yellow(`Could not open a browser (${command}). Paste the link instead.`));
  });
  child.unref();
}

export async function dashboard(options: DashboardCommandOptions = {}): Promise<number> {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
    return 1;
  }

  if (!config.dashboard.enabled) {
    console.error(chalk.red('The dashboard is turned off in this config.'));
    console.error(chalk.gray('  Set "dashboard": { "enabled": true } in vigyl.config.json, then restart: vigyl stop && vigyl start'));
    return 1;
  }

  const stateDir = path.join(config.workspace_root, '.vigyl');
  const record = readDashboardToken(stateDir);
  const alive = options.isAlive ?? isAlive;
  if (record === undefined || !alive(record.pid)) {
    console.error(chalk.red('The dashboard is not running.'));
    console.error(chalk.gray('  Start the daemon with: vigyl start'));
    console.error(chalk.gray(`  If it is running, check the log for a dashboard warning (port ${config.dashboard.port} in use?): vigyl logs`));
    return 1;
  }

  const url = `http://127.0.0.1:${record.port}/login?token=${record.token}`;
  console.log(chalk.green('Dashboard and terminal (this machine only):'));
  console.log(url);
  console.log(chalk.gray('  The link logs you in; keep it private.'));
  console.log(
    chalk.gray(
      `  On a remote server, tunnel first: ssh -L ${record.port}:127.0.0.1:${record.port} user@server, then open the link locally.`,
    ),
  );

  if (options.open === true) (options.opener ?? openInBrowser)(url);
  return 0;
}
