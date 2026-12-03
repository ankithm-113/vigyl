import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

// Release prep found eight hard-coded version strings outside package.json
// (Month 3 Day 30). A release bump that misses one ships a binary reporting
// the wrong version, so all of them are checked against the root here.
// Tests run from packages/cli, so the repo root is two levels up.
const ROOT = path.resolve(process.cwd(), '..', '..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const pkg = (dir: string) => JSON.parse(read(path.join(dir, 'package.json'))) as {
  version: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const expected = pkg('.').version;

test('every package is at the root version', () => {
  for (const dir of ['packages/daemon', 'packages/cli', 'packages/slm', 'packages/mcp-servers', 'packages/app']) {
    assert.equal(pkg(dir).version, expected, dir);
  }
  const app = JSON.parse(read('packages/app/app.json')) as { expo: { version: string } };
  assert.equal(app.expo.version, expected, 'app.json');
});

test('internal @vigylx dependencies point at the root version', () => {
  for (const dir of ['packages/cli', 'packages/slm', 'packages/app', 'packages/mcp-servers', 'packages/daemon']) {
    const { dependencies = {}, devDependencies = {} } = pkg(dir);
    for (const [name, range] of Object.entries({ ...dependencies, ...devDependencies })) {
      if (!name.startsWith('@vigylx/')) continue;
      assert.equal(range.replace(/^[~^]/, ''), expected, dir + ' -> ' + name);
    }
  }
});

test('version constants in source match the root version', () => {
  const constants: [string, string][] = [
    ['packages/daemon/src/index.ts', "export const VERSION = '"],
    ['packages/daemon/src/daemon.ts', "export const DAEMON_VERSION = '"],
    ['packages/daemon/src/mcp-guy.ts', "name: 'vigyl-daemon', version: '"],
    ['packages/mcp-servers/src/database/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/firebase/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/github/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/vercel/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/railway/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/supabase/index.ts', "const VERSION = '"],
    ['packages/mcp-servers/src/aws/index.ts', "const VERSION = '"],
    ['packages/cli/src/commands/start.ts', "version: '"],
    ['packages/cli/src/run.ts', "version: '"],
  ];
  for (const [file, prefix] of constants) {
    const source = read(file);
    const at = source.indexOf(prefix);
    assert.ok(at >= 0, file + ' has no version constant');
    const value = source.slice(at + prefix.length, source.indexOf("'", at + prefix.length));
    assert.equal(value, expected, file);
  }
});
