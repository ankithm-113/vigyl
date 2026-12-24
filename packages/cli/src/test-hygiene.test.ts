import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

// Windows has no POSIX file modes (stat reports 0o666), and an assertion on
// mode bits that does not skip there has failed Windows CI three times
// (v1.0.0, v1.1.0). This finds one before CI does: every `mode & 0o777`
// assertion in a test must sit near a win32 / POSIX-only guard, or inside a
// test that skips.
const ROOT = path.resolve(process.cwd(), '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'test-dist', 'dist', 'out', '.next', '.turbo', 'release']);
const MODE = new RegExp('mode[ ]*&[ ]*0o777');
const GUARD = new RegExp('win32|SKIP_POSIX|POSIX_ONLY|skip:');
const TEST_START = new RegExp('[^a-zA-Z_](it|test)[(]');

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (name.endsWith('.test.ts') || name.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

test('every file-mode assertion in a test skips on Windows', () => {
  const unguarded: string[] = [];
  for (const file of testFiles(path.join(ROOT, 'packages'))) {
    if (path.basename(file) === 'test-hygiene.test.ts') continue;
    const lines = readFileSync(file, 'utf8').split(String.fromCharCode(10));
    lines.forEach((line, index) => {
      if (!MODE.test(line)) return;
      // A helper that returns the mode is not an assertion; its callers are.
      if (line.trim().startsWith('return ')) return;
      if (GUARD.test(lines.slice(Math.max(0, index - 6), index + 1).join(' '))) return;
      let start = index;
      while (start > 0 && !TEST_START.test(' ' + lines[start])) start -= 1;
      if (GUARD.test(lines[start] ?? '')) return;
      unguarded.push(path.relative(ROOT, file) + ':' + (index + 1));
    });
  }
  assert.deepEqual(unguarded, [], 'mode assertions without a Windows guard');
});
