/**
 * What the tray does, without Electron: resolve the workspace and the CLI,
 * start, stop, ask for status, and produce the one login URL. main.ts wires
 * this to menus and the window; a script can drive it directly.
 */
import { plainText, resolveCli, runCli, type CliCommand, type CliDeps } from './cli';
import type { Settings } from './settings';
import { readToken, readWorkspace, loginUrl, type TokenDeps, type WorkspaceInfo } from './workspace';

export type DaemonState = 'running' | 'stopped' | 'not-set-up';

export interface Status {
  state: DaemonState;
  /** A sentence for the tray and dialogs when something is missing or wrong. */
  detail: string;
  workspace?: WorkspaceInfo;
  cli?: CliCommand;
}

export interface ControllerDeps {
  cli: CliDeps;
  token?: TokenDeps;
  sleep: (ms: number) => Promise<void>;
}

export interface LoginTarget {
  url: string;
  port: number;
}

export class Controller {
  constructor(
    private settings: Settings,
    private readonly deps: ControllerDeps,
  ) {}

  update(settings: Settings): void {
    this.settings = settings;
  }

  private async setup(): Promise<{ ok: true; workspace: WorkspaceInfo; cli: CliCommand } | { ok: false; detail: string }> {
    if (this.settings.workspace === undefined) {
      return { ok: false, detail: 'Choose the folder where you ran `vigyl init` (Choose workspace...).' };
    }
    const ws = readWorkspace(this.settings.workspace);
    if (!ws.ok) return { ok: false, detail: ws.reason };
    const cli = await resolveCli(this.settings, this.deps.cli);
    if (!cli.ok) return { ok: false, detail: cli.reason };
    return { ok: true, workspace: ws.info, cli: cli.cli };
  }

  async status(): Promise<Status> {
    const s = await this.setup();
    if (!s.ok) return { state: 'not-set-up', detail: s.detail };
    const result = await runCli(s.cli, 'status', s.workspace.configDir, this.deps.cli);
    if (result.error !== undefined) {
      return { state: 'not-set-up', detail: 'Could not run vigyl status: ' + result.error, workspace: s.workspace, cli: s.cli };
    }
    // `vigyl status` exits 0 when running and 1 when not.
    const state: DaemonState = result.code === 0 ? 'running' : 'stopped';
    return { state, detail: state === 'running' ? 'Vigyl is running.' : 'Vigyl is stopped.', workspace: s.workspace, cli: s.cli };
  }

  async start(): Promise<{ ok: boolean; message: string }> {
    const s = await this.setup();
    if (!s.ok) return { ok: false, message: s.detail };
    const result = await runCli(s.cli, 'start', s.workspace.configDir, this.deps.cli);
    const text = plainText(result.stdout + String.fromCharCode(10) + result.stderr);
    if (result.code !== 0) return { ok: false, message: result.error !== undefined ? 'vigyl start ' + result.error : text || 'vigyl start failed.' };
    return { ok: true, message: text || 'Vigyl started.' };
  }

  async stop(): Promise<{ ok: boolean; message: string }> {
    const s = await this.setup();
    if (!s.ok) return { ok: false, message: s.detail };
    const result = await runCli(s.cli, 'stop', s.workspace.configDir, this.deps.cli);
    const text = plainText(result.stdout + String.fromCharCode(10) + result.stderr);
    if (result.code !== 0) return { ok: false, message: result.error !== undefined ? 'vigyl stop ' + result.error : text || 'vigyl stop failed.' };
    return { ok: true, message: text || 'Vigyl stopped.' };
  }

  /**
   * Make sure the dashboard is up and its token written (`vigyl dashboard`
   * exits 0 only then), then build the login URL from the owner-only file.
   * Waits a little after a fresh start: the daemon writes the file once its
   * listener is bound.
   */
  async login(waitMs = 10_000): Promise<{ ok: true; target: LoginTarget; workspace: WorkspaceInfo } | { ok: false; message: string }> {
    const s = await this.setup();
    if (!s.ok) return { ok: false, message: s.detail };
    if (!s.workspace.dashboard.enabled) {
      return { ok: false, message: 'The dashboard is turned off in vigyl.config.json ("dashboard": { "enabled": true } turns it on).' };
    }
    const deadline = Date.now() + waitMs;
    let lastReason = 'The dashboard is not running. Start Vigyl first.';
    for (;;) {
      const check = await runCli(s.cli, 'dashboard', s.workspace.configDir, this.deps.cli);
      if (check.code === 0) {
        const token = readToken(s.workspace, this.deps.token);
        if (token.ok) {
          return { ok: true, target: { url: loginUrl(token.token.port, token.token.token), port: token.token.port }, workspace: s.workspace };
        }
        lastReason = token.reason;
      } else if (check.error !== undefined) {
        lastReason = 'Could not run vigyl dashboard: ' + check.error;
      }
      if (Date.now() >= deadline) return { ok: false, message: lastReason };
      await this.deps.sleep(500);
    }
  }
}
