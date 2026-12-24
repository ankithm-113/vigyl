/**
 * Turning DATABASE_URL into PG* variables for pg_dump and pg_restore, and the
 * rule for where a restore may go (feature 83).
 *
 * The URL is split into environment variables for the child, so the password
 * never sits on a command line (where `ps` shows it). A restore runs
 * pg_restore --clean, which drops what is there, so it only ever targets a
 * database whose name contains "scratch" or "verify" (the same rule as the
 * daemon's backup-verify.ts), or one the operator names in
 * VIGYL_DB_ALLOW_RESTORE_TO on this server's config.
 */

export const SCRATCH_WORDS = ['scratch', 'verify'] as const;

export interface PgTarget {
  /** The database name in the URL. */
  database: string;
  env: Record<string, string | undefined>;
}

/** URL hostnames keep IPv6 brackets; libpq wants the bare address. */
function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** PG* variables for a postgres:// URL, optionally pointed at another database on the same server. Throws with a message safe to show. */
export function pgEnvFromUrl(url: string | undefined, database?: string): PgTarget {
  if (url === undefined || url.trim() === '') throw new Error('DATABASE_URL is not set.');
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new Error('DATABASE_URL must be a postgres:// URL.');
  let own: string;
  try {
    own = decodeURIComponent(parsed.pathname.replace(new RegExp('^/'), ''));
  } catch {
    throw new Error('DATABASE_URL has a database name that cannot be read.');
  }
  const name = database ?? own;
  if (name === '' || name.includes('/')) throw new Error('DATABASE_URL names no database.');
  const sslmode = parsed.searchParams.get('sslmode');
  return {
    database: name,
    env: {
      PGHOST: parsed.hostname === '' ? undefined : unbracket(parsed.hostname),
      PGPORT: parsed.port === '' ? undefined : parsed.port,
      PGUSER: parsed.username === '' ? undefined : decodeURIComponent(parsed.username),
      PGPASSWORD: parsed.password === '' ? undefined : decodeURIComponent(parsed.password),
      PGDATABASE: name,
      PGSSLMODE: sslmode ?? undefined,
    },
  };
}

/** A database name usable as one argument: letters, digits, _ and -, never starting with '-'. */
export function isDatabaseName(name: string): boolean {
  return new RegExp('^[A-Za-z_][A-Za-z0-9_-]{0,62}$').test(name);
}

/** The names in VIGYL_DB_ALLOW_RESTORE_TO (comma separated). */
export function allowedRestoreTargets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '' && isDatabaseName(name));
}

/** Undefined when the restore may go to `target`, else the reason it may not. */
export function restoreRefusal(target: string, allowList: readonly string[]): string | undefined {
  if (!isDatabaseName(target)) return 'target_database must be a plain database name (letters, digits, _ and -).';
  if (allowList.includes(target)) return undefined;
  const lower = target.toLowerCase();
  if (SCRATCH_WORDS.some((word) => lower.includes(word))) return undefined;
  return 'refused: the restore target "' + target + '" does not contain "scratch" or "verify" in its name and is not in ' +
    'VIGYL_DB_ALLOW_RESTORE_TO. A restore drops and recreates objects, so it only runs against a database named for it.';
}
