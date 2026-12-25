/**
 * Sandbox for untrusted fixes (part 3 feature 155).
 *
 * With self_heal.sandbox.mode set, a patch the model proposes is tested
 * before it touches the real workspace:
 *
 *   docker: the workspace is COPIED into a fresh container (docker create,
 *     docker cp, docker start --attach), never bind-mounted, so nothing the
 *     command does inside reaches the real files. The container has no
 *     network (--network none), a CPU, memory and process limit, no Linux
 *     capabilities, no-new-privileges, and a timeout after which it is
 *     killed. It is removed afterwards. Every docker call is execFile with an
 *     argument array: no shell sees the command or the paths.
 *   copy: a temporary copy of the workspace on this machine, the same
 *     command run in it through an Executor rooted at the copy (its blocklist
 *     and timeout). There is NO network isolation and no resource limit: it
 *     protects the real files from a bad patch, not the machine from a
 *     hostile command. docs/SANDBOX.md says so.
 *
 * The copy always leaves out .vigyl (device secrets, approvals, backups) and
 * the operator's exclude list (.git by default). The output is mapped back
 * from the copy's paths to the real workspace's, so the failure classifier
 * still finds the file to patch.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Executor } from './executor';
import { logger } from './logger';
import { SecurityLayer } from './security';
import type { SandboxConfig } from './safe-config';
import type { PatchVerifier, SandboxRun, VerifierPatch } from './self-heal';

/** The container path the workspace is copied to. */
export const CONTAINER_WORKSPACE = '/workspace';
/** Output kept from a sandbox run. */
export const MAX_SANDBOX_OUTPUT = 200_000;

export interface FileResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The executable could not be started at all (ENOENT, EACCES). */
  spawnError?: string;
}

export type RunFile = (file: string, args: readonly string[], options: { timeoutMs: number; cwd?: string }) => Promise<FileResult>;

/** execFile, no shell, output capped; never rejects. */
export const runFile: RunFile = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { shell: false, timeout: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const err = String(stderr ?? '');
        if (error === null) {
          resolve({ code: 0, stdout: out, stderr: err, timedOut: false });
          return;
        }
        const detail = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
        if (typeof detail.code === 'string' && (detail.code === 'ENOENT' || detail.code === 'EACCES')) {
          resolve({ code: 127, stdout: out, stderr: err, timedOut: false, spawnError: detail.code });
          return;
        }
        const timedOut = detail.killed === true && detail.signal === 'SIGKILL';
        resolve({ code: typeof detail.code === 'number' ? detail.code : 1, stdout: out, stderr: err, timedOut });
      },
    );
  });

/** Top-level names never copied, whatever the config says. */
const ALWAYS_EXCLUDED = ['.vigyl'];

/**
 * Copy `root` into `dest` (which must not exist yet). Symlinks are copied as
 * links, sockets and devices are skipped, and the excluded top-level names
 * are left out.
 */
export function copyWorkspace(root: string, dest: string, exclude: readonly string[] = []): void {
  const skip = new Set([...ALWAYS_EXCLUDED, ...exclude]);
  fs.cpSync(root, dest, {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
    filter: (source) => {
      const relative = path.relative(root, source);
      if (relative === '') return true;
      const top = relative.split(path.sep)[0] ?? '';
      if (skip.has(top)) return false;
      try {
        const stat = fs.lstatSync(source);
        return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
      } catch {
        return false;
      }
    },
  });
}

/**
 * Write each patch into the copy. The path is validated against the COPY's
 * root (it can never leave it), and only a file that exists there is
 * replaced: the same rule as the real write path.
 */
export function applyToCopy(copyRoot: string, patches: readonly VerifierPatch[]): void {
  const security = new SecurityLayer(copyRoot);
  for (const patch of patches) {
    const target = security.validatePath(patch.relativePath, { mustExist: true, label: 'sandbox patch target' });
    if (!fs.lstatSync(target).isFile()) throw new Error('sandbox patch target is not a regular file: ' + patch.relativePath);
    fs.writeFileSync(target, patch.contents, 'utf-8');
  }
}

/** Replace the copy's root (and the container's) in output with the real workspace's. */
export function mapOutput(text: string, from: readonly string[], to: string): string {
  let out = text;
  for (const root of from) {
    if (root === '') continue;
    out = out.split(root + '/').join(to + '/');
    if (path.sep !== '/') out = out.split(root + path.sep).join(to + path.sep);
    out = out.split(root).join(to);
  }
  return out.length > MAX_SANDBOX_OUTPUT ? out.slice(out.length - MAX_SANDBOX_OUTPUT) : out;
}

/** A fresh, private temp directory for one sandbox run. */
export function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** The docker create argv. Exported so the tests can assert every isolation flag. */
export function dockerCreateArgs(config: Pick<SandboxConfig, 'image' | 'cpus' | 'memory_mb' | 'pids'>, name: string, command: string): string[] {
  return [
    'create',
    '--name', name,
    '--label', 'vigyl.sandbox=1',
    '--network', 'none',
    '--cpus', String(config.cpus),
    '--memory', config.memory_mb + 'm',
    '--memory-swap', config.memory_mb + 'm',
    '--pids-limit', String(config.pids),
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--workdir', CONTAINER_WORKSPACE,
    config.image,
    'sh', '-c', command,
  ];
}

export interface DockerSandboxOptions {
  workspaceRoot: string;
  config: SandboxConfig;
  runFile?: RunFile;
  /** For tests: a fixed container name. */
  name?: () => string;
}

/** Runs `command` in a container holding a copy of the workspace with the patches applied. */
export class DockerSandbox implements PatchVerifier {
  readonly mode = 'docker' as const;
  private readonly run: RunFile;

  constructor(private readonly options: DockerSandboxOptions) {
    this.run = options.runFile ?? runFile;
  }

  async verify(patches: readonly VerifierPatch[], command: string): Promise<SandboxRun> {
    const started = Date.now();
    const { config, workspaceRoot } = this.options;
    const docker = config.docker;
    const name = this.options.name?.() ?? 'vigyl-sbx-' + randomBytes(6).toString('hex');
    const temp = makeTempDir('vigyl-sbx-');
    const copy = path.join(temp, 'workspace');
    const done = (passed: boolean, exitCode: number, output: string, extra: Partial<SandboxRun> = {}): SandboxRun => ({
      mode: 'docker',
      passed,
      exitCode,
      output: mapOutput(output, [copy, CONTAINER_WORKSPACE], workspaceRoot),
      timedOut: false,
      durationMs: Date.now() - started,
      ...extra,
    });
    let created = false;
    try {
      copyWorkspace(workspaceRoot, copy, config.exclude);
      applyToCopy(copy, patches);
      const shortTimeout = 120_000;
      const create = await this.run(docker, dockerCreateArgs(config, name, command), { timeoutMs: shortTimeout });
      if (create.spawnError !== undefined) return done(false, 127, '', { unavailable: 'the docker CLI (' + docker + ') could not be started: ' + create.spawnError });
      if (create.code !== 0) return done(false, create.code, create.stderr, { unavailable: 'docker create failed: ' + firstLine(create.stderr) });
      created = true;
      // "<copy>/." copies the folder's contents, not the folder; the container gets its own files.
      const cp = await this.run(docker, ['cp', copy + path.sep + '.', name + ':' + CONTAINER_WORKSPACE], { timeoutMs: shortTimeout });
      if (cp.code !== 0) return done(false, cp.code, cp.stderr, { unavailable: 'docker cp failed: ' + firstLine(cp.stderr) });
      const start = await this.run(docker, ['start', '--attach', name], { timeoutMs: config.timeout_seconds * 1000 });
      if (start.timedOut) {
        await this.run(docker, ['kill', name], { timeoutMs: 30_000 });
        return done(false, 124, start.stdout + start.stderr, { timedOut: true });
      }
      return done(start.code === 0, start.code, start.stdout + start.stderr);
    } catch (err) {
      return done(false, 1, '', { unavailable: 'the sandbox could not be prepared: ' + (err instanceof Error ? err.message : String(err)) });
    } finally {
      if (created) await this.run(docker, ['rm', '--force', name], { timeoutMs: 60_000 });
      removeQuietly(temp);
    }
  }
}

export interface CopySandboxOptions {
  workspaceRoot: string;
  config: SandboxConfig;
}

/** Runs `command` in a temporary copy of the workspace on this machine. Weaker: no network isolation. */
export class CopySandbox implements PatchVerifier {
  readonly mode = 'copy' as const;

  constructor(private readonly options: CopySandboxOptions) {}

  async verify(patches: readonly VerifierPatch[], command: string): Promise<SandboxRun> {
    const started = Date.now();
    const { config, workspaceRoot } = this.options;
    const temp = makeTempDir('vigyl-copy-');
    const copy = path.join(temp, 'workspace');
    try {
      copyWorkspace(workspaceRoot, copy, config.exclude);
      applyToCopy(copy, patches);
      const executor = new Executor({ workspace_root: copy }, config.timeout_seconds * 1000);
      const result = await executor.execute(command);
      return {
        mode: 'copy',
        passed: result.exitCode === 0,
        exitCode: result.exitCode,
        output: mapOutput(result.cleanOutput, [copy], workspaceRoot),
        timedOut: result.timedOut === true,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        mode: 'copy',
        passed: false,
        exitCode: 1,
        output: '',
        timedOut: false,
        durationMs: Date.now() - started,
        unavailable: 'the copy could not be prepared or run: ' + (err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err)),
      };
    } finally {
      removeQuietly(temp);
    }
  }
}

/** The verifier self_heal.sandbox asks for, or undefined when it is off. */
export function createSandbox(workspaceRoot: string, config: SandboxConfig | undefined, runner?: RunFile): PatchVerifier | undefined {
  if (config === undefined || config.mode === 'off') return undefined;
  if (config.mode === 'docker') return new DockerSandbox({ workspaceRoot, config, ...(runner === undefined ? {} : { runFile: runner }) });
  return new CopySandbox({ workspaceRoot, config });
}

/** One line for the progress feed and the self-heal event. */
export function describeSandboxRun(run: SandboxRun): string {
  if (run.unavailable !== undefined) return 'Sandbox (' + run.mode + ') unavailable: ' + run.unavailable;
  const time = (run.durationMs / 1000).toFixed(1) + ' s';
  if (run.timedOut) return 'Sandbox (' + run.mode + '): timed out after ' + time;
  return 'Sandbox (' + run.mode + '): ' + (run.passed ? 'passed' : 'failed, exit ' + run.exitCode) + ' in ' + time;
}

function firstLine(text: string): string {
  return (text.trim().split(String.fromCharCode(10))[0] ?? '').slice(0, 300);
}

function removeQuietly(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    logger.debug('Could not remove a sandbox folder', { dir, reason: err instanceof Error ? err.message : String(err) });
  }
}
