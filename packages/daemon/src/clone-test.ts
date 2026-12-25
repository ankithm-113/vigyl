/**
 * Clone-and-test (part 3 feature 156).
 *
 * A catalog service (catalog.ts) may carry a test definition:
 *
 *   { "name": "api", "tier": 1,
 *     "test": { "command": "node server.js", "requests": ".vigyl/requests/api.json", "ready_seconds": 20 } }
 *
 * Without requests, `command` is a check that passes with exit 0 (a test
 * suite). With requests, `command` starts the service: it is started in a
 * temporary COPY of the workspace with PORT set to a random free loopback
 * port (and HOST=127.0.0.1), Vigyl waits for the port to answer, replays
 * each recorded request against it and compares the status (and, when
 * given, that the body contains a text), then stops the whole process group.
 *
 * The requests file: { "requests": [ { "method": "GET", "path": "/health",
 * "status": 200, "contains": "ok" } ] }. A path must start with one "/":
 * "//host" would let a file send the replay somewhere else.
 *
 * The fix comes from the self-heal machinery run against the copy
 * (SelfHealingLoop with this verifier, firstRun 'verifier', commit 'defer'),
 * so the real workspace is never written until a person approves "apply to
 * the real one". Recorded requests need copy mode: a docker sandbox has no
 * network, so nothing could reach the service in it; with docker configured
 * and requests present, the replay is refused rather than skipped.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { z } from 'zod';
import { killProcessTree, resolveShell } from './executor';
import { SecurityLayer } from './security';
import { applyToCopy, copyWorkspace, makeTempDir, mapOutput, DockerSandbox, type RunFile } from './sandbox';
import { CLONE_LIMITS, type SandboxConfig, type ServiceTest } from './safe-config';
import type { PatchVerifier, SandboxRun, VerifierPatch } from './self-heal';

export { CLONE_LIMITS, ServiceTestSchema, type ServiceTest } from './safe-config';

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

export const RecordedRequestSchema = z
  .object({
    method: z.enum(METHODS).default('GET'),
    path: z.string().min(1).max(2000).refine((value) => value.startsWith('/') && !value.startsWith('//'), 'must start with a single /'),
    status: z.number().int().min(100).max(599),
    body: z.string().max(CLONE_LIMITS.bodyChars).optional(),
    contains: z.string().min(1).max(500).optional(),
  })
  .strict();

export type RecordedRequest = z.infer<typeof RecordedRequestSchema>;

export const RecordedRequestsSchema = z.object({ requests: z.array(RecordedRequestSchema).min(1).max(CLONE_LIMITS.requests) }).strict();

/** Read and validate a requests file inside the workspace. */
export function loadRecordedRequests(workspaceRoot: string, file: string): RecordedRequest[] | string {
  let resolved: string;
  try {
    resolved = new SecurityLayer(workspaceRoot).validatePath(file, { mustExist: true, label: 'recorded requests' });
  } catch (err) {
    return err instanceof Error ? err.message.split(String.fromCharCode(10))[0] ?? err.message : String(err);
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.size > CLONE_LIMITS.fileBytes) return file + ' is not a file under ' + CLONE_LIMITS.fileBytes + ' bytes';
    const parsed = RecordedRequestsSchema.safeParse(JSON.parse(fs.readFileSync(resolved, 'utf-8')));
    if (!parsed.success) return file + ': ' + parsed.error.issues.slice(0, 3).map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ');
    return parsed.data.requests;
  } catch (err) {
    return file + ' could not be read: ' + (err instanceof Error ? err.message : String(err));
  }
}

/** A free TCP port on 127.0.0.1, chosen by the OS. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Replay each request against 127.0.0.1:port. Never follows a redirect off the copy. */
export async function replayRequests(port: number, requests: readonly RecordedRequest[], request: typeof fetch = fetch): Promise<{ total: number; passed: number; failures: string[] }> {
  const base = 'http://127.0.0.1:' + port;
  const failures: string[] = [];
  let passed = 0;
  for (const entry of requests) {
    const url = new URL(entry.path, base);
    if (url.host !== '127.0.0.1:' + port) {
      failures.push(entry.method + ' ' + entry.path + ': not a path on the copy');
      continue;
    }
    try {
      const reply = await request(url, {
        method: entry.method,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        ...(entry.body === undefined || entry.method === 'GET' || entry.method === 'HEAD' ? {} : { body: entry.body, headers: { 'content-type': 'application/json' } }),
      });
      const text = entry.contains === undefined ? '' : await reply.text();
      if (entry.contains === undefined) await reply.body?.cancel();
      if (reply.status !== entry.status) {
        failures.push(entry.method + ' ' + entry.path + ': ' + reply.status + ', expected ' + entry.status);
      } else if (entry.contains !== undefined && !text.includes(entry.contains)) {
        failures.push(entry.method + ' ' + entry.path + ': the body does not contain "' + entry.contains.slice(0, 60) + '"');
      } else {
        passed += 1;
      }
    } catch (err) {
      failures.push(entry.method + ' ' + entry.path + ': ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  return { total: requests.length, passed, failures };
}

function stopTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
      resolve();
      return;
    }
    const pid = child.pid;
    const kill = (signal: NodeJS.Signals): void => {
      try {
        if (process.platform === 'win32') killProcessTree({ pid, kill: (s?: string) => child.kill(s as NodeJS.Signals | undefined) }, signal);
        else process.kill(-pid, signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => kill('SIGKILL'), 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    kill('SIGTERM');
  });
}

export interface CloneTesterOptions {
  workspaceRoot: string;
  test: ServiceTest;
  /** self_heal.sandbox; docker runs the check in a container (no replay possible there). */
  sandbox: SandboxConfig;
  requests?: readonly RecordedRequest[];
  runFile?: RunFile;
  fetch?: typeof fetch;
}

/** A PatchVerifier for one catalog service's test. */
export class CloneTester implements PatchVerifier {
  readonly mode = 'clone' as const;

  constructor(private readonly options: CloneTesterOptions) {}

  async verify(patches: readonly VerifierPatch[]): Promise<SandboxRun> {
    const { test, sandbox, workspaceRoot } = this.options;
    const requests = this.options.requests ?? [];
    if (requests.length === 0) {
      if (sandbox.mode === 'docker') {
        const run = await new DockerSandbox({ workspaceRoot, config: sandbox, ...(this.options.runFile === undefined ? {} : { runFile: this.options.runFile }) }).verify(patches, test.command);
        return { ...run, mode: 'clone' };
      }
      return this.inCopy(patches, async (copy) => {
        const { Executor } = await import('./executor');
        const result = await new Executor({ workspace_root: copy }, sandbox.timeout_seconds * 1000).execute(test.command);
        return { passed: result.exitCode === 0, exitCode: result.exitCode, output: result.cleanOutput, timedOut: result.timedOut };
      });
    }
    if (sandbox.mode === 'docker') {
      return {
        mode: 'clone', passed: false, exitCode: 1, output: '', timedOut: false, durationMs: 0,
        unavailable: 'recorded requests need self_heal.sandbox.mode "copy": a docker sandbox has no network, so nothing can reach the service in it',
      };
    }
    return this.inCopy(patches, (copy) => this.serveAndReplay(copy, requests));
  }

  private async inCopy(
    patches: readonly VerifierPatch[],
    body: (copy: string) => Promise<{ passed: boolean; exitCode: number; output: string; timedOut: boolean; replay?: SandboxRun['replay'] }>,
  ): Promise<SandboxRun> {
    const started = Date.now();
    const temp = makeTempDir('vigyl-clone-');
    const copy = path.join(temp, 'workspace');
    try {
      copyWorkspace(this.options.workspaceRoot, copy, this.options.sandbox.exclude);
      applyToCopy(copy, patches);
      const result = await body(copy);
      return {
        mode: 'clone',
        passed: result.passed,
        exitCode: result.exitCode,
        output: mapOutput(result.output, [copy], this.options.workspaceRoot),
        timedOut: result.timedOut,
        durationMs: Date.now() - started,
        ...(result.replay === undefined ? {} : { replay: result.replay }),
      };
    } catch (err) {
      return {
        mode: 'clone', passed: false, exitCode: 1, output: '', timedOut: false, durationMs: Date.now() - started,
        unavailable: 'the clone could not be prepared: ' + (err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err)),
      };
    } finally {
      try {
        fs.rmSync(temp, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }

  /** Start the service in the copy on a random loopback port, replay, stop it. */
  private async serveAndReplay(copy: string, requests: readonly RecordedRequest[]): Promise<{ passed: boolean; exitCode: number; output: string; timedOut: boolean; replay?: SandboxRun['replay'] }> {
    const { test } = this.options;
    new SecurityLayer(copy).validateCommand(test.command);
    const port = await freeLoopbackPort();
    const shell = resolveShell();
    const args = shell.script === undefined ? shell.toArgs(test.command) : ['/d', '/s', '/c', test.command];
    let output = '';
    const child = spawn(shell.file, args, {
      cwd: copy,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      // Its own process group, so the whole tree is stopped afterwards.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const collect = (chunk: Buffer): void => {
      if (output.length < 100_000) output += chunk.toString('utf-8');
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let exited: number | undefined;
    child.once('exit', (code) => {
      exited = code ?? 1;
    });
    // A shell that cannot be started is an 'error' event; unhandled, it would crash the daemon.
    child.once('error', (err) => {
      output += String.fromCharCode(10) + 'could not start: ' + err.message;
      exited = exited ?? 127;
    });
    try {
      const deadline = Date.now() + test.ready_seconds * 1000;
      let ready = false;
      while (Date.now() < deadline && exited === undefined) {
        if (await connects(port)) {
          ready = true;
          break;
        }
        await sleep(200);
      }
      if (!ready) {
        const why = exited !== undefined ? 'the service exited (code ' + exited + ') before it opened port ' + port : 'the service did not open port ' + port + ' within ' + test.ready_seconds + ' s';
        return { passed: false, exitCode: exited ?? 124, output: output + String.fromCharCode(10) + why, timedOut: exited === undefined };
      }
      const replay = await replayRequests(port, requests, this.options.fetch ?? fetch);
      const lines = ['Replayed ' + replay.total + ' recorded request(s): ' + replay.passed + ' matched.', ...replay.failures.slice(0, 20)];
      const passed = replay.failures.length === 0;
      // The replay summary first and the service's own output last: the failure
      // classifier reads from the end, and the service's stack names the file to fix.
      return { passed, exitCode: passed ? 0 : 1, output: lines.join(String.fromCharCode(10)) + String.fromCharCode(10) + output, timedOut: false, replay };
    } finally {
      await stopTree(child);
    }
  }
}
