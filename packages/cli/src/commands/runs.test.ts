import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CheckpointStore, RunStore, VigylConfigSchema } from '@vigylx/daemon';
import { runsCancel, runsList, runsResume, runsShow, undoCommand } from './runs';
import { closedTerminal, setPromptTerminal } from '../prompt';

const NL = String.fromCharCode(10);
let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-runs-')));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function loadConfig() {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    billing: { url: 'https://billing.example' },
    hitl: { require_for: [] },
  });
}

const hub = () => ({
  init: async () => undefined,
  close: async () => undefined,
  getToolManifest: () => [],
  callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
});
const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined };

function interruptedRunbook(): string {
  const store = new RunStore(path.join(workspace, '.vigyl'));
  const runbook = {
    id: 'restart-api', title: 'Restart the API', triggers: [],
    steps: [
      { n: 1, line: 1, tag: 'read', text: 'Check', action: { kind: 'shell', command: 'echo check' } },
      { n: 2, line: 2, tag: 'write', text: 'Restart', action: { kind: 'shell', command: 'echo restart' } },
    ],
  };
  const run = store.create({ kind: 'runbook', name: 'restart-api', steps: [{ name: 'Check', risk: 'read' }, { name: 'Restart', risk: 'write' }], definition: runbook });
  store.step(run.id, 0, 'done', 'check');
  store.step(run.id, 1, 'approved');
  store.update(run.id, (record) => {
    record.results = [{ n: 1, text: 'Check', tag: 'read', risk: 'read', status: 'ok', output: 'check' }];
  });
  store.markInterrupted();
  return run.id;
}

describe('vigyl runs', () => {
  it('lists, shows the resume plan and cancels', () => {
    const id = interruptedRunbook();
    const out: string[] = [];
    assert.equal(runsList({ loadConfig, write: (text) => out.push(text) }), 0);
    assert.match(out.join(NL), new RegExp(id + '  runbook restart-api  interrupted'));
    assert.equal(runsShow(id, { loadConfig, write: (text) => out.push(text) }), 0);
    assert.match(out.join(NL), /approved but not confirmed as finished, so it asks again/);
    assert.equal(runsCancel(id, { loadConfig, write: (text) => out.push(text) }), 0);
    assert.equal(new RunStore(path.join(workspace, '.vigyl')).get(id)?.status, 'cancelled');
  });

  it('resume asks again at the terminal for the unconfirmed write; a no runs nothing', async () => {
    const id = interruptedRunbook();
    const ran: string[] = [];
    const asked: string[] = [];
    const code = await runsResume(id, {
      loadConfig,
      hub,
      billing,
      isTTY: false,
      write: () => undefined,
      confirm: async (question) => {
        asked.push(question);
        return false;
      },
      runShell: async (command) => {
        ran.push(command);
        return { exitCode: 0, output: '' };
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(asked, ['Run step 2?']);
    assert.deepEqual(ran, [], 'neither the finished read nor the write ran');
  });

  it('resume with a yes runs the write once and records it done', async () => {
    const id = interruptedRunbook();
    const ran: string[] = [];
    const code = await runsResume(id, {
      loadConfig, hub, billing, isTTY: false, write: () => undefined,
      confirm: async () => true,
      runShell: async (command) => {
        ran.push(command);
        return { exitCode: 0, output: '' };
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(ran, ['echo restart']);
    const run = new RunStore(path.join(workspace, '.vigyl')).get(id);
    assert.deepEqual(run?.steps.map((step) => step.state), ['done', 'done']);
    assert.equal(run?.status, 'done');
  });
});

describe('vigyl undo', () => {
  it('shows the honest label, asks, and restores the files', async () => {
    fs.mkdirSync(path.join(workspace, '.vigyl', 'backups'), { recursive: true });
    const backup = path.join(workspace, '.vigyl', 'backups', 'a.txt.bak');
    fs.writeFileSync(backup, 'before');
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'after');
    new CheckpointStore(workspace).record({ action: 'patched a.txt', restore: [{ kind: 'files', files: [{ path: 'a.txt', backup }] }] });
    const out: string[] = [];
    const no = await undoCommand(undefined, { loadConfig, isTTY: false, confirm: async () => false, write: (text) => out.push(text) });
    assert.equal(no, 1);
    assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf-8'), 'after');
    // A terminal whose stdin closes at the question: nothing is undone.
    setPromptTerminal(closedTerminal());
    const error = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await undoCommand(undefined, { loadConfig, isTTY: true, write: (text) => out.push(text) }), 1);
    } finally {
      console.error = error;
      setPromptTerminal();
    }
    assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf-8'), 'after');
    assert.match(out.join(NL), /can be undone: restores 1 file/);
    const yes = await undoCommand(undefined, { loadConfig, isTTY: false, confirm: async () => true, write: (text) => out.push(text) });
    assert.equal(yes, 0);
    assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf-8'), 'before');
  });

  it('refuses what cannot be undone without asking', async () => {
    new CheckpointStore(workspace).record({ action: 'ran make', restore: [{ kind: 'none', why: 'a shell command ran' }] });
    let asked = false;
    const code = await undoCommand(undefined, { loadConfig, isTTY: false, confirm: async () => (asked = true), write: () => undefined });
    assert.equal(code, 1);
    assert.equal(asked, false);
  });
});
