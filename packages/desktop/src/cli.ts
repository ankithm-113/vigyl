/**
 * Finding and running the installed `vigyl` CLI.
 *
 * Every call goes through execFile with an argument array: no shell, no string
 * a path or a setting could break out of. The app never runs node-pty or a
 * command of its own; starting and stopping the daemon is the CLI's job, and
 * anything a user wants run goes through the daemon's approval rules in the
 * dashboard terminal.
 *
 * A GUI app on macOS does not get the login shell's PATH (it gets
 * /usr/bin:/bin:/usr/sbin:/sbin), so `vigyl` is looked for in known places,
 * and the directory it was found in is put first on PATH for the child: the
 * vigyl script starts with `#!/usr/bin/env node`, and the node it means is the
 * one installed beside it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import type { Settings } from './settings';

export const INSTALL_HINT = 'npm install -g @vigylx/cli';

export interface ExecFileOptions {
  cwd?: string;
  timeout: number;
  env: NodeJS.ProcessEnv;
  windowsHide: true;
  shell: false;
  maxBuffer: number;
}

export interface ExecFileResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the process could not be started or was killed (timeout). */
  error?: string;
}

export type ExecFileFn = (file: string, args: readonly string[], options: ExecFileOptions) => Promise<ExecFileResult>;

export const realExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve) => {
    nodeExecFile(file, [...args], options, (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errText = String(stderr ?? '');
      if (err === null) {
        resolve({ code: 0, stdout: out, stderr: errText });
        return;
      }
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
      if (typeof e.code === 'number') {
        resolve({ code: e.code, stdout: out, stderr: errText });
        return;
      }
      resolve({
        code: -1,
        stdout: out,
        stderr: errText,
        error: e.killed === true ? 'timed out' : String(e.code ?? e.signal ?? e.message),
      });
    });
  });

export interface CliDeps {
  platform: NodeJS.Platform;
  homedir: string;
  env: NodeJS.ProcessEnv;
  /** True if the path is a file (and, on POSIX, executable when `executable`). */
  isFile: (file: string, executable: boolean) => boolean;
  execFile: ExecFileFn;
}

export function realIsFile(file: string, executable: boolean): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (executable && process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function realCliDeps(): CliDeps {
  return { platform: process.platform, homedir: os.homedir(), env: process.env, isFile: realIsFile, execFile: realExecFile };
}

/** How to run the CLI: command plus the arguments that come before ours. */
export interface CliCommand {
  command: string;
  prefixArgs: string[];
  /** Directories put first on PATH for the child (node's home). */
  pathDirs: string[];
  /** Where it was found, for the About box and the logs. */
  source: string;
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Folders that commonly hold a global `vigyl` and `node`, in search order. */
export function knownBinDirs(deps: Pick<CliDeps, 'platform' | 'homedir' | 'env'>): string[] {
  const p = pathFor(deps.platform);
  if (deps.platform === 'win32') {
    const programFiles = deps.env['ProgramFiles'] ?? 'C:' + p.sep + 'Program Files';
    return [p.join(programFiles, 'nodejs')];
  }
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin'];
  const xdg = deps.env['XDG_DATA_HOME'];
  if (xdg !== undefined && p.isAbsolute(xdg)) dirs.push(p.join(xdg, 'fnm', 'aliases', 'default', 'bin'));
  dirs.push(p.join(deps.homedir, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'));
  if (deps.platform === 'darwin') {
    dirs.push(p.join(deps.homedir, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'));
  }
  return dirs;
}

function findNode(settings: Settings, deps: CliDeps, besides: string[]): string | undefined {
  if (settings.nodePath !== undefined) return deps.isFile(settings.nodePath, true) ? settings.nodePath : undefined;
  const p = pathFor(deps.platform);
  const name = deps.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of [...besides, ...knownBinDirs(deps)]) {
    const candidate = p.join(dir, name);
    if (deps.isFile(candidate, true)) return candidate;
  }
  return undefined;
}

/** A .js entry point runs under node; anything else is run directly. */
function commandFor(file: string, source: string, settings: Settings, deps: CliDeps): CliCommand | undefined {
  const p = pathFor(deps.platform);
  if (file.toLowerCase().endsWith('.js')) {
    const node = findNode(settings, deps, []);
    if (node === undefined) return undefined;
    return { command: node, prefixArgs: [file], pathDirs: [p.dirname(node)], source };
  }
  return { command: file, prefixArgs: [], pathDirs: [p.dirname(file)], source };
}

/**
 * Ask npm for its global prefix. npm is a node script too, so it is run from
 * a known folder with that folder on PATH. Skipped on Windows: npm there is
 * npm.cmd, which cannot run without a shell, and the default prefix is known.
 */
async function npmGlobalPrefix(deps: CliDeps): Promise<string | undefined> {
  if (deps.platform === 'win32') {
    const appData = deps.env['APPDATA'];
    return appData !== undefined ? path.win32.join(appData, 'npm') : undefined;
  }
  for (const dir of knownBinDirs(deps)) {
    const npm = path.posix.join(dir, 'npm');
    if (!deps.isFile(npm, true)) continue;
    const result = await deps.execFile(npm, ['prefix', '-g'], {
      timeout: 10_000,
      env: childEnv(deps.env, [dir], deps.platform),
      windowsHide: true,
      shell: false,
      maxBuffer: 64 * 1024,
    });
    const prefix = result.stdout.trim().split(String.fromCharCode(10))[0]?.trim() ?? '';
    if (result.code === 0 && path.posix.isAbsolute(prefix)) return prefix;
  }
  return undefined;
}

export type CliResolution = { ok: true; cli: CliCommand } | { ok: false; reason: string };

/**
 * Order: the path in settings; npm's global prefix; /opt/homebrew/bin;
 * /usr/local/bin; fnm's default alias. The first that exists wins. A path set
 * in settings that does not exist is an error, not a reason to keep looking:
 * the user asked for that one.
 */
export async function resolveCli(settings: Settings, deps: CliDeps): Promise<CliResolution> {
  const p = pathFor(deps.platform);
  if (settings.cliPath !== undefined) {
    const isJs = settings.cliPath.toLowerCase().endsWith('.js');
    if (!deps.isFile(settings.cliPath, !isJs)) {
      return { ok: false, reason: 'The vigyl CLI path in settings does not exist: ' + settings.cliPath };
    }
    const cli = commandFor(settings.cliPath, 'settings', settings, deps);
    if (cli === undefined) return { ok: false, reason: 'Found ' + settings.cliPath + ' but no node to run it with. Set the node path too.' };
    return { ok: true, cli };
  }

  const prefix = await npmGlobalPrefix(deps);
  if (prefix !== undefined) {
    if (deps.platform === 'win32') {
      const entry = p.join(prefix, 'node_modules', '@vigylx', 'cli', 'dist', 'index.js');
      if (deps.isFile(entry, false)) {
        const node = findNode(settings, deps, []);
        if (node !== undefined) return { ok: true, cli: { command: node, prefixArgs: [entry], pathDirs: [p.dirname(node)], source: 'npm prefix' } };
      }
    } else {
      const bin = p.join(prefix, 'bin', 'vigyl');
      if (deps.isFile(bin, true)) return { ok: true, cli: { command: bin, prefixArgs: [], pathDirs: [p.dirname(bin)], source: 'npm prefix' } };
    }
  }

  if (deps.platform !== 'win32') {
    for (const dir of knownBinDirs(deps)) {
      const bin = p.join(dir, 'vigyl');
      if (deps.isFile(bin, true)) return { ok: true, cli: { command: bin, prefixArgs: [], pathDirs: [dir], source: dir } };
    }
  }

  return {
    ok: false,
    reason: 'The vigyl CLI was not found. Install it with: ' + INSTALL_HINT + ' (or set its path in the Vigyl menu).',
  };
}

/** The app's environment for the child, minus Electron's own switches, with node's folder first on PATH. */
export function childEnv(base: NodeJS.ProcessEnv, pathDirs: readonly string[], platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith('ELECTRON_')) continue;
    env[key] = value;
  }
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const existing = env[pathKey] ?? '';
  env[pathKey] = [...pathDirs, ...existing.split(sep).filter((d) => d !== '')].join(sep);
  // The CLI colours output for terminals; the app shows plain text.
  env['NO_COLOR'] = '1';
  env['FORCE_COLOR'] = '0';
  return env;
}

export type CliVerb = 'start' | 'stop' | 'status' | 'dashboard';

const TIMEOUTS: Record<CliVerb, number> = { start: 60_000, stop: 20_000, status: 15_000, dashboard: 15_000 };

/** Run one CLI verb in the workspace folder. Only these four verbs exist. */
export async function runCli(cli: CliCommand, verb: CliVerb, cwd: string, deps: Pick<CliDeps, 'env' | 'platform' | 'execFile'>): Promise<ExecFileResult> {
  const args = [...cli.prefixArgs, verb];
  const result = await deps.execFile(cli.command, args, {
    cwd,
    timeout: TIMEOUTS[verb],
    env: childEnv(deps.env, cli.pathDirs, deps.platform),
    windowsHide: true,
    shell: false,
    maxBuffer: 1024 * 1024,
  });
  if (verb === 'dashboard') {
    // `vigyl dashboard` prints the login link, token included. The app only
    // needs to know it succeeded; the token is read from the owner-only file.
    return { code: result.code, stdout: '', stderr: '', ...(result.error !== undefined ? { error: result.error } : {}) };
  }
  return result;
}

/** Strip escapes and control bytes from CLI output before showing it. */
export function plainText(text: string, maxLength = 2000): string {
  let out = '';
  let i = 0;
  while (i < text.length && out.length < maxLength) {
    const code = text.charCodeAt(i);
    if (code === 27) {
      // ESC [ ... final byte (0x40-0x7e): a colour or cursor sequence.
      i++;
      if (text[i] === '[') {
        i++;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          i++;
          if (c >= 64 && c <= 126) break;
        }
      }
      continue;
    }
    if (code === 10 || code === 9 || (code >= 32 && code !== 127)) out += text[i];
    i++;
  }
  return out.trim();
}
