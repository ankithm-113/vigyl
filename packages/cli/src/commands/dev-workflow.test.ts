import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, freezesPath, loadFreezes, type GitRunner } from '@vigylx/daemon';
import { freezeAdd, freezeList, freezeRemove, releaseNotes } from './dev-workflow';

const NL = String.fromCharCode(10);
const US = String.fromCharCode(31);
const RS = String.fromCharCode(30);
let workspace: string;

function options() {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
      }),
    now: () => new Date('2026-12-25T10:00:00Z'),
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-p2-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl freeze', () => {
  it('adds, lists and removes freezes; reports one that is on now', (t) => {
    const out = output(t);
    assert.equal(freezeAdd({ reason: 'Holidays', tz: 'Europe/London', start: '2026-12-24T00:00', end: '2026-12-27T00:00' }, options()), 0);
    assert.equal(freezeAdd({ reason: 'Weekends', weeklyFrom: 'Fri 16:00', weeklyTo: 'Mon 08:00' }, options()), 0);
    const load = loadFreezes(workspace);
    assert.equal(load.status, 'ok');
    assert.equal(load.status === 'ok' ? load.freezes.length : 0, 2);
    assert.equal(freezeList(options()), 0);
    assert.match(out(), /A freeze is on now: Holidays/);
    const id = load.status === 'ok' ? load.freezes[0]!.id : '';
    assert.equal(freezeRemove(id, options()), 0);
    assert.equal(freezeRemove(id, options()), 1);
    const after = loadFreezes(workspace);
    assert.equal(after.status === 'ok' ? after.freezes.length : -1, 1);
  });

  it('refuses a bad window without writing anything', (t) => {
    output(t);
    assert.equal(freezeAdd({ reason: 'x', start: '2026-12-24', end: '2026-12-27T00:00' }, options()), 2);
    assert.equal(freezeAdd({ reason: 'x', start: '2026-12-24T00:00', end: '2026-12-27T00:00', weeklyFrom: 'Fri 16:00', weeklyTo: 'Mon 08:00' }, options()), 2);
    assert.equal(freezeAdd({ start: '2026-12-24T00:00', end: '2026-12-27T00:00' }, options()), 2);
    assert.equal(freezeAdd({ reason: 'x', tz: 'Nowhere/City', start: '2026-12-24T00:00', end: '2026-12-27T00:00' }, options()), 1);
    assert.equal(fs.existsSync(freezesPath(workspace)), false);
  });

  it('says an invalid calendar refuses every deploy', (t) => {
    const out = output(t);
    fs.mkdirSync(path.join(workspace, '.vigyl'));
    fs.writeFileSync(freezesPath(workspace), '{"version":2}');
    assert.equal(freezeList(options()), 1);
    assert.match(out(), /refuses every deploy/);
  });
});

describe('vigyl release-notes', () => {
  it('writes grouped markdown from git, with no model unless --polish', async (t) => {
    const errors = output(t);
    const git: GitRunner = async () => ({
      code: 0,
      stdout: ['a'.repeat(40) + US + 'feat: dark mode (#3)' + US + US + 'ann' + RS, 'b'.repeat(40) + US + 'fix: crash' + US + US + 'bo' + RS].join(NL),
      stderr: '',
    });
    const file = path.join(workspace, 'NOTES.md');
    assert.equal(await releaseNotes('v1..v2', { out: file }, { ...options(), git, env: {} }), 0, errors());
    const md = fs.readFileSync(file, 'utf8');
    assert.match(md, /## Features/);
    assert.match(md, /- dark mode [(]#3 by ann[)]/);
    assert.match(md, /## Fixes/);
    assert.ok(!md.includes('Draft'));
  });

  it('refuses a range that is not plain refs, and both forges at once', async (t) => {
    const out = output(t);
    assert.equal(await releaseNotes('--output=/etc/x..HEAD', {}, { ...options(), env: {} }), 1);
    assert.match(out(), /plain tags, branches or commits/);
    assert.equal(await releaseNotes('a..b', { github: 'a/b', gitlab: 'c/d' }, { ...options(), env: {} }), 2);
  });
});
