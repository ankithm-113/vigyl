/**
 * `vigyl recordings ...` (Month 16, feature 55): the session recordings in
 * <workspace>/.vigyl/recordings. Read-only: nothing here records, edits or
 * rotates.
 *
 *   list                  newest first
 *   show <id>             details and the recorded text, escapes removed
 *   play <id> [--speed]   replay at the recorded pace (pauses capped at 2 s)
 *   export <id> [--out]   a copy of the .cast file (0600), for asciinema play
 *
 * play and show never write a recorded escape sequence to this terminal:
 * everything goes through TerminalTextFilter, so a recorded clipboard write
 * (OSC 52) or title change cannot reach it. For colours, export the file and
 * play it with asciinema.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  RecordingStore,
  RecordingsConfigSchema,
  castText,
  isRecordingId,
  loadConfig,
  replayEvents,
  type RecordingMeta,
  type VigylConfig,
} from '@vigylx/daemon';

export interface RecordingsCommandOptions {
  loadConfig?: () => VigylConfig;
  /** Where play and show write (tests). */
  write?: (text: string) => void;
  /** The pause between events (tests pass one that does not wait). */
  sleep?: (ms: number) => Promise<void>;
}

const NL = String.fromCharCode(10);
const IDLE_CAP_SECONDS = 2;
const MAX_SPEED = 100;

function fail(message: string): number {
  console.error(chalk.red('✗ ' + message));
  return 1;
}

function openStore(options: RecordingsCommandOptions): { store: RecordingStore; config: VigylConfig } | string {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    const settings = config.recordings ?? RecordingsConfigSchema.parse({});
    return { store: new RecordingStore({ stateDir: path.join(config.workspace_root, '.vigyl'), settings }), config };
  } catch (err) {
    return err instanceof ConfigError ? err.message : String(err);
  }
}

function writer(options: RecordingsCommandOptions): (text: string) => void {
  return options.write ?? ((text: string) => void process.stdout.write(text));
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function formatRecordingLine(meta: RecordingMeta): string {
  const length = meta.durationSec === undefined ? 'running' : meta.durationSec.toFixed(1) + ' s';
  const exit = meta.exitCode === undefined ? '' : ' exit ' + meta.exitCode;
  return (
    meta.id + '  ' + chalk.gray(meta.startedAt.slice(0, 19).replace('T', ' ') + ' UTC') + '  ' +
    meta.kind.padEnd(8) + ' ' + length.padStart(9) + exit.padEnd(8) + ' ' + sizeText(meta.bytes).padStart(9) +
    (meta.truncated ? ' (cut)' : '') + '  ' + meta.title
  );
}

export function recordingsList(options: RecordingsCommandOptions = {}): number {
  const opened = openStore(options);
  if (typeof opened === 'string') return fail(opened);
  const list = opened.store.list();
  if (list.length === 0) {
    console.log(chalk.gray('No recordings in ' + opened.store.dir + '.'));
    if (!opened.store.enabled) console.log(chalk.gray('Recordings are off. Set "recordings": { "enabled": true } in vigyl.config.json and restart the daemon.'));
    return 0;
  }
  for (const meta of list) console.log(formatRecordingLine(meta));
  console.log(chalk.gray(list.length + (list.length === 1 ? ' recording' : ' recordings') + '. Play one: vigyl recordings play <id>'));
  return 0;
}

function load(id: string, options: RecordingsCommandOptions): { store: RecordingStore; meta: RecordingMeta } | string {
  if (!isRecordingId(id)) return 'That is not a recording id. See: vigyl recordings list';
  const opened = openStore(options);
  if (typeof opened === 'string') return opened;
  const meta = opened.store.get(id);
  if (meta === undefined) return 'No recording ' + id + '.';
  return { store: opened.store, meta };
}

export function recordingsShow(id: string, options: RecordingsCommandOptions = {}): number {
  const loaded = load(id, options);
  if (typeof loaded === 'string') return fail(loaded);
  const data = loaded.store.read(id);
  if (data === undefined) return fail('Recording ' + id + ' is not a valid asciinema v2 file.');
  const { meta } = loaded;
  console.log(chalk.bold('Recording ' + meta.id));
  console.log('Title:    ' + meta.title);
  console.log('Kind:     ' + meta.kind);
  console.log('Started:  ' + meta.startedAt);
  if (meta.endedAt !== undefined) console.log('Ended:    ' + meta.endedAt);
  if (meta.durationSec !== undefined) console.log('Length:   ' + meta.durationSec.toFixed(1) + ' s');
  if (meta.exitCode !== undefined) console.log('Exit:     ' + meta.exitCode);
  console.log('Size:     ' + sizeText(meta.bytes) + (meta.truncated ? ' (stopped at the size limit)' : ''));
  console.log('Events:   ' + data.events.length + (data.skipped > 0 ? ' (' + data.skipped + ' unreadable lines skipped)' : ''));
  console.log(chalk.gray('-- output (escape sequences removed) --'));
  const text = castText(data);
  writer(options)(text.endsWith(NL) || text === '' ? text : text + NL);
  return 0;
}

export function parseSpeed(value: string | undefined): number | undefined {
  if (value === undefined) return 1;
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed <= 0 || speed > MAX_SPEED) return undefined;
  return speed;
}

export async function recordingsPlay(
  id: string,
  flags: { speed?: string } = {},
  options: RecordingsCommandOptions = {},
): Promise<number> {
  const speed = parseSpeed(flags.speed);
  if (speed === undefined) return fail('--speed is a number above 0 and at most ' + MAX_SPEED + ', e.g. 2.');
  const loaded = load(id, options);
  if (typeof loaded === 'string') return fail(loaded);
  const data = loaded.store.read(id);
  if (data === undefined) return fail('Recording ' + id + ' is not a valid asciinema v2 file.');
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const write = writer(options);
  const { events } = replayEvents(data);
  let previous = 0;
  for (const event of events) {
    const gap = Math.min(Math.max(event.time - previous, 0), IDLE_CAP_SECONDS) / speed;
    previous = event.time;
    if (gap > 0) await sleep(gap * 1000);
    write(event.text);
  }
  write(NL);
  console.error(chalk.gray('End of recording ' + id + ' (' + events.length + ' events, escape sequences removed).'));
  return 0;
}

export function recordingsExport(id: string, flags: { out?: string } = {}, options: RecordingsCommandOptions = {}): number {
  const loaded = load(id, options);
  if (typeof loaded === 'string') return fail(loaded);
  const dest = path.resolve(flags.out ?? id + '.cast');
  if (fs.existsSync(dest)) return fail(dest + ' already exists. Choose another --out.');
  try {
    loaded.store.exportTo(id, dest);
  } catch (err) {
    return fail('Could not export: ' + (err instanceof Error ? err.message : String(err)));
  }
  console.log(chalk.green('✓ Exported to ' + dest) + chalk.gray(' (asciinema v2; play it with: asciinema play ' + path.basename(dest) + ')'));
  return 0;
}
