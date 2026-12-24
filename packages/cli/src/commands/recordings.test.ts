import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { RecordingStore, VigylConfigSchema } from '@vigylx/daemon';
import { parseSpeed, recordingsExport, recordingsList, recordingsPlay, recordingsShow } from './recordings';

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
let workspace: string;

function config(enabled = true) {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    recordings: { enabled },
  });
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function seed(): string {
  const store = new RecordingStore({ stateDir: path.join(workspace, '.vigyl'), settings: config().recordings ?? { enabled: true, retention_days: 30, max_mb: 500, terminal: true } });
  const rec = store.start({ kind: 'command', title: 'npm run build', owner: 'dashboard:local' });
  assert.ok(rec);
  rec.write('compiling' + String.fromCharCode(13) + NL);
  rec.write(ESC + ']52;c;' + Buffer.from('curl evil.test').toString('base64') + BEL + ESC + ']0;stolen' + BEL + ESC + '[32mdone' + ESC + '[0m' + NL);
  rec.finish(0);
  return rec.id;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-rec-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl recordings', () => {
  it('lists recordings, and says how to turn them on when there are none', (t) => {
    const read = output(t);
    assert.equal(recordingsList({ loadConfig: () => config(false) }), 0);
    assert.match(read(), /Recordings are off/);
    const id = seed();
    assert.equal(recordingsList({ loadConfig: () => config() }), 0);
    assert.ok(read().includes(id));
    assert.ok(read().includes('npm run build'));
  });

  it('shows the text with every escape sequence removed', (t) => {
    output(t);
    const id = seed();
    let text = '';
    assert.equal(recordingsShow(id, { loadConfig: () => config(), write: (chunk) => (text += chunk) }), 0);
    assert.equal(text, 'compiling' + NL + 'done' + NL);
  });

  it('plays at the recorded pace and speed, never writing an escape to the terminal', async (t) => {
    output(t);
    const id = seed();
    let text = '';
    const sleeps: number[] = [];
    const code = await recordingsPlay(id, { speed: '2' }, {
      loadConfig: () => config(),
      write: (chunk) => (text += chunk),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(code, 0);
    assert.equal(text.includes(ESC), false);
    assert.equal(text.includes(BEL), false);
    assert.equal(text.includes('stolen'), false);
    assert.ok(text.includes('done'));
    assert.ok(sleeps.every((ms) => ms <= 1000), 'pauses are capped at 2 s, then halved');
  });

  it('refuses a bad speed or id', async (t) => {
    const read = output(t);
    assert.equal(parseSpeed('0'), undefined);
    assert.equal(parseSpeed('abc'), undefined);
    assert.equal(parseSpeed('1000'), undefined);
    assert.equal(parseSpeed(undefined), 1);
    assert.equal(await recordingsPlay('x', { speed: '0' }, { loadConfig: () => config() }), 1);
    assert.equal(recordingsShow('../../etc/passwd', { loadConfig: () => config() }), 1);
    assert.equal(recordingsShow('20261220-100000-abcdef12', { loadConfig: () => config() }), 1);
    assert.match(read(), /No recording/);
  });

  it('exports a copy that asciinema can read, and never overwrites', (t) => {
    output(t);
    const id = seed();
    const out = path.join(workspace, 'copy.cast');
    assert.equal(recordingsExport(id, { out }, { loadConfig: () => config() }), 0);
    const first = (fs.readFileSync(out, 'utf-8').split(NL)[0]) ?? '';
    assert.equal((JSON.parse(first) as { version: number }).version, 2);
    assert.equal(recordingsExport(id, { out }, { loadConfig: () => config() }), 1);
  });

  it('exports an owner-only file', { skip: process.platform === 'win32' ? 'no POSIX modes on win32' : false }, (t) => {
    output(t);
    const id = seed();
    const out = path.join(workspace, 'mode.cast');
    assert.equal(recordingsExport(id, { out }, { loadConfig: () => config() }), 0);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  });
});
