/**
 * Running an operator's CLI (helm, terraform, pulumi, docker compose) from an
 * MCP server, without a shell and inside the Vigyl workspace.
 *
 * Every call goes through execFile with an argument array, so nothing the
 * model writes is ever parsed by a shell. Every directory or file a tool is
 * given is resolved with realpath and must stay inside VIGYL_WORKSPACE (a
 * symlink pointing out is refused, same rule as security.ts). Every run has a
 * timeout and an output cap, and the child never sees Vigyl's own keys.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { asUntrustedData } from './untrusted';

const NL = String.fromCharCode(10);

/** Under the daemon's 35 s tool timeout, so a slow read comes back as our message. */
export const CLI_READ_TIMEOUT_MS = 30_000;
/** Upgrades, applies and compose runs; the server lets them finish even if the daemon stops waiting. */
export const CLI_CHANGE_TIMEOUT_MS = 15 * 60_000;
export const CLI_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export class CliError extends Error {}

/**
 * Vigyl's own credentials. A built-in server inherits the daemon's environment,
 * and helm, terraform providers and pulumi programs run arbitrary plugin code,
 * so none of these reach the child.
 */
const WITHHELD_ENV = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'TELEGRAM_BOT_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_SIGNING_SECRET',
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_SERVICE_ACCOUNT_FILE',
]);

export function childEnv(
  env: NodeJS.ProcessEnv,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (WITHHELD_ENV.has(name)) continue;
    if (name.startsWith('VIGYL_') && name !== 'VIGYL_WORKSPACE') continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete out[name];
    else out[name] = value;
  }
  return out;
}

/** The workspace, resolved. Asked for at call time so read tools that need no files still work without it. */
export function resolveWorkspace(env: NodeJS.ProcessEnv): string {
  const raw = env.VIGYL_WORKSPACE?.trim();
  if (!raw) throw new CliError('VIGYL_WORKSPACE is not set, so there is no workspace to run in.');
  let real: string;
  try {
    real = fs.realpathSync(raw);
  } catch {
    throw new CliError('VIGYL_WORKSPACE does not exist.');
  }
  if (!fs.statSync(real).isDirectory()) throw new CliError('VIGYL_WORKSPACE is not a directory.');
  return real;
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

/**
 * A path the model gave, resolved inside the workspace. Relative paths are
 * relative to the workspace; absolute ones must already be in it. realpath
 * runs before the check, so `link -> /etc` is caught.
 */
export function confinePath(workspace: string, given: string, kind: 'dir' | 'file' | 'any', label: string): string {
  if (given.length === 0 || given.length > 1024 || given.includes(String.fromCharCode(0))) {
    throw new CliError(label + ' is not a usable path.');
  }
  const candidate = path.resolve(workspace, given);
  if (!inside(workspace, candidate)) throw new CliError(label + ' is outside the workspace.');
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw new CliError(label + ' does not exist inside the workspace.');
  }
  if (!inside(workspace, real)) throw new CliError(label + ' is outside the workspace (it resolves elsewhere).');
  const stat = fs.statSync(real);
  if (kind === 'dir' && !stat.isDirectory()) throw new CliError(label + ' is not a directory.');
  if (kind === 'file' && !stat.isFile()) throw new CliError(label + ' is not a file.');
  return real;
}

/** The path relative to the workspace, for showing to people. */
export function shown(workspace: string, real: string): string {
  const rel = path.relative(workspace, real);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CliOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes?: number;
}

/**
 * Run a binary with an argument array: never a shell. A non-zero exit is a
 * result, not an exception, because terraform's -detailed-exitcode uses 2 for
 * "there are changes".
 */
export function runCli(bin: string, args: readonly string[], options: CliOptions): Promise<CliRun> {
  const seconds = Math.max(1, Math.round(options.timeoutMs / 1000));
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBytes ?? CLI_MAX_OUTPUT_BYTES,
        killSignal: 'SIGKILL',
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(new CliError(bin + ' printed more than ' + Math.round((options.maxBytes ?? CLI_MAX_OUTPUT_BYTES) / 1024 / 1024) + ' MB; stopped.'));
          return;
        }
        if (failure.killed || failure.signal === 'SIGKILL') {
          reject(new CliError(bin + ' did not finish within ' + seconds + ' seconds; stopped.'));
          return;
        }
        if (failure.code === 'ENOENT') {
          reject(new CliError(bin + ' is not installed or not on the PATH.'));
          return;
        }
        if (typeof failure.code === 'number') {
          resolve({ code: failure.code, stdout, stderr });
          return;
        }
        reject(new CliError('Could not run ' + bin + '.'));
      },
    );
    // Nothing is ever typed into these tools; an open stdin would let a prompt hang until the timeout.
    child.stdin?.end();
  });
}

/** The end of a long output, which is where CLIs put the error. */
export function tail(text: string, maxBytes = 4000): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let cut = text.slice(-maxBytes);
  while (Buffer.byteLength(cut, 'utf8') > maxBytes) cut = cut.slice(64);
  return '[... earlier output left out]' + NL + cut;
}

/** A failed run as one message: our sentence, then the CLI's own words fenced as data. */
export function cliFailure(bin: string, run: CliRun): string {
  const said = (run.stderr.trim() || run.stdout.trim()).slice(0, 100_000);
  const head = bin + ' failed (exit ' + run.code + ').';
  return said ? head + NL + asUntrustedData(bin + ' error output', tail(said, 3000)) : head;
}

const SECRET_WORDS = ['password', 'passwd', 'token', 'secret', 'key', 'credential', 'private'];

export function secretName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_WORDS.some((word) => lower.includes(word));
}

/** Replace the value of every key whose name looks like a secret, at any depth. */
export function redactByKey(value: unknown, depth = 0): unknown {
  if (depth > 40) return '[too deep]';
  if (Array.isArray(value)) return value.map((item) => redactByKey(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = secretName(key) && inner !== null && inner !== '' ? '[redacted]' : redactByKey(inner, depth + 1);
    }
    return out;
  }
  return value;
}

const NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/**
 * A name passed as one CLI argument: letters, digits and the extra characters
 * allowed, never starting with '-' (so it cannot be read as a flag) or '.'.
 */
export function isSafeName(value: string, extra: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  const first = value.charAt(0);
  if (!NAME_CHARS.includes(first)) return false;
  for (const char of value) if (!NAME_CHARS.includes(char) && !extra.includes(char)) return false;
  return true;
}

export function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const MAX_TREE_FILES = 5000;
const MAX_TREE_BYTES = 50 * 1024 * 1024;

/** One hash for a file or a whole directory (names and contents), to notice a change between preview and apply. */
export function sha256Tree(target: string): string {
  const hash = createHash('sha256');
  const stat = fs.statSync(target);
  if (stat.isFile()) return sha256File(target);
  let files = 0;
  let bytes = 0;
  const walk = (dir: string, rel: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const name = rel === '' ? entry.name : rel + '/' + entry.name;
      if (entry.isDirectory()) {
        walk(full, name);
      } else if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(full).size;
        if (files > MAX_TREE_FILES || bytes > MAX_TREE_BYTES) throw new CliError('The chart directory is too large to check.');
        hash.update(name);
        hash.update(String.fromCharCode(0));
        hash.update(fs.readFileSync(full));
        hash.update(String.fromCharCode(0));
      }
    }
  };
  walk(target, '');
  return hash.digest('hex');
}

/**
 * Previews waiting for an approved change, held in this server's memory only
 * (a file in the workspace could be edited by anything that runs there). An
 * entry is used once: taken before the change runs, whatever the outcome.
 */
export class PreviewStore<T> {
  private readonly entries = new Map<string, { value: T; created: number }>();

  constructor(private readonly ttlMs: number, private readonly now: () => number = Date.now) {}

  put(value: T): string {
    this.sweep();
    const id = randomBytes(8).toString('hex');
    this.entries.set(id, { value, created: this.now() });
    return id;
  }

  take(id: string): T | undefined {
    this.sweep();
    const entry = this.entries.get(id);
    this.entries.delete(id);
    return entry?.value;
  }

  private sweep(): void {
    const limit = this.now() - this.ttlMs;
    for (const [id, entry] of this.entries) if (entry.created < limit) this.entries.delete(id);
  }
}

export function isPreviewId(value: string): boolean {
  if (value.length !== 16) return false;
  for (const char of value) if (!'0123456789abcdef'.includes(char)) return false;
  return true;
}
