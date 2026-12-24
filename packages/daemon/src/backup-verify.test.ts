import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { SKIP_POSIX_ONLY, fakeBin, type FakeBin } from './fake-bin.test';
import {
  BackupVerifier,
  BackupVerifyConfigSchema,
  BackupVerifyError,
  findBackup,
  formatBackupRun,
  globMatch,
  scratchTarget,
  type BackupRun,
} from './backup-verify';

const NL = String.fromCharCode(10);
const HOUR = 3_600_000;
const LIST_OK = [';', '; Archive created at 2026-12-24', ';', '215; 1259 16386 TABLE public users app', '216; 1259 16390 TABLE public orders app', ''].join(NL);

const fakes: FakeBin[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});

function setup(jobs: unknown[], env: Record<string, string> = {}) {
  const fake = fakeBin(['pg_restore', 'psql']);
  fakes.push(fake);
  Object.assign(fake.env, env);
  fs.mkdirSync(path.join(fake.workspace, 'backups'));
  const failed: BackupRun[] = [];
  const historyFile = path.join(fake.workspace, '.vigyl', 'backup-verify.json');
  const verifier = new BackupVerifier({
    config: BackupVerifyConfigSchema.parse({ enabled: true, jobs }),
    workspace: fake.workspace,
    historyFile,
    env: fake.env,
    onFail: (run) => failed.push(run),
    readTimeoutMs: 10_000,
  });
  const dump = (name: string, bytes: number, ageHours: number): string => {
    const file = path.join(fake.workspace, 'backups', name);
    fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    const at = new Date(Date.now() - ageHours * HOUR);
    fs.utimesSync(file, at, at);
    return file;
  };
  return { fake, verifier, failed, historyFile, dump };
}

describe('backup verify: checks', () => {
  it('passes a fresh, big enough, readable dump, picking the newest match', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, verifier, failed, historyFile, dump } = setup([{ name: 'main', file: 'backups/db-*.dump', min_bytes: 100 }]);
    dump('db-old.dump', 500, 30);
    const newest = dump('db-new.dump', 500, 2);
    dump('other.sql', 500, 1);
    fake.setRules([{ when: 'pg_restore --list', stdout: LIST_OK }]);
    const [run] = await verifier.verifyAll();
    assert.equal(run!.ok, true, formatBackupRun(run!));
    assert.equal(run!.file, 'backups/db-new.dump');
    assert.deepEqual(run!.steps.map((s) => s.name), ['exists', 'size', 'age', 'archive']);
    assert.match(run!.steps[3]!.detail, /2 archive entries/);
    assert.deepEqual(fake.calls().map((c) => c.args), [['--list', newest]]);
    assert.equal(fake.calls()[0]!.env.OPENAI_API_KEY, null);
    assert.equal(failed.length, 0);
    assert.equal(verifier.history().length, 1);
    if (process.platform !== 'win32') assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(fake.root, 'pwned')), false);
  });

  it('fails a missing, small or stale dump without running pg_restore, and alerts', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, verifier, failed, dump } = setup([
      { name: 'none', file: 'backups/nothing-*.dump' },
      { name: 'small', file: 'backups/small.dump', min_bytes: 1000 },
      { name: 'stale', dir: 'backups', max_age_hours: 24 },
    ]);
    dump('small.dump', 10, 1);
    dump('stale.dump', 5000, 48);
    fs.utimesSync(path.join(fake.workspace, 'backups', 'small.dump'), new Date(Date.now() - 50 * HOUR), new Date(Date.now() - 50 * HOUR));
    const runs = await verifier.verifyAll();
    assert.deepEqual(runs.map((r) => r.ok), [false, false, false]);
    assert.match(runs[0]!.steps[0]!.detail, /no file matches backups[/]nothing-[*].dump/);
    assert.match(runs[1]!.steps.find((s) => s.name === 'size')!.detail, /10 bytes, under the minimum of 1000/);
    assert.match(runs[2]!.steps.find((s) => s.name === 'age')!.detail, /older than 24/);
    assert.equal(fake.calls().length, 0);
    assert.equal(failed.length, 3);
  });

  it('fails a corrupt archive, and says when pg_restore is not installed', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, verifier, dump } = setup([{ name: 'main', file: 'backups/db.dump' }]);
    dump('db.dump', 5000, 1);
    fake.setRules([{ when: 'pg_restore --list', code: 1, stderr: 'pg_restore: error: input file does not appear to be a valid archive' }]);
    const [bad] = await verifier.verifyAll('main');
    assert.equal(bad!.ok, false);
    assert.match(bad!.steps[3]!.detail, /pg_restore failed [(]exit 1[)]: pg_restore: error: input file does not appear/);

    fs.rmSync(path.join(fake.bin, 'pg_restore'));
    const [missing] = await verifier.verifyAll('main');
    assert.match(missing!.steps[3]!.detail, /pg_restore is not installed/);
  });

  it('keeps every path inside the workspace', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake } = setup([]);
    fs.mkdirSync(path.join(fake.root, 'outside'));
    fs.writeFileSync(path.join(fake.root, 'outside', 'x.dump'), 'x');
    fs.symlinkSync(path.join(fake.root, 'outside'), path.join(fake.workspace, 'link'));
    fs.symlinkSync(path.join(fake.root, 'outside', 'x.dump'), path.join(fake.workspace, 'backups', 'evil.dump'));
    const job = (spec: Record<string, unknown>) => BackupVerifyConfigSchema.parse({ jobs: [{ name: 'j', ...spec }] }).jobs[0]!;
    assert.match(String(findBackup(fake.workspace, job({ file: '../outside/x.dump' }))), /not inside the workspace/);
    assert.match(String(findBackup(fake.workspace, job({ dir: 'link' }))), /not inside the workspace/);
    assert.match(String(findBackup(fake.workspace, job({ file: 'backups/evil.dump' }))), /no file matches/);
    assert.match(String(findBackup(fake.workspace, job({ file: 'b*/x.dump' }))), /not inside|file name only/);
  });

  it('records history in order and keeps unknown job names out', { skip: SKIP_POSIX_ONLY }, async () => {
    const { verifier } = setup([{ name: 'main', file: 'backups/none.dump' }]);
    await verifier.verifyAll();
    await verifier.verifyAll('main');
    assert.equal(verifier.history().length, 2);
    await assert.rejects(verifier.verifyAll('nope'), BackupVerifyError);
  });
});

describe('backup verify: restore into a scratch database', () => {
  const RESTORE_JOB = { name: 'main', file: 'backups/db.dump', restore: { scratch_url_env: 'BACKUP_SCRATCH_URL', table: 'public.users', min_rows: 10 } };

  it('refuses a restore target not named for it, before pg_restore runs', { skip: SKIP_POSIX_ONLY }, async () => {
    for (const db of ['app', 'production', 'postgres']) {
      const { fake, verifier, dump } = setup([RESTORE_JOB], { BACKUP_SCRATCH_URL: 'postgres://u:pw@db.internal:5432/' + db });
      dump('db.dump', 5000, 1);
      fake.setRules([{ when: 'pg_restore --list', stdout: LIST_OK }]);
      const [run] = await verifier.verifyAll();
      assert.equal(run!.ok, false);
      const restore = run!.steps.find((s) => s.name === 'restore')!;
      assert.match(restore.detail, new RegExp('refused: the restore target database "' + db + '" does not contain'));
      assert.deepEqual(fake.calls().map((c) => c.args[0]), ['--list'], 'only the read-only list ran');
    }
  });

  it('restores with --clean --if-exists --no-owner, password only in the environment, then counts rows', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, verifier, dump } = setup([RESTORE_JOB], { BACKUP_SCRATCH_URL: 'postgresql://verifier:s3cr%40t@db.internal:6543/app_scratch?sslmode=require' });
    const file = dump('db.dump', 5000, 1);
    fake.setRules([
      { when: 'pg_restore --list', stdout: LIST_OK },
      { when: 'pg_restore --clean', stdout: '' },
      { when: 'psql -X', stdout: '42' + NL },
    ]);
    const [run] = await verifier.verifyAll();
    assert.equal(run!.ok, true, formatBackupRun(run!));
    const calls = fake.calls();
    assert.deepEqual(calls[1]!.args, ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--dbname', 'app_scratch', file]);
    assert.equal(calls[1]!.env.PGPASSWORD, 's3cr@t');
    assert.equal(calls[1]!.env.PGHOST, 'db.internal');
    assert.equal(calls[1]!.env.PGPORT, '6543');
    assert.equal(calls[1]!.env.PGUSER, 'verifier');
    assert.equal(calls[1]!.env.PGSSLMODE, 'require');
    for (const call of calls) assert.ok(!call.args.join(' ').includes('s3cr'), 'the password is never an argument');
    assert.equal(calls[0]!.env.PGPASSWORD, null, 'the list step gets no database credentials');
    assert.deepEqual(calls[2]!.args, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT count(*) FROM "public"."users"']);
    assert.match(run!.steps[5]!.detail, /42 rows in public.users/);
    assert.ok(!JSON.stringify(verifier.history()).includes('s3cr'), 'history holds no credentials');
  });

  it('fails when too few rows come back, or the restore fails', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, verifier, dump, failed } = setup([RESTORE_JOB], { BACKUP_SCRATCH_URL: 'postgres://localhost/verify_db' });
    dump('db.dump', 5000, 1);
    fake.setRules([{ when: 'pg_restore --list', stdout: LIST_OK }, { when: 'pg_restore --clean', stdout: '' }, { when: 'psql', stdout: '3' }]);
    const [few] = await verifier.verifyAll();
    assert.equal(few!.ok, false);
    assert.match(few!.steps[5]!.detail, /3 rows in public.users, under the minimum of 10/);
    fake.setRules([{ when: 'pg_restore --list', stdout: LIST_OK }, { when: 'pg_restore --clean', code: 1, stderr: 'pg_restore: error: could not connect' }]);
    const [broken] = await verifier.verifyAll();
    assert.match(broken!.steps[4]!.detail, /could not connect/);
    assert.equal(failed.length, 2);
  });

  it('checks the scratch URL itself', () => {
    assert.equal(scratchTarget(undefined, 'X'), 'X is not set');
    assert.equal(scratchTarget('not a url', 'X'), 'X is not a valid URL');
    assert.equal(scratchTarget('mysql://h/scratch', 'X'), 'X must be a postgres:// URL');
    assert.equal(scratchTarget('postgres://h/', 'X'), 'X names no database');
    assert.match(String(scratchTarget('postgres://h/prod?options=scratch', 'X')), /refused/);
    const ok = scratchTarget('postgres://h/Restore_Verify', 'X');
    assert.ok(typeof ok !== 'string');
    if (typeof ok !== 'string') assert.equal(ok.database, 'Restore_Verify');
  });
});

describe('backup verify: config and glob', () => {
  it('needs exactly one of file or dir, unique names, and an env var NAME for the URL', () => {
    assert.equal(BackupVerifyConfigSchema.safeParse({ jobs: [{ name: 'a' }] }).success, false);
    assert.equal(BackupVerifyConfigSchema.safeParse({ jobs: [{ name: 'a', file: 'x', dir: 'y' }] }).success, false);
    assert.equal(BackupVerifyConfigSchema.safeParse({ jobs: [{ name: 'a', file: 'x' }, { name: 'a', file: 'y' }] }).success, false);
    assert.equal(BackupVerifyConfigSchema.safeParse({ jobs: [{ name: 'a', file: 'x', restore: { scratch_url_env: 'postgres://h/scratch' } }] }).success, false);
    assert.equal(BackupVerifyConfigSchema.safeParse({ jobs: [{ name: 'a', file: 'x', restore: { scratch_url_env: 'S', table: 'users; drop' } }] }).success, false);
    const parsed = BackupVerifyConfigSchema.parse({});
    assert.equal(parsed.enabled, false);
  });

  it('matches * and ? in a file name', () => {
    assert.equal(globMatch('db-*.dump', 'db-2026-12-24.dump'), true);
    assert.equal(globMatch('db-*.dump', 'db-.dump'), true);
    assert.equal(globMatch('db-*.dump', 'db-x.sql'), false);
    assert.equal(globMatch('db-??.dump', 'db-01.dump'), true);
    assert.equal(globMatch('db-??.dump', 'db-1.dump'), false);
    assert.equal(globMatch('*', 'anything'), true);
  });
});
