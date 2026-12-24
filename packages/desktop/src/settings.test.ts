import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadSettings, saveSettings, settingsPath, SettingsSchema } from './settings';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-desktop-settings-'));
}

test('missing file gives defaults with no problem', () => {
  const dir = tempDir();
  const loaded = loadSettings(settingsPath(dir));
  assert.deepEqual(loaded, { settings: { version: 1 } });
});

test('save then load round-trips, owner-only, no temp file left', () => {
  const dir = tempDir();
  const file = settingsPath(path.join(dir, 'nested'));
  const value = { version: 1 as const, workspace: path.join(dir, 'ws'), cliPath: '/usr/local/bin/vigyl' };
  saveSettings(file, value);
  assert.deepEqual(loadSettings(file).settings, value);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('save replaces atomically and keeps 0600 over a looser old file', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  fs.writeFileSync(file, '{"version":1}', { mode: 0o644 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o644);
  saveSettings(file, { version: 1, workspace: '/tmp/a' });
  assert.equal(loadSettings(file).settings.workspace, '/tmp/a');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('invalid settings are refused on save and nothing is written', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  assert.throws(() => saveSettings(file, { version: 1, workspace: 'relative/path' }));
  assert.throws(() => saveSettings(file, { version: 1, cliPath: '/usr/bin/vigyl' + String.fromCharCode(10) + 'x' }));
  assert.throws(() => saveSettings(file, { version: 1, licenseKey: 'k' } as never));
  assert.throws(() => saveSettings(file, { version: 2 } as never));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a bad file on disk is ignored with a reason, never trusted', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  for (const body of [
    'not json',
    '[]',
    '{"version":1,"workspace":"relative"}',
    '{"version":1,"license_key":"abc"}',
    '{"version":1,"workspace":42}',
  ]) {
    fs.writeFileSync(file, body);
    const loaded = loadSettings(file);
    assert.deepEqual(loaded.settings, { version: 1 }, body);
    assert.ok(loaded.problem !== undefined, body);
  }
  fs.writeFileSync(file, 'x'.repeat(70 * 1024));
  assert.equal(loadSettings(file).problem, 'settings file is too large');
});

test('the schema has no field for a secret', () => {
  const keys = Object.keys(SettingsSchema.shape).sort();
  assert.deepEqual(keys, ['cliPath', 'nodePath', 'version', 'workspace']);
});
