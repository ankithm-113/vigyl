import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AutonomyStore, type GameDayCommand, type VigylConfig } from '@vigylx/daemon';
import { autonomyDecide, autonomySet, autonomyShow, gamedayAbort, gamedayPlan, gamedayRun } from './autonomy';
import { closedTerminal, setPromptTerminal } from '../prompt';

let root: string;
let lines: string[];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-autonomy-')));
  lines = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function options(extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  return {
    loadConfig: () => ({ workspace_root: root, ...extra }) as unknown as VigylConfig,
    write: (text: string) => lines.push(text),
    ...more,
  };
}

function writeScenario(environment: string): void {
  const dir = path.join(root, '.vigyl', 'gamedays');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'drill.json'), JSON.stringify({ name: 'drill', environment, steps: [{ kind: 'kill_container', target: 'web-1' }, { kind: 'stop_service', target: 'nginx', manager: 'docker' }] }));
}

describe('vigyl autonomy', () => {
  it('set above L1 only files a change; approve applies it; show lists it', () => {
    assert.equal(autonomySet('web', 'cache_clear', 'L2', options()), 0);
    const store = new AutonomyStore({ stateDir: path.join(root, '.vigyl') });
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    const id = new RegExp('au_[0-9a-f]{8}').exec(lines.join(' '))?.[0] ?? '';
    assert.notEqual(id, '');
    assert.equal(autonomyDecide(id, true, options()), 0);
    assert.equal(store.levelOf('web', 'cache_clear'), 2);
    assert.equal(autonomyShow(undefined, options()), 0);
    assert.ok(lines.some((line) => line.includes('web / cache_clear: L2')));
  });

  it('refuses a destructive level and a bad level', () => {
    assert.equal(autonomySet('web', 'destructive', 'L4', options()), 1);
    assert.equal(autonomySet('web', 'write', 'L7', options()), 1);
  });
});

describe('vigyl gameday', () => {
  it('refuses production by default', async () => {
    writeScenario('production');
    assert.equal(gamedayPlan('drill', options()), 1);
    let ran = 0;
    const code = await gamedayRun('drill', options({}, { exec: async () => { ran += 1; return { status: 'ran', code: 0, stdout: '', stderr: '' }; }, ask: async () => 'yes 1' }));
    assert.equal(code, 1);
    assert.equal(ran, 0);
  });

  it('every step needs its own typed yes; anything else stops; abort reverts', async () => {
    writeScenario('staging');
    const commands: GameDayCommand[] = [];
    const questions: string[] = [];
    const exec = async (command: GameDayCommand) => {
      commands.push(command);
      return { status: 'ran' as const, code: 0, stdout: '', stderr: '' };
    };
    const answers = ['yes 1', 'yes'];
    const code = await gamedayRun('drill', options({}, { exec, ask: async (question: string) => { questions.push(question); return answers.shift() ?? ''; }, platform: 'linux' }));
    assert.equal(code, 1);
    assert.equal(questions.length, 2);
    // "yes" without the step number is not a yes.
    assert.deepEqual(commands.map((command) => command.bin + ' ' + command.args.join(' ')), ['docker kill web-1']);
    assert.equal(await gamedayAbort(options({}, { exec })), 0);
    assert.deepEqual(commands.map((command) => command.bin + ' ' + command.args.join(' ')), ['docker kill web-1', 'docker start web-1']);
  });
});

describe('vigyl gameday with a closed stdin', () => {
  it('no answer to a step stops the drill before it runs', async () => {
    writeScenario('staging');
    const commands: GameDayCommand[] = [];
    const exec = async (command: GameDayCommand) => {
      commands.push(command);
      return { status: 'ran' as const, code: 0, stdout: '', stderr: '' };
    };
    setPromptTerminal(closedTerminal());
    const error = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await gamedayRun('drill', options({}, { exec, platform: 'linux' })), 1);
    } finally {
      console.error = error;
      setPromptTerminal();
    }
    assert.deepEqual(commands, []);
  });
});
