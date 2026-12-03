/**
 * Read-only guard for supabase_db_query (Month 4 Day 11).
 *
 * The build guide's check was `sql.trim().toLowerCase().startsWith('select')`,
 * which a data-modifying CTE or a second statement walks straight past. The
 * database server (Month 2) learned that read-only must ultimately be enforced
 * by Postgres, not by reading SQL text, so this is one of three layers:
 *
 *   1. guardReadOnlySql: a lexical check that blanks out comments, string
 *      literals, quoted identifiers and dollar-quoted bodies, then requires one
 *      statement that starts with SELECT or WITH and contains no writes, no
 *      SELECT INTO, no row locks and none of a list of side-effecting functions.
 *   2. wrapForReadOnly: the query becomes a subquery. Postgres rejects a
 *      data-modifying WITH anywhere but the top level, so a write hidden in a
 *      CTE fails in the database even if layer 1 missed it. Rows are capped.
 *   3. The caller sends read_only: true, asking Supabase to run the query as
 *      its read-only role.
 *
 * Layer 1 is deliberately narrow: statements such as DROP or COMMENT cannot
 * appear inside a single SELECT, and banning those words would reject ordinary
 * columns named "comment". Escapes are built from char codes (CLAUDE.md gotcha 3).
 */

export const MAX_SQL_LENGTH = 20_000;
export const MAX_ROWS = 1000;

const LF = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

/** Words that write, or turn a SELECT into a write (SELECT ... INTO creates a table). */
const WRITE_WORDS = new Set(['insert', 'update', 'delete', 'merge', 'into']);

/** Functions with side effects or file / network access. */
const BANNED_FUNCTIONS = new Set([
  'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'set_config', 'pg_sleep',
  'pg_sleep_for', 'pg_sleep_until', 'lo_import', 'lo_export', 'lo_unlink', 'dblink', 'dblink_exec',
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file', 'nextval', 'setval',
  'pg_advisory_lock', 'pg_advisory_xact_lock', 'pg_notify', 'pg_switch_wal', 'pg_create_restore_point',
]);

export type GuardResult = { ok: true } | { ok: false; reason: string };

const isWordChar = (c: string) =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$';

/**
 * The SQL with every comment, string literal, quoted identifier and
 * dollar-quoted body replaced by a space, so what is left is code only. Returns
 * null for an unterminated literal or comment.
 */
export function stripSql(sql: string, identifiers?: string[]): string | null {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];

    if (c === '-' && next === '-') {
      const end = sql.indexOf(LF, i);
      if (end === -1) return out + ' ';
      out += ' ';
      i = end;
      continue;
    }

    if (c === '/' && next === '*') {
      // Postgres block comments nest.
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; continue; }
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; continue; }
        j++;
      }
      if (depth > 0) return null;
      out += ' ';
      i = j;
      continue;
    }

    if (c === "'") {
      // E'...' strings treat a backslash as an escape; ordinary ones only ''.
      const prev = i > 0 ? sql[i - 1]! : '';
      const before = i > 1 ? sql[i - 2]! : '';
      const escapeString = (prev === 'e' || prev === 'E') && !isWordChar(before);
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (escapeString && sql[j] === BACKSLASH) { j += 2; continue; }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return null;
      out += ' ';
      i = j + 1;
      continue;
    }

    if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue; }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return null;
      // A quoted identifier can still name a function: SELECT "pg_sleep"(5).
      identifiers?.push(sql.slice(i + 1, j).split('""').join('"'));
      out += ' ';
      i = j + 1;
      continue;
    }

    if (c === '$') {
      // $tag$ ... $tag$ (the tag may be empty). $1 is a parameter, not a quote.
      let j = i + 1;
      while (j < sql.length && sql[j] !== '$' && isWordChar(sql[j]!) && !(j === i + 1 && sql[j]! >= '0' && sql[j]! <= '9')) j++;
      if (sql[j] === '$') {
        const tag = sql.slice(i, j + 1);
        const end = sql.indexOf(tag, j + 1);
        if (end === -1) return null;
        out += ' ';
        i = end + tag.length;
        continue;
      }
    }

    out += c;
    i++;
  }
  return out;
}

function words(code: string): string[] {
  const found: string[] = [];
  let current = '';
  for (const ch of code) {
    if (isWordChar(ch) && ch !== '$') current += ch;
    else {
      if (current !== '') found.push(current.toLowerCase());
      current = '';
    }
  }
  if (current !== '') found.push(current.toLowerCase());
  return found;
}

/** Layer 1. */
export function guardReadOnlySql(sql: string): GuardResult {
  if (typeof sql !== 'string' || sql.trim() === '') return { ok: false, reason: 'The query is empty.' };
  if (sql.length > MAX_SQL_LENGTH) return { ok: false, reason: 'The query is too long.' };

  const quoted: string[] = [];
  const code = stripSql(sql, quoted);
  if (code === null) return { ok: false, reason: 'The query has an unterminated quote or comment.' };
  for (const name of quoted) {
    if (BANNED_FUNCTIONS.has(name.toLowerCase())) {
      return { ok: false, reason: `"${name}" is not allowed in a read-only query.` };
    }
  }

  // One statement: a single trailing semicolon is the only one allowed.
  const body = code.trimEnd();
  const semicolon = body.indexOf(';');
  if (semicolon !== -1 && semicolon !== body.length - 1) {
    return { ok: false, reason: 'Only one statement is allowed.' };
  }

  const list = words(code);
  if (list[0] !== 'select' && list[0] !== 'with') {
    return { ok: false, reason: 'Only SELECT (or WITH ... SELECT) queries are allowed.' };
  }

  for (let k = 0; k < list.length; k++) {
    const word = list[k]!;
    if (WRITE_WORDS.has(word)) {
      return { ok: false, reason: `"${word.toUpperCase()}" is not allowed: this query must only read.` };
    }
    // FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE lock rows.
    if (word === 'for') {
      const following = list.slice(k + 1, k + 3);
      if (following[0] === 'update' || following[0] === 'share' || following[0] === 'no' ||
          (following[0] === 'key' && following[1] === 'share')) {
        return { ok: false, reason: 'Row locks (FOR UPDATE / FOR SHARE) are not allowed.' };
      }
    }
    if (BANNED_FUNCTIONS.has(word)) {
      return { ok: false, reason: `"${word}" is not allowed in a read-only query.` };
    }
  }
  return { ok: true };
}

/**
 * Layer 2: the query as a subquery, row-capped. A line break separates the
 * query from the closing parenthesis, so a trailing -- comment cannot swallow it.
 */
export function wrapForReadOnly(sql: string): string {
  let body = sql.trimEnd();
  const code = stripSql(body);
  if (code !== null && code.trimEnd().endsWith(';')) {
    body = body.slice(0, body.lastIndexOf(';'));
  }
  return 'SELECT * FROM (' + LF + body + LF + ') AS vigyl_q LIMIT ' + MAX_ROWS;
}
