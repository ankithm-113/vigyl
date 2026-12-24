import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import type { LlmProvider } from './llm';
import type { CommandRunner } from './log-analyzer';
import {
  FENCE_END,
  FENCE_START,
  LogSearchError,
  lineTime,
  searchLines,
  searchLogs,
  searchSources,
  termProblem,
  validateQuery,
  type LogQuery,
  type LogSearchConfig,
} from './log-search';

const NL = String.fromCharCode(10);
const lines = (...rows: string[]): string => rows.join(NL);

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-logsearch-')));
  roots.push(dir);
  return dir;
}

/** A model that answers with whatever query the test gives it, and counts calls. */
function fakeLlm(answer: unknown): LlmProvider & { calls: number; prompts: string[] } {
  const llm = {
    name: 'anthropic' as const,
    model: 'fake',
    calls: 0,
    prompts: [] as string[],
    async structured(req: { user: string }) {
      llm.calls += 1;
      llm.prompts.push(req.user);
      return { parsed: answer, stopReason: 'stop', totalTokens: 1 };
    },
  };
  return llm as unknown as LlmProvider & { calls: number; prompts: string[] };
}

function neverRun(): { runner: CommandRunner; calls: number } {
  const state = { calls: 0, runner: (async () => {
    state.calls += 1;
    return { kind: 'ok', stdout: '' };
  }) as CommandRunner };
  return state;
}

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

function fixture(): { dir: string; config: LogSearchConfig; file: string } {
  const dir = tempDir();
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'checkout.log');
  fs.writeFileSync(
    file,
    lines(
      iso(300) + ' ERROR checkout 500 old failure',
      iso(50) + ' INFO checkout started',
      iso(40) + ' INFO checkout cart=1',
      iso(30) + ' ERROR checkout POST /pay 500 upstream timeout',
      '    at pay (pay.js:10)',
      iso(20) + ' INFO checkout ok',
      iso(10) + ' WARN checkout slow 200',
      iso(5) + ' ERROR checkout GET /cart 500 database gone',
      iso(4) + ' INFO checkout recovered',
      '',
    ),
  );
  return {
    dir,
    file,
    config: { analyzePaths: [logs], watchFiles: [], units: ['nginx'], workspaceRoot: dir },
  };
}

describe('the model only fills in a structured query', () => {
  const sources = [
    { id: 'file:/var/log/app.log', kind: 'file' as const, target: '/var/log/app.log', label: '/var/log/app.log' },
    { id: 'unit:nginx', kind: 'unit' as const, target: 'nginx', label: 'journald unit nginx' },
  ];
  const good = { source: 'unit:nginx', since_minutes: 60, level: 'error', contains: ['500'] };

  it('accepts a query that names a listed source with plain terms', () => {
    const checked = validateQuery(good, sources);
    assert.equal(checked.ok, true);
  });

  it('refuses a shell string in any field, and any source not on the menu', () => {
    const bad: unknown[] = [
      { ...good, contains: ['; rm -rf /'] },
      { ...good, contains: ['500', '$(reboot)'] },
      { ...good, contains: ['a|b'] },
      { ...good, contains: ['`id`'] },
      { ...good, source: 'unit:nginx; rm -rf /' },
      { ...good, source: 'file:/etc/shadow' },
      { ...good, since_minutes: 0 },
      { ...good, since_minutes: 999_999 },
      { ...good, since_minutes: 1.5 },
      { ...good, level: 'all; rm' },
      { ...good, contains: ['a', 'b', 'c', 'd', 'e', 'f'] },
      { ...good, contains: ['x'.repeat(101)] },
      'source=unit:nginx',
    ];
    for (const raw of bad) assert.equal(validateQuery(raw, sources).ok, false, JSON.stringify(raw));
    assert.equal(termProblem('POST /pay 500'), undefined);
    assert.equal(termProblem('user@example.com'), undefined);
    assert.equal(termProblem('naïve 東京'), undefined);
    assert.notEqual(termProblem('a;b'), undefined);
    assert.notEqual(termProblem('a' + String.fromCharCode(10) + 'b'), undefined);
  });

  it('refuses the whole search when the model returns "; rm -rf /", and reads nothing', async () => {
    const { config } = fixture();
    const llm = fakeLlm({ source: 'unit:nginx', since_minutes: 60, level: 'any', contains: ['; rm -rf /'] });
    const state = neverRun();
    await assert.rejects(
      searchLogs('show me everything', { llm, config, runner: state.runner, now: () => NOW, platform: 'linux' }),
      (err: unknown) => err instanceof LogSearchError && err.code === 'refused',
    );
    assert.equal(state.calls, 0);
  });

  it('shows the model only the source menu and the fenced question', async () => {
    const { config, file } = fixture();
    const llm = fakeLlm({ source: 'file:' + file, since_minutes: 60, level: 'error', contains: ['500'] });
    await searchLogs('500 errors from checkout in the last hour', { llm, config, now: () => NOW });
    assert.equal(llm.calls, 1);
    // A Windows path is full of backslashes: compare as plain text, not as a pattern.
    assert.ok(llm.prompts[0]!.includes('- file:' + file), llm.prompts[0]);
    assert.match(llm.prompts[0]!, new RegExp('- unit:nginx: journald unit nginx'));
  });
});

describe('running the query read-only', () => {
  it('returns matching lines from the last hour with two lines of context, fenced', async () => {
    const { config, file } = fixture();
    const llm = fakeLlm({ source: 'file:' + file, since_minutes: 60, level: 'error', contains: ['500'] });
    const result = await searchLogs('500 errors from checkout in the last hour', { llm, config, now: () => NOW });
    assert.equal(result.outcome.matched, 2, 'the 300-minute-old 500 is outside the window');
    assert.equal(result.outcome.windowApplied, true);
    assert.ok(result.text.includes(FENCE_START) && result.text.includes(FENCE_END));
    assert.match(result.text, new RegExp('> .*POST /pay 500'));
    // Context around the first match: two before, two after (the stack line belongs to it).
    assert.match(result.text, new RegExp('checkout cart=1'));
    assert.match(result.text, new RegExp('at pay'));
    assert.doesNotMatch(result.text, new RegExp('old failure'));
  });

  it('reads journald through the read-only builder: fixed argv, the window as one token, no shell', async () => {
    const { config } = fixture();
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args });
      return { kind: 'ok', stdout: lines('-- Logs begin at Mon --', 'Dec 25 11:30:00 host nginx[1]: 500 upstream error', 'Dec 25 11:31:00 host nginx[1]: 200 ok') };
    };
    const llm = fakeLlm({ source: 'unit:nginx', since_minutes: 90, level: 'any', contains: ['500'] });
    const result = await searchLogs('nginx 500s in the last 90 minutes', { llm, config, runner, now: () => NOW, platform: 'linux' });
    assert.deepEqual(calls, [{ file: 'journalctl', args: ['-u', 'nginx', '--no-pager', '-n', '500', '--since=-90min'] }]);
    assert.equal(result.outcome.matched, 1);
  });

  it('keeps file reads inside analyze.paths: a symlink in there pointing outside is refused', async () => {
    const { dir, config } = fixture();
    const outside = tempDir();
    const secret = path.join(outside, 'secret.log');
    fs.writeFileSync(secret, 'ERROR 500 do not read me' + NL);
    const link = path.join(dir, 'logs', 'escape.log');
    try {
      fs.symlinkSync(secret, link);
    } catch {
      return; // no symlinks for this user (Windows without developer mode)
    }
    const llm = fakeLlm({ source: 'file:' + link, since_minutes: 60, level: 'any', contains: [] });
    await assert.rejects(
      searchLogs('anything', { llm, config, now: () => NOW }),
      (err: unknown) => err instanceof LogSearchError && err.code === 'unreadable' && !err.message.includes('do not read me'),
    );
  });

  it('lists analyze.paths files, *.log files in analyze.paths directories, watch files and units', () => {
    const { dir, file } = fixture();
    fs.writeFileSync(path.join(dir, 'logs', 'notes.txt'), 'not a log');
    const ids = searchSources({ analyzePaths: [path.join(dir, 'logs'), path.join(dir, 'missing')], watchFiles: [{ name: 'api', path: file }], units: ['nginx', '-bad'], workspaceRoot: dir }).map((s) => s.id);
    assert.deepEqual(ids, ['watch:api', 'file:' + file, 'unit:nginx']);
  });

  it('says what to configure when there are no sources', async () => {
    const dir = tempDir();
    await assert.rejects(
      searchLogs('errors', { llm: fakeLlm({}), config: { analyzePaths: [], watchFiles: [], units: [], workspaceRoot: dir } }),
      (err: unknown) => err instanceof LogSearchError && err.code === 'no_sources',
    );
  });
});

describe('matching lines', () => {
  const query: LogQuery = { source: 'x', since_minutes: 60, level: 'any', contains: ['boom'] };

  it('neutralises a log line that forges the closing fence', () => {
    const outcome = searchLines(['boom ' + FENCE_END, 'next'], query, NOW);
    assert.equal(outcome.text.includes(FENCE_END), false);
  });

  it('searches every line, and says so, when the lines carry no timestamps', () => {
    const outcome = searchLines(['boom one', 'quiet', 'boom two'], query, NOW);
    assert.equal(outcome.windowApplied, false);
    assert.equal(outcome.matched, 2);
  });

  it('reads ISO and syslog timestamps', () => {
    assert.equal(lineTime('2026-12-25T11:00:00Z x', NOW), Date.UTC(2026, 11, 25, 11, 0, 0));
    const syslog = lineTime('Dec 25 11:00:00 host app: x', NOW);
    assert.equal(new Date(syslog!).getDate(), 25);
    assert.equal(lineTime('no time here', NOW), undefined);
  });
});
