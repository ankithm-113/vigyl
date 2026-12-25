import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { init } from './commands/init';
import { parseChatIds, runWizard } from './config-wizard';
import { closedTerminal, setPromptTerminal } from './prompt';

describe('parseChatIds (VIGYL_ALLOWED_CHAT_IDS for headless init)', () => {
  it('parses a comma-separated list, keeping negative group ids', () => {
    assert.deepEqual(parseChatIds('5303349334, -1001234567890 ,7'), [5303349334, -1001234567890, 7]);
  });

  it('treats an empty value as none preset', () => {
    assert.deepEqual(parseChatIds(''), []);
    assert.deepEqual(parseChatIds(' , '), []);
  });

  it('rejects anything that is not a whole number', () => {
    assert.equal(parseChatIds('123,abc'), undefined);
    assert.equal(parseChatIds('1.5'), undefined);
  });
});

describe('init and the wizard with a closed stdin', () => {
  it('the wizard cancels at the first question (its default is not used) and writes nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-wizard-closed-'));
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await runWizard(dir), undefined);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      setPromptTerminal();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('init does not replace an existing config without an answer, and exits 1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-init-closed-'));
    const file = path.join(dir, 'vigyl.config.json');
    fs.writeFileSync(file, '{"keep":true}');
    const saved = { log: console.log, error: console.error };
    const lines: string[] = [];
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await init({}, dir), 1);
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"keep":true}');
      assert.ok(lines.some((line) => line.includes('Not confirmed: nothing changed')));
    } finally {
      setPromptTerminal();
      console.log = saved.log;
      console.error = saved.error;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
