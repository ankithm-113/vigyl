import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { compactLines, compactText, isNoiseLine, isWorkspaceFrame } from './compactor';

const NL = String.fromCharCode(10);
const root = path.resolve('/srv/app');

function noisyBuild(): string[] {
  const lines: string[] = ['> app@1.0.0 build', '> tsc -p .'];
  for (let i = 0; i < 300; i++) lines.push('Downloading packages ' + i + '% [=======>     ] eta 3s');
  for (let i = 0; i < 200; i++) lines.push('warn deprecated left-pad@1.' + i + '.0: use something else');
  lines.push("src/server.ts(12,5): error TS2304: Cannot find name 'conf'.");
  for (let i = 0; i < 100; i++) lines.push('compiling chunk ' + i + ' of 400 for vendor bundle');
  lines.push('TypeError: Cannot read properties of undefined (reading ' + "'port')");
  lines.push('    at start (' + path.join(root, 'src', 'server.ts') + ':40:11)');
  lines.push('    at Module._compile (node:internal/modules/cjs/loader:1256:14)');
  lines.push('    at Object.<anonymous> (' + path.join(root, 'node_modules', 'x', 'index.js') + ':3:1)');
  for (let i = 0; i < 50; i++) lines.push('cleanup step ' + i);
  lines.push('npm ERR! code ELIFECYCLE');
  return lines;
}

test('text within the budget is returned unchanged', () => {
  const lines = ['a', 'b', '', 'c'];
  const result = compactLines(lines, { maxLines: 10 });
  assert.equal(result.compacted, false);
  assert.deepEqual(result.lines, lines);
});

test('keeps exact error lines and workspace stack frames, and drops internals', () => {
  const result = compactLines(noisyBuild(), { maxLines: 60, workspaceRoot: root, tailLines: 5, headLines: 2 });
  assert.equal(result.compacted, true);
  assert.ok(result.lines.length <= 60, 'within the budget: ' + result.lines.length);
  assert.ok(result.lines.includes("src/server.ts(12,5): error TS2304: Cannot find name 'conf'."));
  assert.ok(result.lines.includes('TypeError: Cannot read properties of undefined (reading ' + "'port')"));
  assert.ok(result.lines.includes('    at start (' + path.join(root, 'src', 'server.ts') + ':40:11)'));
  assert.ok(result.lines.includes('npm ERR! code ELIFECYCLE'));
  assert.ok(result.lines.includes('> app@1.0.0 build'), 'the head is kept');
  assert.ok(!result.lines.some((line) => line.includes('[=======>')), 'progress bars are dropped');
});

test('repeats are folded with a count and the summary says what was dropped', () => {
  const result = compactLines(noisyBuild(), { maxLines: 60, workspaceRoot: root });
  const warn = result.lines.findIndex((line) => line.startsWith('warn deprecated left-pad'));
  assert.ok(warn >= 0);
  assert.equal(result.lines[warn + 1], '[vigyl: the line above came 199 more times]');
  const last = result.lines[result.lines.length - 1] ?? '';
  assert.match(last, new RegExp('^[[]vigyl: compacted: kept [0-9]+ of 658 lines'));
  assert.match(last, new RegExp('300 progress, spinner or blank'));
  assert.equal(result.stats.noise, 300);
});

test('lines sharing a word with the request are kept over plain filler', () => {
  const lines: string[] = [];
  for (let i = 0; i < 200; i++) lines.push('filler ' + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)));
  lines.splice(100, 0, 'payments worker connected to redis at 10.0.0.4');
  const result = compactLines(lines, { maxLines: 30, terms: 'why is payments slow', headLines: 2, tailLines: 5 });
  assert.ok(result.lines.includes('payments worker connected to redis at 10.0.0.4'));
  assert.ok(result.lines.some((line) => new RegExp('^[[]vigyl: [0-9]+ lines? dropped.$').test(line)), 'gaps are marked in place');
});

test('a character budget is honoured', () => {
  const long = noisyBuild().map((line) => line + ' '.repeat(10) + 'y'.repeat(40));
  const result = compactLines(long, { maxLines: 1000, maxChars: 3000, workspaceRoot: root });
  assert.equal(result.compacted, true);
  assert.ok(result.text.length <= 3000 + 400, 'roughly within the character budget: ' + result.text.length);
});

test('noise and frame detection', () => {
  assert.equal(isNoiseLine('   '), true);
  assert.equal(isNoiseLine('[##########          ] 50% downloading'), true);
  assert.equal(isNoiseLine('|'), true);
  assert.equal(isNoiseLine('Error: out of memory 99% used'), false);
  assert.equal(isNoiseLine('tests passed: 12'), false);
  assert.equal(isWorkspaceFrame('    at f (' + path.join(root, 'a.js') + ':1:2)', root), true);
  assert.equal(isWorkspaceFrame('    at f (/elsewhere/a.js:1:2)', root), false);
  assert.equal(isWorkspaceFrame('    at f (node:internal/x:1:2)', root), false);
  assert.equal(isWorkspaceFrame('  File "app/main.py", line 3, in <module>', root), true);
});

test('compactText splits on line breaks', () => {
  const text = Array.from({ length: 50 }, (_, i) => 'line ' + i).join(NL);
  assert.equal(compactText(text, { maxLines: 100 }).compacted, false);
  assert.equal(compactText(text, { maxLines: 10 }).compacted, true);
});
