/**
 * Backup verification (Month 15, feature 46): is last night's Postgres dump
 * really there, recent, and restorable?
 *
 * Each `backup_verify.jobs` entry names a dump in the workspace (a file
 * glob, or the newest file in a directory) and checks, in order:
 *   1. the file exists;
 *   2. it is at least `min_bytes`;
 *   3. it is newer than `max_age_hours`;
 *   4. `pg_restore --list` reads it (the archive is not truncated or corrupt);
 *   5. optionally, a full restore into a scratch database, then a row count.
 *
 * Step 5 is destructive by nature (--clean drops what is there), so it runs
 * ONLY when the scratch URL, read from the environment variable the job
 * names, points at a database whose name contains "scratch" or "verify".
 * Anything else is refused before pg_restore is started: a restore into the
 * wrong database is how a backup check deletes production. The URL is split
 * into PG* environment variables for the child, so the password never sits
 * on a command line.
 *
 * S3 or volume snapshot checks are not here: only Postgres dumps.
 *
 * Each run is recorded in .vigyl/backup-verify.json (0600, the last 200).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

import { logger } from './logger';
import { lastLine, opsChildEnv, runOps, type OpsRun, type OpsRunOptions } from './ops-cli';

export const PG_RESTORE = 'pg_restore';
export const PSQL = 'psql';
export const HISTORY_LIMIT = 200;
export const SCRATCH_WORDS = ['scratch', 'verify'] as const;

const ENV_NAME = new RegExp('^[A-Z_][A-Z0-9_]{0,63}$');
const IDENT = new RegExp('^[a-zA-Z_][a-zA-Z0-9_]{0,62}([.][a-zA-Z_][a-zA-Z0-9_]{0,62})?$');
const JOB_NAME = new RegExp('^[a-z0-9][a-z0-9_-]{0,39}$');

export const BackupJobSchema = z
  .object({
    name: z.string().regex(JOB_NAME, 'lowercase letters, digits, - and _ (max 40)'),
    /** A file or glob in the workspace, e.g. backups/db-*.dump (* and ? in the file name only). */
    file: z.string().min(1).max(1024).optional(),
    /** Or: the newest file in this workspace directory. */
    dir: z.string().min(1).max(1024).optional(),
    min_bytes: z.number().int().min(1).default(1024),
    max_age_hours: z.number().min(1).max(24 * 90).default(26),
    restore: z
      .object({
        /** The NAME of the env var holding the scratch database URL; never the URL itself. */
        scratch_url_env: z.string().regex(ENV_NAME, 'an environment variable name, e.g. BACKUP_SCRATCH_URL'),
        /** A table to count after the restore (schema.table allowed); without it, the user tables are counted. */
        table: z.string().regex(IDENT, 'a table name, optionally schema.table').optional(),
        min_rows: z.number().int().min(0).default(1),
        timeout_minutes: z.number().int().min(1).max(240).default(30),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((job) => (job.file === undefined) !== (job.dir === undefined), { error: 'needs exactly one of file or dir' });

export const BackupVerifyConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    interval_hours: z.number().int().min(1).max(168).default(24),
    jobs: z.array(BackupJobSchema).max(50).default([]),
  })
  .strict()
  .refine((config) => new Set(config.jobs.map((j) => j.name)).size === config.jobs.length, { error: 'job names must be unique' });

export type BackupJob = z.infer<typeof BackupJobSchema>;
export type BackupVerifyConfig = z.infer<typeof BackupVerifyConfigSchema>;

export interface CheckStep {
  name: 'exists' | 'size' | 'age' | 'archive' | 'restore' | 'rows';
  ok: boolean;
  detail: string;
}

export interface BackupRun {
  job: string;
  at: string;
  ok: boolean;
  /** Workspace-relative. */
  file?: string;
  bytes?: number;
  steps: CheckStep[];
}

export class BackupVerifyError extends Error {}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

/** Resolve a workspace path through realpath and require it to stay inside. */
function confine(workspace: string, given: string): string | undefined {
  const candidate = path.resolve(workspace, given);
  if (!inside(workspace, candidate)) return undefined;
  try {
    const real = fs.realpathSync(candidate);
    return inside(workspace, real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** '*' and '?' in a file name, nothing else special. */
export function globMatch(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = n;
    } else if (star !== -1) {
      p = star + 1;
      n = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

export interface FoundFile {
  path: string;
  bytes: number;
  mtimeMs: number;
}

/** The newest matching regular file inside the workspace, or a reason there is none. */
export function findBackup(given: string, job: BackupJob): FoundFile | string {
  // Real paths are compared, so the workspace must be real too (macOS /var is /private/var).
  let workspace: string;
  try {
    workspace = fs.realpathSync(given);
  } catch {
    return 'the workspace does not exist';
  }
  let dir: string;
  let pattern: string;
  if (job.dir !== undefined) {
    const real = confine(workspace, job.dir);
    if (real === undefined) return 'the directory ' + job.dir + ' is not inside the workspace or does not exist';
    dir = real;
    pattern = '*';
  } else {
    const file = job.file!;
    const base = path.basename(file);
    const parent = confine(workspace, path.dirname(file));
    if (parent === undefined) return 'the directory of ' + file + ' is not inside the workspace or does not exist';
    if (path.dirname(file).includes('*') || path.dirname(file).includes('?')) return 'wildcards are allowed in the file name only';
    dir = parent;
    pattern = base;
  }
  let best: FoundFile | undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 'the directory cannot be read';
  }
  for (const entry of entries) {
    if (!globMatch(pattern, entry.name)) continue;
    const full = path.join(dir, entry.name);
    const real = confine(workspace, full);
    if (real === undefined) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(real);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (best === undefined || stat.mtimeMs > best.mtimeMs) best = { path: real, bytes: stat.size, mtimeMs: stat.mtimeMs };
  }
  return best ?? 'no file matches ' + (job.file ?? job.dir + '/*');
}

export interface ScratchTarget {
  database: string;
  env: Record<string, string | undefined>;
}

/**
 * The scratch database from its URL, or the reason it is refused. Only
 * postgres:// and postgresql:// URLs, and only a database whose name
 * contains "scratch" or "verify".
 */
export function scratchTarget(url: string | undefined, envName: string): ScratchTarget | string {
  if (url === undefined || url.trim() === '') return envName + ' is not set';
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return envName + ' is not a valid URL';
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return envName + ' must be a postgres:// URL';
  let database: string;
  try {
    database = decodeURIComponent(parsed.pathname.replace(new RegExp('^/'), ''));
  } catch {
    return envName + ' has a database name that cannot be read';
  }
  if (database === '' || database.includes('/')) return envName + ' names no database';
  const lower = database.toLowerCase();
  if (!SCRATCH_WORDS.some((word) => lower.includes(word))) {
    return 'refused: the restore target database "' + database + '" does not contain "scratch" or "verify" in its name. ' +
      'A full restore drops and recreates objects, so it only ever runs against a database named for it.';
  }
  const sslmode = parsed.searchParams.get('sslmode');
  return {
    database,
    env: {
      PGHOST: parsed.hostname === '' ? undefined : unbracket(parsed.hostname),
      PGPORT: parsed.port === '' ? undefined : parsed.port,
      PGUSER: parsed.username === '' ? undefined : decodeURIComponent(parsed.username),
      PGPASSWORD: parsed.password === '' ? undefined : decodeURIComponent(parsed.password),
      PGDATABASE: database,
      PGSSLMODE: sslmode ?? undefined,
    },
  };
}

/** URL hostnames keep IPv6 brackets; libpq wants the bare address. */
function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function quoteIdent(ident: string): string {
  return ident.split('.').map((part) => '"' + part + '"').join('.');
}

export interface BackupVerifierOptions {
  config: BackupVerifyConfig;
  workspace: string;
  historyFile?: string;
  env?: NodeJS.ProcessEnv;
  run?: (bin: string, args: readonly string[], options: OpsRunOptions) => Promise<OpsRun>;
  now?: () => number;
  /** Failed runs, for alerts. */
  onFail?: (run: BackupRun) => void;
  /** pg_restore --list and the row query. */
  readTimeoutMs?: number;
}

function ranOk(result: OpsRun): result is { status: 'ran'; code: number; stdout: string; stderr: string } {
  return result.status === 'ran' && result.code === 0;
}

function why(bin: string, result: OpsRun): string {
  switch (result.status) {
    case 'missing':
      return bin + ' is not installed (or not on the PATH)';
    case 'timeout':
      return bin + ' did not finish within ' + result.seconds + ' seconds';
    case 'failed':
      return result.message;
    case 'ran': {
      const said = lastLine(result.stderr || result.stdout);
      return bin + ' failed (exit ' + result.code + ')' + (said ? ': ' + said : '');
    }
  }
}

export class BackupVerifier {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly options: BackupVerifierOptions) {}

  get jobs(): readonly BackupJob[] {
    return this.options.config.jobs;
  }

  /** Verify one job now. Never throws for a failed check: that is a failed run. */
  async verify(job: BackupJob): Promise<BackupRun> {
    const now = (this.options.now ?? Date.now)();
    const run = this.options.run ?? runOps;
    const env = this.options.env ?? process.env;
    const workspace = this.options.workspace;
    const readTimeoutMs = this.options.readTimeoutMs ?? 120_000;
    const steps: CheckStep[] = [];
    const record: BackupRun = { job: job.name, at: new Date(now).toISOString(), ok: false, steps };
    const finish = (): BackupRun => {
      record.ok = steps.length > 0 && steps.every((s) => s.ok);
      this.record(record);
      if (!record.ok) {
        try {
          this.options.onFail?.(record);
        } catch (err) {
          logger.warn('Backup alert failed', { reason: err instanceof Error ? err.message : String(err) });
        }
      }
      return record;
    };

    const found = findBackup(workspace, job);
    if (typeof found === 'string') {
      steps.push({ name: 'exists', ok: false, detail: found });
      return finish();
    }
    let root = workspace;
    try {
      root = fs.realpathSync(workspace);
    } catch {
      // findBackup already found a file under it, so this does not happen.
    }
    record.file = path.relative(root, found.path).split(path.sep).join('/');
    record.bytes = found.bytes;
    steps.push({ name: 'exists', ok: true, detail: record.file });
    steps.push({
      name: 'size',
      ok: found.bytes >= job.min_bytes,
      detail: found.bytes + ' bytes' + (found.bytes >= job.min_bytes ? '' : ', under the minimum of ' + job.min_bytes),
    });
    const ageHours = Math.max(0, (now - found.mtimeMs) / 3_600_000);
    steps.push({
      name: 'age',
      ok: ageHours <= job.max_age_hours,
      detail: ageHours.toFixed(1) + ' hours old' + (ageHours <= job.max_age_hours ? '' : ', older than ' + job.max_age_hours),
    });
    if (steps.some((s) => !s.ok)) return finish();

    const childEnv = opsChildEnv(env);
    const list = await run(PG_RESTORE, ['--list', found.path], { cwd: workspace, env: childEnv, timeoutMs: readTimeoutMs });
    if (!ranOk(list)) {
      steps.push({ name: 'archive', ok: false, detail: why(PG_RESTORE, list) });
      return finish();
    }
    const entries = list.stdout.split(String.fromCharCode(10)).filter((line) => line.trim() !== '' && !line.startsWith(';')).length;
    steps.push({ name: 'archive', ok: entries > 0, detail: entries > 0 ? entries + ' archive entries' : 'the archive lists no entries' });
    if (entries === 0 || job.restore === undefined) return finish();

    const target = scratchTarget(env[job.restore.scratch_url_env], job.restore.scratch_url_env);
    if (typeof target === 'string') {
      steps.push({ name: 'restore', ok: false, detail: target });
      return finish();
    }
    const restoreEnv = opsChildEnv(env, target.env);
    const restored = await run(
      PG_RESTORE,
      ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--dbname', target.database, found.path],
      { cwd: workspace, env: restoreEnv, timeoutMs: job.restore.timeout_minutes * 60_000 },
    );
    if (!ranOk(restored)) {
      steps.push({ name: 'restore', ok: false, detail: why(PG_RESTORE, restored) });
      return finish();
    }
    steps.push({ name: 'restore', ok: true, detail: 'restored into ' + target.database });

    const sql = job.restore.table !== undefined
      ? 'SELECT count(*) FROM ' + quoteIdent(job.restore.table)
      : "SELECT count(*) FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')";
    const counted = await run(PSQL, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], { cwd: workspace, env: restoreEnv, timeoutMs: readTimeoutMs });
    if (!ranOk(counted)) {
      steps.push({ name: 'rows', ok: false, detail: why(PSQL, counted) });
      return finish();
    }
    const n = Number(counted.stdout.trim());
    const min = job.restore.table !== undefined ? job.restore.min_rows : Math.max(1, job.restore.min_rows);
    const what = job.restore.table !== undefined ? 'rows in ' + job.restore.table : 'tables restored';
    steps.push({
      name: 'rows',
      ok: Number.isInteger(n) && n >= min,
      detail: Number.isInteger(n) ? n + ' ' + what + (n >= min ? '' : ', under the minimum of ' + min) : 'the count query returned no number',
    });
    return finish();
  }

  /** Every job, or the one named. */
  async verifyAll(name?: string): Promise<BackupRun[]> {
    const jobs = name === undefined ? this.jobs : this.jobs.filter((j) => j.name === name);
    if (name !== undefined && jobs.length === 0) throw new BackupVerifyError('No backup job named "' + name + '" in backup_verify.jobs.');
    const out: BackupRun[] = [];
    for (const job of jobs) out.push(await this.verify(job));
    return out;
  }

  /** The recorded runs, oldest first. */
  history(): BackupRun[] {
    const file = this.options.historyFile;
    if (file === undefined) return [...this.memory];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; runs?: unknown };
      return parsed.version === 1 && Array.isArray(parsed.runs) ? (parsed.runs as BackupRun[]) : [];
    } catch {
      return [];
    }
  }

  private memory: BackupRun[] = [];

  private record(entry: BackupRun): void {
    const file = this.options.historyFile;
    const runs = [...this.history(), entry].slice(-HISTORY_LIMIT);
    if (file === undefined) {
      this.memory = runs;
      return;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, runs }), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file);
    } catch (err) {
      logger.warn('Could not save the backup verification history', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Daily when backup_verify.enabled. */
  start(): void {
    if (!this.options.config.enabled || this.jobs.length === 0 || this.timer !== undefined) return;
    const tick = async (): Promise<void> => {
      if (this.running) return;
      this.running = true;
      try {
        await this.verifyAll();
      } catch (err) {
        logger.warn('Backup verification failed', { reason: err instanceof Error ? err.message : String(err) });
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.options.config.interval_hours * 3_600_000);
    // Nothing waits on the interval; it must not keep the process alive.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function backupVerifyPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'backup-verify.json');
}

/** One line per run, then each step: for `vigyl backup verify` and alerts. */
export function formatBackupRun(run: BackupRun): string {
  const NL = String.fromCharCode(10);
  const head = (run.ok ? 'PASS ' : 'FAIL ') + run.job + (run.file ? ' (' + run.file + ')' : '');
  return [head, ...run.steps.map((s) => '  ' + (s.ok ? 'ok   ' : 'FAIL ') + s.name + ': ' + s.detail)].join(NL);
}
