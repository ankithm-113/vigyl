/**
 * Splitting SQL text into statements (features 79 and 81).
 *
 * A semicolon ends a statement only at the top level: not inside a string
 * ('it''s', E'a;b' with backslash escapes), a quoted identifier ("a;b"), a
 * dollar-quoted body ($$ ... $$ or $fn$ ... $fn$, the usual home of a
 * function body full of semicolons), a line or (nested) block comment, or a
 * SQL-standard BEGIN ATOMIC ... END function body. `$1` is a parameter, not
 * the start of a dollar quote, and `a$b` is an identifier.
 *
 * Each statement comes with a `bare` form: comments become a space, string
 * literals become '' and dollar bodies become $$, while quoted identifiers
 * are kept. Keyword checks run on `bare`, so a word inside a string or a
 * comment can never look like part of the statement.
 */

const NL = 10;
const BACKSLASH = String.fromCharCode(92);

export interface SqlStatement {
  /** The statement as written, trimmed, without its terminating semicolon. */
  text: string;
  /** Comments and literal contents removed (see the file comment). */
  bare: string;
  /** 1-based line of the statement's first character. */
  line: number;
  /** Offset of the statement's first character in the input. */
  offset: number;
}

export interface SplitResult {
  statements: SqlStatement[];
  /** Set when the input ends inside a string, comment or dollar quote. */
  unterminated?: 'string' | 'identifier' | 'comment' | 'dollar' | 'atomic';
}

/** Hard cap: a migration file larger than this is not reviewed statement by statement. */
export const MAX_SQL_BYTES = 2 * 1024 * 1024;
export const MAX_STATEMENTS = 5000;

function isIdentStart(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}

function isIdentChar(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return isIdentStart(char) || (code >= 48 && code <= 57) || char === '$';
}

/** `$tag$` at `index`, or undefined. The tag is empty or an identifier (no digits first, so `$1` is a parameter). */
function dollarTag(sql: string, index: number): string | undefined {
  if (sql[index] !== '$') return undefined;
  // `a$b$` is an identifier containing dollars, not a quote.
  if (index > 0 && isIdentChar(sql[index - 1])) return undefined;
  let end = index + 1;
  if (sql[end] === '$') return '$$';
  if (!isIdentStart(sql[end])) return undefined;
  while (end < sql.length && isIdentChar(sql[end]) && sql[end] !== '$') end += 1;
  if (sql[end] !== '$') return undefined;
  return sql.slice(index, end + 1);
}

/**
 * Split SQL into statements. Never throws; an input that ends inside a string
 * or comment returns what it has with `unterminated` set, and callers treat
 * that as a reason to refuse.
 */
export function splitSql(sql: string): SplitResult {
  const statements: SqlStatement[] = [];
  let unterminated: SplitResult['unterminated'];

  let start = 0;
  let line = 1;
  let startLine = 1;
  let bare = '';
  let index = 0;
  // BEGIN ATOMIC bodies: depth counts BEGIN ATOMIC and CASE against END.
  let atomic = 0;
  let lastWord = '';

  const push = (end: number): void => {
    const raw = sql.slice(start, end);
    const text = raw.trim();
    const bareText = bare.trim();
    if (bareText !== '' && statements.length < MAX_STATEMENTS) {
      const lead = raw.length - raw.trimStart().length;
      let leadLines = 0;
      for (let i = 0; i < lead; i += 1) if (raw.charCodeAt(i) === NL) leadLines += 1;
      statements.push({ text, bare: bareText, line: startLine + leadLines, offset: start + lead });
    }
    bare = '';
  };

  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];

    if (char === String.fromCharCode(NL)) {
      line += 1;
      bare += char;
      index += 1;
      continue;
    }

    // -- line comment
    if (char === '-' && next === '-') {
      while (index < sql.length && sql.charCodeAt(index) !== NL) index += 1;
      bare += ' ';
      continue;
    }

    // /* block comment */, nested as Postgres allows
    if (char === '/' && next === '*') {
      let depth = 1;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          if (sql.charCodeAt(index) === NL) line += 1;
          index += 1;
        }
      }
      if (depth > 0) unterminated = 'comment';
      bare += ' ';
      continue;
    }

    // 'string', and E'string' with backslash escapes
    if (char === "'") {
      const escapes = index > 0 && (sql[index - 1] === 'E' || sql[index - 1] === 'e') && !isIdentChar(sql[index - 2]);
      index += 1;
      let closed = false;
      while (index < sql.length) {
        const c = sql[index]!;
        if (c === String.fromCharCode(NL)) line += 1;
        if (escapes && c === BACKSLASH) {
          index += 2;
          continue;
        }
        if (c === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) unterminated = 'string';
      bare += "''";
      lastWord = '';
      continue;
    }

    // "quoted identifier" (kept in bare: the classifier needs table names)
    if (char === '"') {
      const begin = index;
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        if (sql.charCodeAt(index) === NL) line += 1;
        index += 1;
      }
      if (!closed) unterminated = 'identifier';
      bare += sql.slice(begin, index);
      lastWord = '';
      continue;
    }

    // $tag$ dollar-quoted body $tag$
    if (char === '$') {
      const tag = dollarTag(sql, index);
      if (tag !== undefined) {
        const end = sql.indexOf(tag, index + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        for (let i = index; i < stop; i += 1) if (sql.charCodeAt(i) === NL) line += 1;
        if (end === -1) unterminated = 'dollar';
        index = stop;
        bare += '$$';
        lastWord = '';
        continue;
      }
    }

    if (isIdentStart(char) && !(index > 0 && isIdentChar(sql[index - 1]))) {
      let end = index + 1;
      while (end < sql.length && isIdentChar(sql[end])) end += 1;
      const word = sql.slice(index, end).toLowerCase();
      if (word === 'atomic' && lastWord === 'begin') atomic += 1;
      else if (atomic > 0 && word === 'case') atomic += 1;
      else if (atomic > 0 && word === 'end') atomic -= 1;
      lastWord = word;
      bare += sql.slice(index, end);
      index = end;
      continue;
    }

    if (char === ';' && atomic === 0) {
      push(index);
      index += 1;
      start = index;
      startLine = line;
      lastWord = '';
      continue;
    }

    bare += char;
    if (char !== ' ' && char !== String.fromCharCode(9) && char !== String.fromCharCode(13)) lastWord = '';
    index += 1;
  }
  if (atomic > 0 && unterminated === undefined) unterminated = 'atomic';
  push(sql.length);
  return unterminated === undefined ? { statements } : { statements, unterminated };
}

/** The bare text in lower case with runs of whitespace as one space, for keyword matching. */
export function normalized(bare: string): string {
  return bare.toLowerCase().split(new RegExp('[ ' + String.fromCharCode(9, 10, 13) + ']+')).join(' ').trim();
}

/** The first keyword(s) of a statement, upper case: SELECT, UPDATE, CREATE INDEX ... */
export function leadingKeyword(statement: SqlStatement): string {
  const words = normalized(statement.bare).split(' ');
  return (words[0] ?? '').toUpperCase();
}

/** Parentheses balance in bare text (strings already removed). Negative depth at any point is unbalanced. */
export function parensBalanced(bare: string): boolean {
  let depth = 0;
  for (const char of bare) {
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}
