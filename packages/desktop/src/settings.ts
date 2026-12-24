/**
 * The app's own settings: which workspace folder, and optionally where the
 * vigyl CLI (and node) live. Nothing secret is ever stored here: no licence
 * key, no dashboard token. The file is owner-only (0600) and written
 * atomically, so a crash mid-write leaves the old file, not half of a new one.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const SETTINGS_FILENAME = 'vigyl-desktop.json';
const MAX_SETTINGS_BYTES = 64 * 1024;

function noControlBytes(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(noControlBytes, 'must not contain control characters')
  .refine((p) => path.isAbsolute(p), 'must be an absolute path');

export const SettingsSchema = z
  .object({
    version: z.literal(1),
    /** The folder where `vigyl init` was run (it holds vigyl.config.json). */
    workspace: AbsolutePath.optional(),
    /** The vigyl binary, or the CLI's dist/index.js. Overrides the search. */
    cliPath: AbsolutePath.optional(),
    /** The node binary, used when cliPath is a .js file. */
    nodePath: AbsolutePath.optional(),
  })
  .strict();

export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = { version: 1 };

export function settingsPath(userDataDir: string): string {
  return path.join(userDataDir, SETTINGS_FILENAME);
}

export interface LoadedSettings {
  settings: Settings;
  /** Why the file was not used, when it was not (missing is not a problem). */
  problem?: string;
}

export function loadSettings(file: string): LoadedSettings {
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { settings: { ...DEFAULT_SETTINGS }, problem: 'settings path is not a file' };
    if (stat.size > MAX_SETTINGS_BYTES) return { settings: { ...DEFAULT_SETTINGS }, problem: 'settings file is too large' };
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: { ...DEFAULT_SETTINGS } };
    return { settings: { ...DEFAULT_SETTINGS }, problem: 'settings file could not be read' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, problem: 'settings file is not JSON' };
  }
  const result = SettingsSchema.safeParse(parsed);
  if (!result.success) {
    return { settings: { ...DEFAULT_SETTINGS }, problem: 'settings file is not valid: ' + result.error.issues[0]?.message };
  }
  return { settings: result.data };
}

/**
 * Validate, then write to a temp file in the same directory (0600, exclusive
 * create) and rename it over the old one. Throws if the settings are invalid.
 */
export function saveSettings(file: string, settings: Settings): void {
  const valid = SettingsSchema.parse(settings);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, '.' + path.basename(file) + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(valid, null, 2) + String.fromCharCode(10));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    // The umask can only remove bits, but a pre-existing ACL or an odd
    // filesystem can still leave more; set it explicitly before it is visible.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}
