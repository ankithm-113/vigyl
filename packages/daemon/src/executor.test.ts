import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  EXIT_TIMEOUT,
  Executor,
  ExecutorBusyError,
  cleanOutput,
  findExecutable,
  resolveShell,
  nodePtyNativeDir,
  ptySelfTest,
  ptyStatus,
  repairSpawnHelper,
  spawnHelperPath,
  killProcessTree,
} from './executor';
import { SecurityError } from './security';

// On a Windows host with no console (GitHub's runners; a detached daemon) node-pty's kill() forks a console-list
// helper that dies with "AttachConsole failed" and leaves the pty pipes open. The commands themselves are gone
// (killProcessTree also runs taskkill /T /F), but the open pipes keep this file's process alive after its last test,
// and a top-level after() only runs once the process would exit anyway. So every test cancels a pending exit and arms
// a new one when it ends: it fires 10 s after the last test, only on Windows, and never during a test.
let windowsExit: NodeJS.Timeout | undefined;
beforeEach(() => {
  if (windowsExit !== undefined) clearTimeout(windowsExit);
  windowsExit = undefined;
});
afterEach(() => {
  if (process.platform === 'win32') windowsExit = setTimeout(() => process.exit(), 10_000).unref();
});

let root: string;
let outside: string;
let executor: Executor;

/**
 * Run node against a script file rather than `node -e "..."`. Quoting rules
 * differ across bash, cmd.exe and pwsh, and a test suite that only passes on
 * one of them defeats the point of a cross-platform shell abstraction.
 */
function script(name: string, body: string): string {
  fs.writeFileSync(path.join(root, name), body, 'utf-8');
  return `node ${name}`;
}

beforeEach(() => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-exec-')));
  root = path.join(base, 'ws');
  outside = path.join(base, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  executor = new Executor({ workspace_root: root });
});

afterEach(() => {
  executor.kill();
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

describe('resolveShell', () => {
  it('finds a usable shell on this platform', () => {
    const shell = resolveShell();
    assert.ok(shell.file.length > 0);
    assert.ok(shell.toArgs('echo hi').includes('echo hi'));
  });

  it('locates executables on PATH and reports misses', () => {
    assert.ok(findExecutable('node') !== undefined);
    assert.equal(findExecutable('definitely-not-a-real-binary-xyz'), undefined);
  });
});

describe('cleanOutput', () => {
  it('strips ANSI colour codes', () => {
    const esc = String.fromCharCode(27);
    const coloured = esc + '[31mERROR' + esc + '[0m: build failed';
    assert.equal(cleanOutput(coloured), 'ERROR: build failed');
  });

  it('strips the ConPTY window-title OSC, backslashes and all', () => {
    const esc = String.fromCharCode(27);
    const bel = String.fromCharCode(7);
    const bs = String.fromCharCode(92);
    const nl = String.fromCharCode(10);
    // Exactly what cmd.exe emits under ConPTY ahead of every command. The
    // stock ansi-regex leaves the drive path behind because its OSC payload
    // class contains no backslash. Built from char codes because escapes
    // written into this file get normalised into raw bytes on save.
    const title = ']0;C:' + bs + 'WINDOWS' + bs + 'system32' + bs + 'cmd.EXE';
    const raw = esc + title + bel + 'first' + nl + 'second';

    const cleaned = cleanOutput(raw);

    assert.equal(cleaned, 'first' + nl + 'second');
    assert.ok(!cleaned.includes('cmd.EXE'), 'window title must not leak into output');
  });

  it('keeps only what survives the last carriage return on a line', () => {
    // A progress bar rewriting one line should collapse to its final state,
    // not explode into one log line per frame.
    const raw = 'Building 10%\rBuilding 50%\rBuilding 100%\nDone\n';
    assert.equal(cleanOutput(raw), 'Building 100%\nDone');
  });

  it('does not eat ASCII that looks like a spinner', () => {
    const raw = 'npm run build -- --flag\n| id | name |\n|----|------|';
    const cleaned = cleanOutput(raw);
    assert.match(cleaned, /-- --flag/);
    assert.match(cleaned, /\|----\|/);
  });

  it('treats a ConPTY cursor move as a line break, not decoration', () => {
    const esc = String.fromCharCode(27);
    const nl = String.fromCharCode(10);
    // ConPTY ends a line by jumping the cursor to the next row rather than
    // emitting a newline. Deleting that as decoration welds the two lines
    // together, and monitor.ts classifies line by line.
    const raw = '  ^' + esc + '[5;1HError: Cannot find module';

    const cleaned = cleanOutput(raw);

    // Leading whitespace goes with the outer trim; the line break is the point.
    assert.equal(cleaned, '^' + nl + 'Error: Cannot find module');
  });

  it('keeps the trailing newline when trim is disabled', () => {
    const nl = String.fromCharCode(10);
    // The streaming path must not trim: the Monitor holds an unterminated
    // trailing line and would weld the next chunk onto it.
    assert.equal(cleanOutput('line one' + nl, { trim: false }), 'line one' + nl);
    assert.equal(cleanOutput('line one' + nl), 'line one');
  });

  it('collapses runs of blank lines', () => {
    assert.equal(cleanOutput('a\n\n\n\n\nb'), 'a\n\nb');
  });
});

describe('Executor.execute', () => {
  it('runs a command and captures stdout with exit code 0', async () => {
    const result = await executor.execute(
      script('hello.js', 'console.log("hello from vigyl");'),
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.cleanOutput, /hello from vigyl/);
    assert.ok(result.durationMs >= 0);
  });

  it('reports a non-zero exit code rather than throwing', async () => {
    const result = await executor.execute(
      script('fail.js', 'console.log("about to fail"); process.exit(3);'),
    );

    assert.equal(result.exitCode, 3);
    assert.match(result.cleanOutput, /about to fail/);
  });

  it('runs inside the workspace root by default', async () => {
    const result = await executor.execute(script('cwd.js', 'console.log(process.cwd());'));

    assert.equal(result.cwd, root);
    assert.match(result.cleanOutput.replace(/\\/g, '/'), new RegExp(root.replace(/\\/g, '/'), 'i'));
  });

  it('kills on timeout, keeping the output produced so far', async () => {
    const result = await executor.execute(
      script('hang.js', 'console.log("started"); setInterval(() => {}, 1000);'),
      { timeoutMs: 1500 },
    );

    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, EXIT_TIMEOUT);
    assert.match(result.cleanOutput, /started/);
    assert.equal(executor.isRunning, false);
  });

  it('streams data events while the command runs', async () => {
    const chunks: string[] = [];
    executor.on('data', (chunk) => chunks.push(chunk));

    await executor.execute(script('stream.js', 'console.log("chunk-one");'));

    assert.ok(chunks.join('').includes('chunk-one'));
  });

  it('refuses to run two commands at once', async () => {
    const running = executor.execute(
      script('slow.js', 'setTimeout(() => process.exit(0), 3000);'),
      { timeoutMs: 8000 },
    );
    // Give the PTY a moment to actually be up.
    await new Promise((resolve) => setTimeout(resolve, 300));

    await assert.rejects(() => executor.execute('node --version'), ExecutorBusyError);

    executor.kill();
    await running;
  });

  it('rejects a blocked command before spawning anything', async () => {
    await assert.rejects(() => executor.execute('sudo rm -rf /'), SecurityError);
    assert.equal(executor.isRunning, false);
  });

  it('rejects a cwd outside the workspace', async () => {
    await assert.rejects(() => executor.execute('node --version', { cwd: outside }), SecurityError);
  });


  it('propagates the exit code of a command containing quotes', async () => {
    // Regression: on Windows, passing this through argv made node-pty produce
    // a command line cmd.exe could not parse. It ran nothing and reported exit
    // 0 -- a self-healing loop would have read that as success and moved on.
    const quoted = [
      'node',
      '-e',
      String.fromCharCode(34) +
        'process.stdout.write(' +
        String.fromCharCode(39) +
        'quoted-ran' +
        String.fromCharCode(39) +
        '); process.exit(7)' +
        String.fromCharCode(34),
    ].join(' ');

    const result = await executor.execute(quoted);

    assert.equal(result.exitCode, 7);
    assert.match(result.cleanOutput, /quoted-ran/);
  });
  it('releases the busy lock after a command finishes', async () => {
    await executor.execute(script('a.js', 'console.log("a");'));
    assert.equal(executor.isRunning, false);
    const second = await executor.execute(script('b.js', 'console.log("b");'));
    assert.match(second.cleanOutput, /b/);
  });
});

describe('ptyStatus', () => {
  it('reports node-pty loadable from the daemon package', () => {
    // The dependency lives here, so this is where doctor must ask.
    assert.deepEqual(ptyStatus(), { ok: true });
  });
});

describe('ptySelfTest', () => {
  it('runs a real command through node-pty on this machine', async () => {
    const result = await ptySelfTest();
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  it('calls a shell that exits without the marker a spawn failure', async () => {
    const result = await ptySelfTest({ command: 'exit 3' });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.stage, 'spawn');
      assert.match(result.reason, /code 3/);
    }
  });

  it('needs the marker: a shell that exits 0 without printing it is a failure', async () => {
    const result = await ptySelfTest({ command: 'exit 0' });
    assert.equal(result.ok, false);
  });

  it('needs exit code 0: printing the marker and then failing is a failure', { skip: process.platform === 'win32' }, async () => {
    const result = await ptySelfTest({ command: 'echo vigyl-pty-ok; exit 3' });
    assert.equal(result.ok, false);
  });

  it('gives up on a wedged shell and says so', async () => {
    const command = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30';
    const startedAt = Date.now();
    const result = await ptySelfTest({ command, timeoutMs: 300 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.stage, 'timeout');
    assert.ok(Date.now() - startedAt < 5_000);
  });
});

describe('node-pty install layout', () => {
  let fake: string;

  beforeEach(() => {
    fake = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-fakepty-'));
  });

  afterEach(() => {
    fs.rmSync(fake, { recursive: true, force: true });
  });

  it('finds no native binary in an install that never compiled', () => {
    assert.equal(nodePtyNativeDir(fake), undefined);
    assert.equal(nodePtyNativeDir(undefined), undefined);
    assert.equal(spawnHelperPath(fake), undefined);
  });

  it('prefers a compiled build over the prebuild, as node-pty itself does', () => {
    const prebuild = path.join(fake, 'prebuilds', `${process.platform}-${process.arch}`);
    const release = path.join(fake, 'build', 'Release');
    for (const dir of [prebuild, release]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pty.node'), '');
    }
    assert.equal(nodePtyNativeDir(fake), release);
    fs.rmSync(release, { recursive: true });
    assert.equal(nodePtyNativeDir(fake), prebuild);
  });

  it('locates the spawn-helper next to the binary it will load', { skip: process.platform === 'win32' }, () => {
    const prebuild = path.join(fake, 'prebuilds', `${process.platform}-${process.arch}`);
    fs.mkdirSync(prebuild, { recursive: true });
    fs.writeFileSync(path.join(prebuild, 'pty.node'), '');
    assert.equal(spawnHelperPath(fake), undefined);
    fs.writeFileSync(path.join(prebuild, 'spawn-helper'), '');
    assert.equal(spawnHelperPath(fake), path.join(prebuild, 'spawn-helper'));
  });

  it('makes a 0644 spawn-helper executable, as the registry tarball ships it', { skip: process.platform === 'win32' }, () => {
    const helper = path.join(fake, 'spawn-helper');
    fs.writeFileSync(helper, '');
    fs.chmodSync(helper, 0o644);

    const first = repairSpawnHelper(helper);
    assert.deepEqual(first, { path: helper, repaired: true });
    assert.equal(fs.statSync(helper).mode & 0o777, 0o755);

    // Already executable: left alone.
    assert.deepEqual(repairSpawnHelper(helper), { path: helper, repaired: false });
  });

  it('reports, rather than throws, when the helper cannot be fixed', { skip: process.platform === 'win32' }, () => {
    const result = repairSpawnHelper(path.join(fake, 'missing-helper'));
    assert.equal(result.repaired, false);
    assert.ok(result.error !== undefined);
  });
});

describe('killProcessTree', () => {
  const realPlatform = process.platform;
  const setPlatform = (value: string): void => {
    Object.defineProperty(process, 'platform', { value, configurable: true });
  };
  afterEach(() => setPlatform(realPlatform));

  it('on Windows also ends the whole tree with System32 taskkill, no shell', () => {
    setPlatform('win32');
    const killed: Array<string | undefined> = [];
    const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const run = ((file: string, args: readonly string[], options: Record<string, unknown>, done: () => void) => {
      calls.push({ file, args, options });
      done();
      return undefined as never;
    }) as never;
    killProcessTree({ pid: 4242, kill: (signal?: string) => { killed.push(signal); } }, 'SIGTERM', run);
    assert.deepEqual(killed, [undefined], 'node-pty kill first, without a POSIX signal');
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.file, new RegExp('System32.taskkill[.]exe$'));
    assert.deepEqual(calls[0]!.args, ['/pid', '4242', '/T', '/F']);
    assert.equal(calls[0]!.options['shell'], undefined);
    assert.equal(calls[0]!.options['windowsHide'], true);
  });

  it('elsewhere sends the signal and runs nothing else', () => {
    setPlatform('linux');
    const killed: Array<string | undefined> = [];
    let ran = false;
    const run = (() => { ran = true; return undefined as never; }) as never;
    killProcessTree({ pid: 4242, kill: (signal?: string) => { killed.push(signal); } }, 'SIGKILL', run);
    assert.deepEqual(killed, ['SIGKILL']);
    assert.equal(ran, false);
  });

  it('survives a process that is already gone', () => {
    setPlatform('win32');
    const run = (() => { throw new Error('ENOENT'); }) as never;
    assert.doesNotThrow(() => killProcessTree({ pid: 7, kill: () => { throw new Error('gone'); } }, undefined, run));
  });
});

