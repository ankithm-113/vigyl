import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { SandboxConfigSchema } from './safe-config';
import { CONTAINER_WORKSPACE, CopySandbox, DockerSandbox, copyWorkspace, dockerCreateArgs, mapOutput, runFile } from './sandbox';
import { SelfHealingLoop } from './self-heal';
import type { Executor } from './executor';
import type { Supervisor } from './supervisor';
import { BUILD_FAILURE, FakeExecutor, FakeSupervisor, NL, OTHER_FAILURE, ScriptedVerifier, baseConfig } from './safe-fixtures.helper.test';

let base: string;
let workspace: string;

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-sbx-test-')));
  workspace = path.join(base, 'ws');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'const broken = foo;' + NL);
  fs.writeFileSync(path.join(workspace, '.vigyl', 'devices.json'), 'device secrets');
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const noop = (): void => undefined;
const appFile = (): string => fs.readFileSync(path.join(workspace, 'src', 'app.ts'), 'utf-8');

describe('docker sandbox arguments', () => {
  const config = SandboxConfigSchema.parse({ mode: 'docker', cpus: 2, memory_mb: 512, pids: 128 });
  const args = dockerCreateArgs(config, 'vigyl-sbx-test', 'npm test; echo $HOME');

  it('has no network, and CPU, memory, swap and process limits', () => {
    const at = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
    assert.equal(at('--network'), 'none');
    assert.equal(at('--cpus'), '2');
    assert.equal(at('--memory'), '512m');
    assert.equal(at('--memory-swap'), '512m');
    assert.equal(at('--pids-limit'), '128');
    assert.equal(at('--cap-drop'), 'ALL');
    assert.equal(at('--security-opt'), 'no-new-privileges');
    assert.equal(at('--workdir'), CONTAINER_WORKSPACE);
  });

  it('copies, never mounts: no volume, mount or privileged flag', () => {
    for (const forbidden of ['-v', '--volume', '--mount', '--privileged', '--network=host', 'host', '--volumes-from']) {
      assert.equal(args.includes(forbidden), false, forbidden);
    }
    assert.equal(args.some((arg) => arg.includes(workspace)), false);
  });

  it('passes the command as one argument to sh -c inside the container, after the image', () => {
    assert.deepEqual(args.slice(-4), [config.image, 'sh', '-c', 'npm test; echo $HOME']);
  });

  it('refuses an image that would read as an option', () => {
    assert.equal(SandboxConfigSchema.safeParse({ image: '--privileged' }).success, false);
    assert.equal(SandboxConfigSchema.safeParse({ image: 'node:22-bookworm-slim' }).success, true);
  });

  it('maps the copy and container paths back to the workspace', () => {
    const out = mapOutput('at /workspace/src/app.ts:1 and /tmp/copy/src/b.ts:2', ['/tmp/copy', CONTAINER_WORKSPACE], '/real/ws');
    assert.equal(out, 'at /real/ws/src/app.ts:1 and /real/ws/src/b.ts:2');
  });
});

describe('the workspace copy', () => {
  it('leaves out .vigyl and the excluded names, and keeps the rest', () => {
    fs.mkdirSync(path.join(workspace, '.git'));
    fs.writeFileSync(path.join(workspace, '.git', 'HEAD'), 'ref');
    const dest = path.join(base, 'copy');
    copyWorkspace(workspace, dest, ['.git']);
    assert.equal(fs.existsSync(path.join(dest, 'src', 'app.ts')), true);
    assert.equal(fs.existsSync(path.join(dest, '.vigyl')), false);
    assert.equal(fs.existsSync(path.join(dest, '.git')), false);
  });
});

/**
 * A fake docker CLI: logs every argv (one element per line), keeps each
 * "container" as a folder, and runs the container's command there with the
 * folder shown as /workspace, as a real container would.
 */
function installFakeDocker(): { bin: string; log: string; state: string } {
  const bin = path.join(base, 'bin');
  const state = path.join(base, 'docker-state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  const log = path.join(state, 'calls.log');
  const script = [
    '#!/bin/sh',
    'state="' + state + '"',
    'for a in "$@"; do echo "$a" >> "$state/calls.log"; done',
    'echo "<<END>>" >> "$state/calls.log"',
    'verb="$1"',
    'if [ "$verb" = create ]; then',
    '  shift',
    '  name=""',
    '  cmd=""',
    '  while [ $# -gt 0 ]; do',
    '    if [ "$1" = "--name" ]; then name="$2"; fi',
    '    if [ "$1" = "-c" ]; then cmd="$2"; fi',
    '    shift',
    '  done',
    '  echo "$cmd" > "$state/$name.cmd"',
    '  echo fakeid',
    '  exit 0',
    'fi',
    'if [ "$verb" = cp ]; then',
    '  dest="$3"',
    '  name="${dest%%:*}"',
    '  mkdir -p "$state/$name.fs"',
    '  cp -R "$2" "$state/$name.fs/"',
    '  exit 0',
    'fi',
    'if [ "$verb" = start ]; then',
    '  name="$3"',
    '  dir="$state/$name.fs"',
    '  out=$(cd "$dir" && sh -c "$(cat "$state/$name.cmd")" 2>&1)',
    '  code=$?',
    '  echo "$out" | sed "s#$dir#/workspace#g"',
    '  exit $code',
    'fi',
    'if [ "$verb" = rm ]; then',
    '  rm -rf "$state/$3.fs" "$state/$3.cmd"',
    '  exit 0',
    'fi',
    'exit 0',
  ].join(NL) + NL;
  const file = path.join(bin, 'docker');
  fs.writeFileSync(file, script, { mode: 0o755 });
  return { bin, log, state };
}

function calls(log: string): string[][] {
  if (!fs.existsSync(log)) return [];
  const out: string[][] = [];
  let current: string[] = [];
  for (const line of fs.readFileSync(log, 'utf-8').split(NL)) {
    if (line === '<<END>>') {
      out.push(current);
      current = [];
    } else if (line !== '' || current.length > 0) current.push(line);
  }
  return out;
}

describe('docker sandbox with a fake docker CLI', { skip: process.platform === 'win32' }, () => {
  it('copies the workspace in, runs the command there with the patch, and removes the container', async () => {
    const fake = installFakeDocker();
    const config = SandboxConfigSchema.parse({ mode: 'docker', docker: path.join(fake.bin, 'docker') });
    const sandbox = new DockerSandbox({ workspaceRoot: workspace, config, name: () => 'vigyl-sbx-one' });
    const run = await sandbox.verify([{ relativePath: 'src/app.ts', contents: 'const fixed = 1;' + NL }], 'cat src/app.ts; ls -a; exit 0');
    assert.equal(run.passed, true, run.output);
    assert.match(run.output, /const fixed = 1;/);
    assert.doesNotMatch(run.output, /[.]vigyl/);
    // The real file never saw the patch.
    assert.equal(appFile(), 'const broken = foo;' + NL);
    const seen = calls(fake.log);
    assert.deepEqual(seen.map((argv) => argv[0]), ['create', 'cp', 'start', 'rm']);
    const create = seen[0] ?? [];
    assert.equal(create[create.indexOf('--network') + 1], 'none');
    assert.equal(create.includes('-v') || create.includes('--mount') || create.includes('--volume'), false);
    // The command reached docker as one argument, not through a host shell.
    assert.equal(create[create.length - 1], 'cat src/app.ts; ls -a; exit 0');
    const cp = seen[1] ?? [];
    assert.equal(cp[2], 'vigyl-sbx-one:' + CONTAINER_WORKSPACE);
    assert.equal((cp[1] ?? '').startsWith(workspace), false, 'the copy, not the workspace, is what goes in');
    assert.equal(fs.existsSync(path.join(fake.state, 'vigyl-sbx-one.fs')), false);
  });

  it('a failing command is a failed sandbox run, with the container path mapped to the workspace', async () => {
    const fake = installFakeDocker();
    const config = SandboxConfigSchema.parse({ mode: 'docker', docker: path.join(fake.bin, 'docker') });
    const run = await new DockerSandbox({ workspaceRoot: workspace, config, name: () => 'vigyl-sbx-two' }).verify([], 'echo "$(pwd)/src/app.ts: boom"; exit 3');
    assert.equal(run.passed, false);
    assert.equal(run.exitCode, 3);
    assert.equal(run.unavailable, undefined);
    assert.match(run.output, new RegExp(workspace.split('/').join('[/]') + '[/]src[/]app[.]ts: boom'));
  });

  it('kills the container when it runs past the timeout', async () => {
    const seen: string[][] = [];
    const config = SandboxConfigSchema.parse({ mode: 'docker', timeout_seconds: 5 });
    const sandbox = new DockerSandbox({
      workspaceRoot: workspace,
      config,
      name: () => 'vigyl-sbx-slow',
      runFile: async (_file, args) => {
        seen.push([...args]);
        return args[0] === 'start' ? { code: 1, stdout: '', stderr: '', timedOut: true } : { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    });
    const run = await sandbox.verify([], 'sleep 600');
    assert.equal(run.timedOut, true);
    assert.equal(run.passed, false);
    assert.deepEqual(seen.map((argv) => argv[0]), ['create', 'cp', 'start', 'kill', 'rm']);
  });

  it('reports docker missing as unavailable, not as a failed patch', async () => {
    const config = SandboxConfigSchema.parse({ mode: 'docker', docker: path.join(base, 'no-such-docker') });
    const run = await new DockerSandbox({ workspaceRoot: workspace, config }).verify([], 'true');
    assert.equal(run.passed, false);
    assert.match(run.unavailable ?? '', /could not be started/);
  });

  it('runFile uses no shell: metacharacters reach the program literally', async () => {
    const result = await runFile('/bin/echo', ['$HOME', '; ls', '`id`'], { timeoutMs: 5000 });
    assert.equal(result.stdout.trim(), '$HOME ; ls `id`');
  });
});

describe('copy sandbox', { skip: process.platform === 'win32' }, () => {
  it('runs the command in a copy with the patch; the workspace is untouched', async () => {
    const config = SandboxConfigSchema.parse({ mode: 'copy' });
    const run = await new CopySandbox({ workspaceRoot: workspace, config }).verify(
      [{ relativePath: 'src/app.ts', contents: 'patched' + NL }],
      'cat src/app.ts && echo "edited" > src/app.ts && pwd',
    );
    assert.equal(run.passed, true, run.output);
    assert.match(run.output, /patched/);
    // pwd printed the copy; it is mapped back to the workspace path.
    assert.match(run.output, new RegExp(workspace.split('/').join('[/]')));
    assert.equal(appFile(), 'const broken = foo;' + NL);
  });

  it('refuses a patch that escapes the copy', async () => {
    const config = SandboxConfigSchema.parse({ mode: 'copy' });
    const run = await new CopySandbox({ workspaceRoot: workspace, config }).verify([{ relativePath: '../../outside.txt', contents: 'x' }], 'true');
    assert.equal(run.passed, false);
    assert.match(run.unavailable ?? '', /outside/);
    assert.equal(fs.existsSync(path.join(base, 'outside.txt')), false);
  });
});

describe('self-heal with a sandbox', () => {
  function loop(executor: FakeExecutor, supervisor: FakeSupervisor, retries = 3): SelfHealingLoop {
    return new SelfHealingLoop(executor as unknown as Executor, supervisor as unknown as Supervisor, baseConfig(workspace, { max_retries: retries }));
  }

  it('holds every patch until the sandbox passes, then writes it and confirms for real', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    executor.enqueue(0, 'ok');
    const supervisor = new FakeSupervisor([
      { filePath: 'src/app.ts', contents: 'const broken: number = "a";' + NL, explanation: 'first try' },
      { filePath: 'src/app.ts', contents: 'const fixed = 1;' + NL, explanation: 'second try' },
    ]);
    const realAtEachVerify: string[] = [];
    const verifier = new ScriptedVerifier(
      [{ passed: false, exitCode: 2, output: OTHER_FAILURE }, { passed: true, exitCode: 0, output: 'ok' }],
      () => realAtEachVerify.push(appFile()),
    );
    const result = await loop(executor, supervisor).runWithHealing('npm run build', noop, { verifier });
    assert.equal(result.success, true);
    // The real file was the original at both sandbox runs.
    assert.deepEqual(realAtEachVerify, ['const broken = foo;' + NL, 'const broken = foo;' + NL]);
    // The second sandbox run had only the second patch for that file.
    assert.deepEqual(verifier.seen[1]?.patches, [{ relativePath: 'src/app.ts', contents: 'const fixed = 1;' + NL }]);
    // The model saw the held version on its second try.
    assert.match(supervisor.contexts[1] ?? '', /const broken: number/);
    assert.equal(appFile(), 'const fixed = 1;' + NL);
    assert.equal(result.patches.length, 1);
    assert.equal(fs.readFileSync(result.patches[0]?.backupPath ?? '', 'utf-8'), 'const broken = foo;' + NL);
    assert.deepEqual(result.sandbox?.map((run) => run.passed), [false, true]);
    assert.deepEqual(executor.commands, ['npm run build', 'npm run build']);
  });

  it('never writes when no sandbox run passes', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    const supervisor = new FakeSupervisor([
      { filePath: 'src/app.ts', contents: 'try one' + NL, explanation: 'a' },
      { filePath: 'src/app.ts', contents: 'try two' + NL, explanation: 'b' },
    ]);
    const verifier = new ScriptedVerifier([
      { passed: false, exitCode: 2, output: OTHER_FAILURE },
      { passed: false, exitCode: 2, output: 'src/app.ts(3,1): error TS1005: expected.' + NL },
    ]);
    const result = await loop(executor, supervisor, 2).runWithHealing('npm run build', noop, { verifier });
    assert.equal(result.success, false);
    assert.equal(result.stoppedBecause, 'retries_exhausted');
    assert.equal(appFile(), 'const broken = foo;' + NL);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'backups')), false);
    assert.equal(result.patches.length, 0);
  });

  it('stops with nothing written when the sandbox cannot run', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    const supervisor = new FakeSupervisor([{ filePath: 'src/app.ts', contents: 'x' + NL, explanation: 'a' }]);
    const verifier = new ScriptedVerifier([{ passed: false, exitCode: 127, unavailable: 'no docker' }]);
    const result = await loop(executor, supervisor).runWithHealing('npm run build', noop, { verifier });
    assert.equal(result.stoppedBecause, 'sandbox_unavailable');
    assert.equal(appFile(), 'const broken = foo;' + NL);
  });

  it('keeps the hard 3: patches never exceed the retry cap, sandbox or not', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    const answers = Array.from({ length: 10 }, (_v, i) => ({ filePath: 'src/app.ts', contents: 'try ' + i + NL, explanation: String(i) }));
    const supervisor = new FakeSupervisor(answers);
    const verifier = new ScriptedVerifier(Array.from({ length: 10 }, (_v, i) => ({ passed: false, exitCode: 2, output: 'src/app.ts(' + (i + 3) + ',1): error TS1005: x.' + NL })));
    const result = await loop(executor, supervisor, 99).runWithHealing('npm run build', noop, { verifier });
    assert.equal(supervisor.calls, 3);
    assert.equal(result.success, false);
  });

  it("defer mode writes nothing and hands back the verified patches; commitPending writes them", async () => {
    const executor = new FakeExecutor(workspace);
    const supervisor = new FakeSupervisor([{ filePath: 'src/app.ts', contents: 'const fixed = 2;' + NL, explanation: 'fix' }]);
    const verifier = new ScriptedVerifier([{ passed: false, exitCode: 2, output: BUILD_FAILURE }, { passed: true, exitCode: 0 }]);
    const heal = loop(executor, supervisor);
    const result = await heal.runWithHealing('npm test', noop, { verifier, firstRun: 'verifier', commit: 'defer' });
    assert.equal(result.success, true);
    assert.equal(executor.commands.length, 0, 'nothing ran in the real workspace');
    assert.equal(appFile(), 'const broken = foo;' + NL);
    assert.equal(result.pending?.length, 1);
    const written = heal.commitPending(result.pending ?? []);
    assert.ok(Array.isArray(written));
    assert.equal(appFile(), 'const fixed = 2;' + NL);
  });

  it('defer mode hands back no pending patch when nothing passed', async () => {
    const executor = new FakeExecutor(workspace);
    const supervisor = new FakeSupervisor([{ filePath: 'src/app.ts', contents: 'still wrong' + NL, explanation: 'a' }]);
    const verifier = new ScriptedVerifier([
      { passed: false, exitCode: 2, output: BUILD_FAILURE },
      { passed: false, exitCode: 2, output: OTHER_FAILURE },
    ]);
    const result = await loop(executor, supervisor, 1).runWithHealing('npm test', noop, { verifier, firstRun: 'verifier', commit: 'defer' });
    assert.equal(result.success, false);
    assert.equal(result.pending, undefined);
    assert.equal(appFile(), 'const broken = foo;' + NL);
  });

  it('commitPending refuses a file that changed after the fix was tested', async () => {
    const executor = new FakeExecutor(workspace);
    const supervisor = new FakeSupervisor([{ filePath: 'src/app.ts', contents: 'const fixed = 3;' + NL, explanation: 'fix' }]);
    const verifier = new ScriptedVerifier([{ passed: false, exitCode: 2, output: BUILD_FAILURE }, { passed: true, exitCode: 0 }]);
    const heal = loop(executor, supervisor);
    const result = await heal.runWithHealing('npm test', noop, { verifier, firstRun: 'verifier', commit: 'defer' });
    fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'someone edited it' + NL);
    const written = heal.commitPending(result.pending ?? []);
    assert.equal(typeof written, 'string');
    assert.match(String(written), /changed after the fix was tested/);
    assert.equal(appFile(), 'someone edited it' + NL);
  });

  it('a guard block stops the loop before anything is held or written', async () => {
    const executor = new FakeExecutor(workspace);
    executor.enqueue(2, BUILD_FAILURE);
    const supervisor = new FakeSupervisor([{ filePath: 'src/app.ts', contents: 'leak' + NL, explanation: 'a' }]);
    const result = await loop(executor, supervisor).runWithHealing('npm run build', noop, { checkPatch: () => 'The guard blocked this.' });
    assert.equal(result.stoppedBecause, 'guard_blocked');
    assert.equal(appFile(), 'const broken = foo;' + NL);
  });
});
