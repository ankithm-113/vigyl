/**
 * Migration guard (feature 81): before a migration runs, say which statements
 * lock which tables, how hard, and whether that would block a big table.
 *
 * Statements are split with the dollar-quote-aware splitter (split.ts) and
 * each is classified from its bare text (comments and string contents gone),
 * so a word inside a function body or a comment never raises a warning.
 * Table sizes come from pg_class.reltuples when a database is configured: an
 * estimate the planner keeps, never a count(*) that would itself scan.
 *
 * The rules are the well-known Postgres lock traps: an index built without
 * CONCURRENTLY blocks writes for the whole build; SET NOT NULL, a CHECK or
 * FOREIGN KEY added without NOT VALID, a type change and a volatile default
 * all scan or rewrite the table under ACCESS EXCLUSIVE, which blocks reads
 * too. Nothing here runs the migration.
 */
import { normalized, splitSql, type SqlStatement } from './split';

const NL = String.fromCharCode(10);
const WS = new RegExp('[ ' + String.fromCharCode(9, 10, 13) + ']+', 'g');

export type LockLevel =
  | 'ACCESS EXCLUSIVE'
  | 'EXCLUSIVE'
  | 'SHARE ROW EXCLUSIVE'
  | 'SHARE'
  | 'SHARE UPDATE EXCLUSIVE'
  | 'ROW EXCLUSIVE'
  | 'NONE';

export type MigrationRisk = 'high' | 'medium' | 'low';

export interface StatementFinding {
  index: number;
  line: number;
  /** First words, for the report: "ALTER TABLE", "CREATE INDEX". */
  kind: string;
  /** schema.table, lower case unless quoted; undefined when no table is named. */
  table?: string;
  lock: LockLevel;
  risk: MigrationRisk;
  /** Why, in a sentence each. */
  reasons: string[];
  /** A safer way, when one is known. */
  advice: string[];
  /** Rewrites or scans the whole table. */
  scans: boolean;
  /** Cannot run inside a transaction block (CONCURRENTLY, VACUUM). */
  noTransaction: boolean;
  /** Filled by withSizes. */
  estimatedRows?: number;
  estimatedBytes?: number;
  /** Rough seconds for a scan or rewrite; only when a size is known. */
  estimatedSeconds?: number;
  /** ACCESS EXCLUSIVE (or SHARE for an index build) on a table over the big-table threshold. */
  blocksBigTable?: boolean;
  /** Short preview of the statement. */
  preview: string;
}

export interface MigrationReport {
  statements: number;
  findings: StatementFinding[];
  high: number;
  medium: number;
  /** Statements that would block a big table. */
  blocking: number;
  /** Tables named, schema.table. */
  tables: string[];
  sizesKnown: boolean;
  bigTableRows: number;
  problems: string[];
}

/** Rows above which an ACCESS EXCLUSIVE lock is called out as blocking production. */
export const DEFAULT_BIG_TABLE_ROWS = 100_000;
/** Rows a rewrite or scan gets through per second, for a deliberately rough estimate. */
export const ROWS_PER_SECOND = 500_000;

const IDENT = '(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const QUALIFIED = IDENT + '(?:[.]' + IDENT + ')?';

/** Functions whose default forces a rewrite of every existing row. */
const VOLATILE = ['random(', 'gen_random_uuid(', 'uuid_generate_v1(', 'uuid_generate_v4(', 'clock_timestamp(', 'timeofday(', 'nextval(', 'txid_current('];

function re(source: string): RegExp {
  return new RegExp(source, 'i');
}

/** schema.table, with unquoted parts lower-cased and a missing schema read as public. */
export function canonicalTable(name: string): string {
  const parts: string[] = [];
  const pattern = new RegExp(IDENT, 'g');
  for (const match of name.matchAll(pattern)) {
    const part = match[0];
    parts.push(part.startsWith('"') ? part.slice(1, -1).split('""').join('"') : part.toLowerCase());
  }
  if (parts.length === 1) return 'public.' + parts[0];
  return parts.slice(0, 2).join('.');
}

function tableAfter(text: string, prefix: string): string | undefined {
  const match = re(prefix + '(' + QUALIFIED + ')').exec(text);
  return match?.[1] === undefined ? undefined : canonicalTable(match[1]);
}

function preview(statement: SqlStatement): string {
  const flat = statement.text.replace(WS, ' ');
  return flat.length > 120 ? flat.slice(0, 117) + '...' : flat;
}

function finding(statement: SqlStatement, index: number, kind: string): StatementFinding {
  return {
    index,
    line: statement.line,
    kind,
    lock: 'NONE',
    risk: 'low',
    reasons: [],
    advice: [],
    scans: false,
    noTransaction: false,
    preview: preview(statement),
  };
}

const ORDER: Record<MigrationRisk, number> = { low: 0, medium: 1, high: 2 };
const LOCK_ORDER: LockLevel[] = ['NONE', 'ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'];

function raise(f: StatementFinding, risk: MigrationRisk, lock: LockLevel, reason: string, advice?: string): void {
  if (ORDER[risk] > ORDER[f.risk]) f.risk = risk;
  if (LOCK_ORDER.indexOf(lock) > LOCK_ORDER.indexOf(f.lock)) f.lock = lock;
  f.reasons.push(reason);
  if (advice !== undefined && !f.advice.includes(advice)) f.advice.push(advice);
}

/** Split an ALTER TABLE's action list on top-level commas. */
function alterActions(rest: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of rest) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') out.push(current.trim());
  return out;
}

function classifyAlterTable(text: string, lower: string, f: StatementFinding): void {
  const head = re('^alter table (?:if exists )?(?:only )?(' + QUALIFIED + ') ?(.*)$').exec(text);
  if (!head) {
    raise(f, 'medium', 'ACCESS EXCLUSIVE', 'An ALTER TABLE this guard could not read; most forms take ACCESS EXCLUSIVE.');
    return;
  }
  f.table = canonicalTable(head[1]!);
  const actions = alterActions(head[2] ?? '');
  if (lower.includes(' rename ')) {
    raise(f, 'medium', 'ACCESS EXCLUSIVE', 'A rename is quick but breaks every running query and deploy that uses the old name.',
      'Ship code that reads both names first, or add the new name as a view.');
  }
  for (const actionRaw of actions) {
    const action = actionRaw.toLowerCase();
    if (action.startsWith('rename')) continue;
    if (action.startsWith('add column') || (action.startsWith('add ') && !action.startsWith('add constraint') &&
        !action.startsWith('add primary') && !action.startsWith('add unique') && !action.startsWith('add foreign') &&
        !action.startsWith('add check') && !action.startsWith('add exclude'))) {
      const defaultAt = action.indexOf(' default ');
      if (defaultAt !== -1) {
        const expr = action.slice(defaultAt + 9);
        if (VOLATILE.some((fn) => expr.includes(fn))) {
          f.scans = true;
          raise(f, 'high', 'ACCESS EXCLUSIVE', 'ADD COLUMN with a volatile default (' + expr.split(' ')[0] + ') rewrites every row under ACCESS EXCLUSIVE.',
            'Add the column without a default, backfill in batches, then set the default.');
        } else {
          raise(f, 'low', 'ACCESS EXCLUSIVE', 'ADD COLUMN with a constant default is a catalog change on Postgres 11+ (brief ACCESS EXCLUSIVE).');
        }
      } else {
        raise(f, 'low', 'ACCESS EXCLUSIVE', 'ADD COLUMN without a default is a catalog change (brief ACCESS EXCLUSIVE).');
      }
      if (action.includes(' not null') && defaultAt === -1) {
        raise(f, 'medium', 'ACCESS EXCLUSIVE', 'ADD COLUMN ... NOT NULL without a default fails on a table that has rows.');
      }
      continue;
    }
    if (action.includes(' set not null')) {
      f.scans = true;
      raise(f, 'high', 'ACCESS EXCLUSIVE', 'SET NOT NULL scans the whole table under ACCESS EXCLUSIVE.',
        'Add CHECK (col IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT, then SET NOT NULL (Postgres 12+ skips the scan).');
      continue;
    }
    if (action.includes(' type ') || action.includes(' set data type ')) {
      f.scans = true;
      raise(f, 'high', 'ACCESS EXCLUSIVE', 'Changing a column type usually rewrites the table under ACCESS EXCLUSIVE.',
        'Add a new column, backfill in batches, and switch over.');
      continue;
    }
    if (action.startsWith('drop column') || (action.startsWith('drop ') && !action.startsWith('drop constraint') && !action.startsWith('drop default') && !action.startsWith('drop not null'))) {
      raise(f, 'high', 'ACCESS EXCLUSIVE', 'DROP COLUMN loses that data for good (brief ACCESS EXCLUSIVE).',
        'Stop the code using it first, and take a snapshot (db_snapshot).');
      continue;
    }
    if (action.startsWith('drop constraint')) {
      raise(f, 'low', 'ACCESS EXCLUSIVE', 'DROP CONSTRAINT is quick but takes ACCESS EXCLUSIVE.');
      continue;
    }
    const constraint = action.startsWith('add constraint') || action.startsWith('add primary') || action.startsWith('add unique') ||
      action.startsWith('add foreign') || action.startsWith('add check') || action.startsWith('add exclude');
    if (constraint) {
      const notValid = action.includes(' not valid');
      if (action.includes('foreign key')) {
        if (notValid) raise(f, 'low', 'SHARE ROW EXCLUSIVE', 'FOREIGN KEY ... NOT VALID skips the scan; VALIDATE CONSTRAINT later takes a weaker lock.');
        else {
          f.scans = true;
          raise(f, 'high', 'SHARE ROW EXCLUSIVE', 'ADD FOREIGN KEY without NOT VALID checks every row while blocking writes on both tables.',
            'Add it NOT VALID, then ALTER TABLE ... VALIDATE CONSTRAINT in a separate step.');
        }
      } else if (action.includes('check')) {
        if (notValid) raise(f, 'low', 'ACCESS EXCLUSIVE', 'CHECK ... NOT VALID skips the scan (brief ACCESS EXCLUSIVE).');
        else {
          f.scans = true;
          raise(f, 'high', 'ACCESS EXCLUSIVE', 'ADD CHECK without NOT VALID scans every row under ACCESS EXCLUSIVE.',
            'Add it NOT VALID, then VALIDATE CONSTRAINT in a separate step.');
        }
      } else if (action.includes('primary key') || action.includes('unique') || action.includes('exclude')) {
        if (action.includes(' using index ')) raise(f, 'low', 'ACCESS EXCLUSIVE', 'A constraint USING INDEX reuses an index already built (brief lock).');
        else {
          f.scans = true;
          raise(f, 'high', 'ACCESS EXCLUSIVE', 'ADD PRIMARY KEY / UNIQUE builds an index under ACCESS EXCLUSIVE.',
            'CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT ... USING INDEX.');
        }
      } else {
        raise(f, 'medium', 'ACCESS EXCLUSIVE', 'ADD CONSTRAINT of a kind this guard does not know; assume a scan.');
      }
      continue;
    }
    if (action.startsWith('validate constraint')) {
      raise(f, 'low', 'SHARE UPDATE EXCLUSIVE', 'VALIDATE CONSTRAINT scans but lets reads and writes go on.');
      continue;
    }
    if (action.includes(' set default') || action.includes(' drop default') || action.includes(' drop not null') || action.includes(' set statistics')) {
      raise(f, 'low', 'ACCESS EXCLUSIVE', 'A catalog-only change (brief lock).');
      continue;
    }
    if (action.startsWith('set tablespace') || action.startsWith('set logged') || action.startsWith('set unlogged')) {
      f.scans = true;
      raise(f, 'high', 'ACCESS EXCLUSIVE', 'This rewrites the whole table under ACCESS EXCLUSIVE.');
      continue;
    }
    if (action !== '') raise(f, 'medium', 'ACCESS EXCLUSIVE', 'An ALTER TABLE action this guard does not know (' + action.split(' ').slice(0, 3).join(' ') + '); most take ACCESS EXCLUSIVE.');
  }
  if (f.reasons.length === 0) raise(f, 'medium', 'ACCESS EXCLUSIVE', 'ALTER TABLE takes ACCESS EXCLUSIVE.');
}

/** Classify one statement. */
export function classifyStatement(statement: SqlStatement, index = 0): StatementFinding {
  const text = statement.bare.replace(WS, ' ').trim();
  const lower = normalized(statement.bare);
  const words = lower.split(' ');
  const kind = words.slice(0, words[0] === 'create' || words[0] === 'drop' || words[0] === 'alter' ? (words[1] === 'unique' ? 3 : 2) : 1).join(' ').toUpperCase();
  const f = finding(statement, index, kind);

  if (lower.startsWith('alter table')) {
    classifyAlterTable(text, lower, f);
    return f;
  }

  if (re('^create (?:unique )?index').test(lower)) {
    f.table = tableAfter(text, ' on (?:only )?');
    if (lower.includes(' concurrently')) {
      f.noTransaction = true;
      raise(f, 'low', 'SHARE UPDATE EXCLUSIVE', 'CREATE INDEX CONCURRENTLY lets reads and writes go on (it cannot run inside a transaction block).');
    } else {
      f.scans = true;
      raise(f, 'high', 'SHARE', 'CREATE INDEX without CONCURRENTLY blocks every write to the table for the whole build.',
        'Use CREATE INDEX CONCURRENTLY, outside a transaction.');
    }
    return f;
  }

  if (lower.startsWith('drop index')) {
    if (lower.includes(' concurrently')) {
      f.noTransaction = true;
      raise(f, 'low', 'SHARE UPDATE EXCLUSIVE', 'DROP INDEX CONCURRENTLY does not block the table.');
    } else {
      raise(f, 'medium', 'ACCESS EXCLUSIVE', 'DROP INDEX takes ACCESS EXCLUSIVE on its table (the table is not named here).',
        'Use DROP INDEX CONCURRENTLY.');
    }
    return f;
  }

  if (lower.startsWith('drop table') || lower.startsWith('drop materialized view') || lower.startsWith('drop schema')) {
    f.table = lower.startsWith('drop table') ? tableAfter(text, '^drop table (?:if exists )?') : undefined;
    raise(f, 'high', 'ACCESS EXCLUSIVE', 'DROP deletes the object and its data for good.', 'Take a snapshot first (db_snapshot).');
    return f;
  }

  if (lower.startsWith('truncate')) {
    f.table = tableAfter(text, '^truncate (?:table )?(?:only )?');
    raise(f, 'high', 'ACCESS EXCLUSIVE', 'TRUNCATE deletes every row and takes ACCESS EXCLUSIVE.', 'Take a snapshot first (db_snapshot).');
    return f;
  }

  if (lower.startsWith('alter index') && lower.includes(' rename')) {
    raise(f, 'low', 'SHARE UPDATE EXCLUSIVE', 'Renaming an index is quick.');
    return f;
  }

  if (re('^alter (?:materialized )?view .* rename').test(lower) || lower.startsWith('alter sequence')) {
    raise(f, 'low', 'ACCESS EXCLUSIVE', 'A brief catalog change.');
    return f;
  }

  if (lower.startsWith('vacuum full') || lower.startsWith('cluster')) {
    f.noTransaction = lower.startsWith('vacuum');
    f.scans = true;
    f.table = tableAfter(text, lower.startsWith('cluster') ? '^cluster (?:verbose )?' : '^vacuum full (?:verbose )?(?:analyze )?');
    raise(f, 'high', 'ACCESS EXCLUSIVE', 'This rewrites the whole table under ACCESS EXCLUSIVE.', 'pg_repack does it online.');
    return f;
  }

  if (lower.startsWith('vacuum') || lower.startsWith('analyze')) {
    f.noTransaction = lower.startsWith('vacuum');
    raise(f, 'low', 'SHARE UPDATE EXCLUSIVE', 'Reads and writes go on.');
    return f;
  }

  if (lower.startsWith('lock')) {
    f.table = tableAfter(text, '^lock (?:table )?(?:only )?');
    const mode = /in (.+) mode/.exec(lower)?.[1]?.toUpperCase();
    const level = (LOCK_ORDER as string[]).includes(mode ?? '') ? (mode as LockLevel) : 'ACCESS EXCLUSIVE';
    raise(f, level === 'ACCESS EXCLUSIVE' || level === 'EXCLUSIVE' ? 'high' : 'medium', level, 'An explicit LOCK held until the transaction ends.');
    return f;
  }

  if (lower.startsWith('refresh materialized view')) {
    f.table = tableAfter(text, '^refresh materialized view (?:concurrently )?');
    if (lower.includes(' concurrently')) raise(f, 'low', 'EXCLUSIVE', 'REFRESH ... CONCURRENTLY lets reads go on.');
    else raise(f, 'medium', 'ACCESS EXCLUSIVE', 'REFRESH MATERIALIZED VIEW blocks reads of the view until it finishes.', 'Use REFRESH MATERIALIZED VIEW CONCURRENTLY (needs a unique index).');
    return f;
  }

  if (lower.startsWith('update') || lower.startsWith('delete')) {
    f.table = tableAfter(text, lower.startsWith('update') ? '^update (?:only )?' : '^delete from (?:only )?');
    if (!lower.includes(' where ')) {
      f.scans = true;
      raise(f, 'high', 'ROW EXCLUSIVE', words[0]!.toUpperCase() + ' without WHERE touches every row in one transaction.',
        'Batch it by key range, and take a snapshot first.');
    } else {
      raise(f, 'medium', 'ROW EXCLUSIVE', 'Row locks on every row it touches, held to the end of the migration transaction.',
        'For large backfills, batch outside the migration.');
    }
    return f;
  }

  if (lower.startsWith('insert') || lower.startsWith('copy')) {
    f.table = tableAfter(text, lower.startsWith('insert') ? '^insert into ' : '^copy ');
    raise(f, 'low', 'ROW EXCLUSIVE', 'Writes rows; does not block reads.');
    return f;
  }

  if (lower.startsWith('create table') || lower.startsWith('create sequence') || lower.startsWith('create type') ||
      lower.startsWith('create schema') || lower.startsWith('create extension') || lower.startsWith('create or replace') ||
      lower.startsWith('create function') || lower.startsWith('create procedure') || lower.startsWith('create view') ||
      lower.startsWith('create trigger') || lower.startsWith('comment') || lower.startsWith('grant') || lower.startsWith('revoke') ||
      lower.startsWith('set ') || lower.startsWith('begin') || lower.startsWith('commit') || lower.startsWith('select') ||
      lower.startsWith('with') || lower.startsWith('do')) {
    if (lower.startsWith('create trigger')) {
      f.table = tableAfter(text, ' on ');
      raise(f, 'low', 'SHARE ROW EXCLUSIVE', 'CREATE TRIGGER blocks writes briefly.');
    } else if (lower.startsWith('do') || lower.startsWith('create or replace procedure')) {
      raise(f, 'medium', 'NONE', 'A code block: this guard cannot see what it locks.');
    } else {
      raise(f, 'low', 'NONE', 'Creates a new object or changes no table data.');
    }
    return f;
  }

  raise(f, 'medium', 'NONE', 'A statement this guard does not know; review it by hand.');
  return f;
}

export interface TableSize {
  rows: number;
  bytes?: number;
}

/** Attach sizes and the big-table verdict. Sizes are keyed by schema.table. */
export function withSizes(findings: StatementFinding[], sizes: ReadonlyMap<string, TableSize>, bigTableRows: number): void {
  for (const f of findings) {
    if (f.table === undefined) continue;
    const size = sizes.get(f.table);
    if (size === undefined || size.rows < 0) continue;
    f.estimatedRows = Math.round(size.rows);
    if (size.bytes !== undefined) f.estimatedBytes = size.bytes;
    if (f.scans) f.estimatedSeconds = Math.max(1, Math.round(size.rows / ROWS_PER_SECOND));
    const blocking = f.lock === 'ACCESS EXCLUSIVE' || f.lock === 'SHARE' || f.lock === 'EXCLUSIVE' || f.lock === 'SHARE ROW EXCLUSIVE';
    if (blocking && size.rows >= bigTableRows && (f.scans || f.risk === 'high')) {
      f.blocksBigTable = true;
      if (f.risk !== 'high') f.risk = 'high';
    }
  }
}

/** Classify a migration's text. Sizes are optional; without them nothing is called blocking. */
export function checkMigration(
  sql: string,
  options: { sizes?: ReadonlyMap<string, TableSize>; bigTableRows?: number } = {},
): MigrationReport {
  const split = splitSql(sql);
  const problems: string[] = [];
  if (split.unterminated !== undefined) problems.push('The file ends inside an unterminated ' + split.unterminated + '; the last statement may be cut short.');
  const findings = split.statements.map((statement, index) => classifyStatement(statement, index + 1));
  const bigTableRows = options.bigTableRows ?? DEFAULT_BIG_TABLE_ROWS;
  if (options.sizes) withSizes(findings, options.sizes, bigTableRows);
  const inTransaction = findings.some((f) => f.kind === 'BEGIN');
  if (inTransaction && findings.some((f) => f.noTransaction)) {
    problems.push('The file opens a transaction but has a statement that cannot run inside one (CONCURRENTLY or VACUUM).');
  }
  const tables = [...new Set(findings.map((f) => f.table).filter((t): t is string => t !== undefined))].sort();
  return {
    statements: findings.length,
    findings,
    high: findings.filter((f) => f.risk === 'high').length,
    medium: findings.filter((f) => f.risk === 'medium').length,
    blocking: findings.filter((f) => f.blocksBigTable === true).length,
    tables,
    sizesKnown: options.sizes !== undefined,
    bigTableRows,
    problems,
  };
}

function rows(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M rows';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k rows';
  return n + ' rows';
}

/** The report as text, for `vigyl migration check`. */
export function formatMigrationReport(report: MigrationReport, name = 'migration'): string {
  const out: string[] = [];
  out.push(name + ': ' + report.statements + ' statement' + (report.statements === 1 ? '' : 's') + ', ' +
    report.high + ' high risk, ' + report.medium + ' medium' +
    (report.sizesKnown ? ', ' + report.blocking + ' would block a big table (over ' + rows(report.bigTableRows) + ')' : ' (no database: table sizes unknown)'));
  for (const problem of report.problems) out.push('  ! ' + problem);
  for (const f of report.findings) {
    if (f.risk === 'low' && f.lock === 'NONE') continue;
    const size = f.estimatedRows !== undefined ? ', ~' + rows(f.estimatedRows) + (f.estimatedSeconds !== undefined ? ', ~' + f.estimatedSeconds + ' s' : '') : '';
    out.push((f.blocksBigTable ? 'BLOCKS ' : f.risk.toUpperCase().padEnd(7)) + '#' + f.index + ' line ' + f.line + ' ' + f.kind +
      (f.table !== undefined ? ' ' + f.table : '') + ' [' + f.lock + size + ']');
    out.push('        ' + f.preview);
    for (const reason of f.reasons) out.push('        - ' + reason);
    for (const tip of f.advice) out.push('        safer: ' + tip);
  }
  return out.join(NL);
}
