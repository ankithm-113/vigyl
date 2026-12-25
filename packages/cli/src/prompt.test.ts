/**
 * The shared prompt helper: a script, a pipe, a closed stdin or Ctrl-C is "no
 * answer", never a crash and never a yes. The live bug was
 * `vigyl plugin enable x < /dev/null`: ERR_USE_AFTER_CLOSE from inquirer's exit handler.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, it, type TestContext } from 'node:test';
import {
  NOT_CONFIRMED,
  ask,
  askText,
  askYesNo,
  closedTerminal,
  confirmTypedYes,
  confirmYesNo,
  setPromptTerminal,
  stdinIsTTY,
  type PromptTerminal,
} from './prompt';

const CR = String.fromCharCode(13);
const CTRL_C = String.fromCharCode(3);

type FakeInput = PassThrough & { isTTY?: boolean };

/** A TTY-looking stdin the test types into. */
function typedTerminal(type: (input: FakeInput) => void): PromptTerminal {
  return {
    input: () => {
      const input = new PassThrough() as FakeInput;
      input.isTTY = true;
      setImmediate(() => type(input));
      return input;
    },
    output: () => new Writable({ write: (_chunk, _encoding, done) => done() }),
  };
}

function stderr(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(String.fromCharCode(10));
}

afterEach(() => setPromptTerminal());

describe('ask', () => {
  it('with no TTY returns no answer without starting a prompt', async () => {
    let made = 0;
    setPromptTerminal({
      input: () => { made += 1; const input = new PassThrough() as FakeInput; input.isTTY = false; return input; },
      output: () => new Writable({ write: (_c, _e, done) => done() }),
    });
    assert.deepEqual(await ask({ type: 'input', message: 'q' }), { answered: false, reason: 'no_terminal' });
    assert.equal(made, 1);
    assert.equal(stdinIsTTY(), false);
  });

  it('a stdin that closes mid-question is no answer, and leaves no exit handler behind (the crash)', async () => {
    const before = process.listeners('exit').length;
    setPromptTerminal(closedTerminal());
    assert.deepEqual(await ask({ type: 'input', message: 'q' }), { answered: false, reason: 'closed' });
    assert.equal(process.listeners('exit').length, before);
    assert.equal(await askYesNo('ok?', true), undefined, 'the default is not used');
    assert.equal(await askText('name?', { default: 'x' }), undefined, 'the default is not used');
  });

  it('a typed answer comes back (inquirer closing readline itself is not "closed")', async () => {
    setPromptTerminal(typedTerminal((input) => input.write('yes' + CR)));
    assert.equal(await askText('Type yes'), 'yes');
    setPromptTerminal(typedTerminal((input) => input.write('y' + CR)));
    assert.equal(await askYesNo('ok?', false), true);
  });

  it('Ctrl-C is "cancelled", not a killed process', async () => {
    setPromptTerminal(typedTerminal((input) => input.write(CTRL_C)));
    assert.deepEqual(await ask({ type: 'input', message: 'q' }), { answered: false, reason: 'cancelled' });
  });
});

describe('confirmations', () => {
  it('no answer is a no, and says so', async (t) => {
    const err = stderr(t);
    setPromptTerminal(closedTerminal());
    assert.equal(await confirmTypedYes('Type yes to enable'), false);
    assert.equal(await confirmYesNo('Run it?'), false);
    assert.equal(err().split(NOT_CONFIRMED).length - 1, 2);
  });

  it('an injected prompt: undefined or a throw is a no; only the word yes is a yes', async (t) => {
    const err = stderr(t);
    assert.equal(await confirmTypedYes('q', async () => undefined), false);
    assert.equal(await confirmTypedYes('q', async () => { throw new Error('closed'); }), false);
    assert.equal(await confirmTypedYes('q', async () => 'y'), false);
    assert.equal(await confirmTypedYes('q', async () => ' YES '), true);
    assert.equal(err().split(NOT_CONFIRMED).length - 1, 2);
  });

  it('a real process with stdin from /dev/null exits cleanly with a no', () => {
    const helper = path.join(__dirname, 'prompt.js');
    const script = "require(process.argv[1]).confirmTypedYes('Type yes to enable').then((ok) => { process.exitCode = ok ? 0 : 3; });";
    const result = spawnSync(process.execPath, ['-e', script, helper], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', timeout: 30_000 });
    assert.equal(result.status, 3, result.stderr);
    assert.ok(result.stderr.includes(NOT_CONFIRMED));
    assert.ok(!result.stderr.includes('ERR_USE_AFTER_CLOSE'));
  });
});
