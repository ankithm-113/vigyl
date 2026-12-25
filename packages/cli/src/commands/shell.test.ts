import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { ApiKeyStore, VigylConfigSchema, type VigylConfig } from '@vigylx/daemon';
import {
  SHELLS,
  explainUrl,
  readCapture,
  readKeyFile,
  shellExplain,
  shellInit,
  shellSetup,
  shellSnippet,
  stripTerminalCodes,
} from './shell';

const LF = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const ESC = String.fromCharCode(27);

let dir: string;
let workspace: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-shell-'));
  workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(LF);
}

function config(enabled = true): () => VigylConfig {
  return () =>
    VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      api: { enabled, port: 9123 },
    });
}

describe('the shell snippets (static checks)', () => {
  for (const shell of SHELLS) {
    describe(shell, () => {
      const text = shellSnippet(shell);

      it('never evals, sources or pipes remote data into a shell', () => {
        assert.equal(new RegExp('(^|[^a-z_])eval([^a-z_]|$)').test(text), false);
        assert.equal(new RegExp('(^|[ ;])source ').test(text), false);
        assert.equal(text.includes('curl'), false, 'the snippet makes no HTTP calls itself');
        assert.equal(text.includes('wget'), false);
        assert.equal(new RegExp('[|] *(ba|z|fi)?sh').test(text), false);
      });

      it('sends only from the key binding, never from a hook', () => {
        const hooks = text.split(LF).filter((line) => new RegExp('(precmd|preexec|PROMPT_COMMAND|postexec|__vigyl_prompt)').test(line));
        assert.ok(hooks.length > 0);
        // The only line that calls vigyl is inside the explain function.
        const calls = text.split(LF).filter((line) => line.includes('command vigyl shell explain'));
        assert.equal(calls.length, 1);
        const before = text.slice(0, text.indexOf('command vigyl shell explain'));
        assert.ok(before.lastIndexOf('__vigyl_explain') > before.lastIndexOf('__vigyl_pre') || shell === 'fish');
      });

      it('binds Alt-v by default and is guarded on Windows shells', () => {
        assert.ok(text.includes(BS + 'ev'), 'Alt-v');
        if (shell === 'fish') assert.match(text, /MINGW[*]" "MSYS[*]" "CYGWIN/);
        else assert.match(text, /OSTYPE" != msys[*]/);
      });

      it('captures output only when VIGYL_SHELL_CAPTURE=1, into a 0600 temp file', () => {
        if (shell === 'fish') {
          assert.equal(text.includes('tee'), false);
          return;
        }
        assert.match(text, /VIGYL_SHELL_CAPTURE:-0[}]" == 1/);
        assert.match(text, /chmod 600/);
        const teeLine = text.split(LF).findIndex((line) => line.includes('tee -a'));
        const guardLine = text.split(LF).findIndex((line) => line.includes('VIGYL_SHELL_CAPTURE'));
        assert.ok(guardLine !== -1 && teeLine > guardLine);
      });

      it('has no control bytes', () => {
        for (let i = 0; i < text.length; i += 1) {
          const code = text.charCodeAt(i);
          assert.ok(code >= 32 || code === 10, 'byte ' + code + ' at ' + i);
        }
      });
    });
  }

  it('can bind another letter, and refuses anything but one letter', () => {
    assert.ok(shellSnippet('zsh', 'k').includes(BS + 'ek'));
    assert.throws(() => shellSnippet('zsh', 'k; rm -rf x'));
  });

  it('init refuses on Windows and an unknown shell', (t) => {
    const out = output(t);
    assert.equal(shellInit('zsh', {}, { platform: 'win32' }), 1);
    assert.match(out(), /Windows is not supported/);
    assert.equal(shellInit('powershell', {}, { platform: 'linux' }), 1);
    assert.equal(shellInit('zsh', { key: '!!' }, { platform: 'linux' }), 1);
  });
});

describe('the key file', () => {
  it('must be a regular file, yours, with no group or other bits', { skip: process.platform === 'win32' }, () => {
    const file = path.join(dir, 'shell-key');
    fs.writeFileSync(file, 'key-value' + LF, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    assert.deepEqual(readKeyFile(file), { key: 'key-value' });
    fs.chmodSync(file, 0o644);
    assert.ok('error' in readKeyFile(file));
    fs.chmodSync(file, 0o600);
    assert.ok('error' in readKeyFile(file, { uid: (process.getuid?.() ?? 0) + 1 }));
    const link = path.join(dir, 'link');
    fs.symlinkSync(file, link);
    assert.ok('error' in readKeyFile(link));
    assert.ok('error' in readKeyFile(path.join(dir, 'missing')));
  });

  it('setup makes a commands:read key, saves it 0600 and never prints it', (t) => {
    const out = output(t);
    const file = path.join(dir, 'keys', 'shell-key');
    assert.equal(shellSetup({ keyFile: file }, { loadConfig: config(false) }), 0);
    const key = fs.readFileSync(file, 'utf-8').trim();
    assert.equal(out().includes(key), false, 'the key is not printed');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const store = new ApiKeyStore(workspace);
    assert.deepEqual(store.authenticate(key)?.scopes, ['commands:read']);
    assert.match(out(), /REST API is off/);
    assert.equal(shellSetup({ keyFile: file }, { loadConfig: config() }), 1, 'no overwrite without --force');
  });
});

describe('vigyl shell explain', () => {
  function keyFile(): string {
    const file = path.join(dir, 'shell-key');
    fs.writeFileSync(file, 'test-key-value', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return file;
  }

  it('sends only the command and exit code when capture is off, to loopback, and prints the answer as text', async (t) => {
    const out = output(t);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ explanation: 'It failed because ' + ESC + '[31mX' + ESC + '[0m.' }), { status: 200 });
    }) as unknown as typeof fetch;
    let written = '';
    t.mock.method(process.stdout, 'write', (chunk: string) => { written += chunk; return true; });
    const code = await shellExplain(['npm', 'test'], { shell: 'zsh', exit: '1', keyFile: keyFile() }, { loadConfig: config(), fetch: fakeFetch, env: {} });
    assert.equal(code, 0, out());
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'http://127.0.0.1:9123/v1/commands/explain');
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { command: 'npm test', exit_code: 1, client: 'zsh' });
    assert.equal((calls[0]?.init.headers as Record<string, string>)['Authorization'], 'Bearer test-key-value');
    assert.equal(written, 'It failed because X.' + LF);
  });

  it('adds the last captured lines when a capture file is given', async (t) => {
    output(t);
    const capture = path.join(dir, 'capture.log');
    const lines = Array.from({ length: 80 }, (_, i) => 'line ' + i);
    fs.writeFileSync(capture, 'old output' + LF + lines.join(LF) + LF, { mode: 0o600 });
    const from = Buffer.byteLength('old output' + LF);
    let body: Record<string, unknown> = {};
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ explanation: 'ok' }), { status: 200 });
    }) as unknown as typeof fetch;
    t.mock.method(process.stdout, 'write', () => true);
    await shellExplain(['make'], { exit: '2', keyFile: keyFile(), outputFile: capture, from: String(from), to: String(fs.statSync(capture).size) }, { loadConfig: config(), fetch: fakeFetch, env: {} });
    const sent = String(body['output']);
    assert.equal(sent.includes('old output'), false);
    assert.equal(sent.split(LF).length, 50);
    assert.ok(sent.endsWith('line 79'));
  });

  it('refuses a key file others can read, and a non-loopback API URL', async (t) => {
    const out = output(t);
    if (process.platform !== 'win32') {
      const file = keyFile();
      fs.chmodSync(file, 0o640);
      assert.equal(await shellExplain(['x'], { exit: '1', keyFile: file }, { loadConfig: config(), env: {} }), 1);
      assert.match(out(), /can be read by others/);
    }
    assert.deepEqual(explainUrl(undefined, { VIGYL_API_URL: 'http://example.com:8475' }), {
      error: 'VIGYL_API_URL must be http on this machine (127.0.0.1 or ::1): the shell sends only to the local daemon.',
    });
    assert.equal(explainUrl(undefined, { VIGYL_API_URL: 'http://127.0.0.1:9999' }), 'http://127.0.0.1:9999/v1/commands/explain');
    assert.equal(explainUrl(undefined, {}), 'http://127.0.0.1:8475/v1/commands/explain');
  });

  it('strips terminal codes and reads captures only from a regular file', () => {
    assert.equal(stripTerminalCodes('a' + ESC + '[1;31mb' + ESC + '[0m' + String.fromCharCode(13) + 'c'), 'abc');
    assert.equal(readCapture(path.join(dir, 'missing'), 0, 0), undefined);
  });
});
