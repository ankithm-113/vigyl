/**
 * A small YAML reader for OpenAPI files (`vigyl mcp generate`, Month 16).
 *
 * Vigyl adds no dependency for this, so it reads the subset typical OpenAPI 3
 * files use and refuses the rest by name, asking for JSON instead:
 *
 *   read:    block mappings and sequences (including "- key: value" items),
 *            plain, 'single' and "double" quoted scalars, | and > block
 *            scalars (with - and + chomping and an explicit indent digit),
 *            one-line flow collections ([a, b], {a: 1}), comments, a leading ---
 *   refused: anchors (&), aliases (*), tags (!), complex keys (?), directives
 *            (%), several documents, tabs in indentation, plain or quoted
 *            scalars that span lines, flow collections that span lines,
 *            duplicate keys
 *
 * Scalars: null, ~, true, false, integers and decimals become JSON values;
 * everything else is a string. Mapping keys are always strings ("200": ...).
 */

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const BACKSLASH = String.fromCharCode(92);
const HASH = '#';

export class YamlError extends Error {
  constructor(line: number, message: string) {
    super('YAML line ' + line + ': ' + message + ' Convert the file to JSON and try again.');
    this.name = 'YamlError';
  }
}

interface Line {
  /** 1-based, for messages. */
  no: number;
  indent: number;
  /** Without indentation, comment and trailing space. */
  text: string;
  /** The line as written, for block scalars. */
  raw: string;
  /** Its index in the raw lines. */
  rawIndex: number;
}

function isSpace(char: string | undefined): boolean {
  return char === ' ' || char === TAB;
}

/** Cut a comment: # at the start or after a space, outside quotes. */
function stripComment(text: string): string {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quote !== '') {
      if (quote === '"' && char === BACKSLASH) i += 1;
      else if (char === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = '';
      }
      continue;
    }
    if (char === '"' || char === "'") {
      // A quote opens a quoted scalar only at the start of a value.
      const before = i === 0 ? ' ' : text[i - 1]!;
      if (isSpace(before) || before === ':' || before === '-' || before === '[' || before === '{' || before === ',') quote = char;
      continue;
    }
    if (char === HASH && (i === 0 || isSpace(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

function trimEnd(text: string): string {
  let end = text.length;
  while (end > 0 && isSpace(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9';
}

function isInteger(text: string): boolean {
  const body = text.startsWith('-') || text.startsWith('+') ? text.slice(1) : text;
  return body.length > 0 && [...body].every(isDigit);
}

function isDecimal(text: string): boolean {
  let body = text.startsWith('-') || text.startsWith('+') ? text.slice(1) : text;
  const e = body.search(/[eE]/);
  if (e >= 0) {
    const exponent = body.slice(e + 1);
    if (!isInteger(exponent)) return false;
    body = body.slice(0, e);
  }
  const parts = body.split('.');
  if (parts.length > 2) return false;
  if (parts.length === 1) return e >= 0 && isInteger(parts[0]!);
  const [whole, fraction] = parts as [string, string];
  if (whole === '' && fraction === '') return false;
  return (whole === '' || [...whole].every(isDigit)) && (fraction === '' || [...fraction].every(isDigit));
}

/** A plain (unquoted) scalar. */
export function plainScalar(text: string): unknown {
  switch (text) {
    case '':
    case '~':
    case 'null':
    case 'Null':
    case 'NULL':
      return null;
    case 'true':
    case 'True':
    case 'TRUE':
      return true;
    case 'false':
    case 'False':
    case 'FALSE':
      return false;
  }
  if (isInteger(text)) {
    const value = Number(text);
    return Number.isSafeInteger(value) ? value : text;
  }
  if (isDecimal(text)) return Number(text);
  return text;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '0': String.fromCharCode(0),
  a: String.fromCharCode(7),
  b: String.fromCharCode(8),
  t: TAB,
  n: NL,
  v: String.fromCharCode(11),
  f: String.fromCharCode(12),
  r: CR,
  e: String.fromCharCode(27),
  ' ': ' ',
  '"': '"',
  '/': '/',
  [BACKSLASH]: BACKSLASH,
};

function hexValue(text: string, line: number): number {
  for (const char of text) {
    const ok = isDigit(char) || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F');
    if (!ok) throw new YamlError(line, 'a bad escape in a double-quoted string.');
  }
  return parseInt(text, 16);
}

/** Read a quoted scalar starting at text[start]; returns the value and the index after the closing quote. */
function quoted(text: string, start: number, line: number): { value: string; end: number } {
  const quote = text[start]!;
  let out = '';
  for (let i = start + 1; i < text.length; i += 1) {
    const char = text[i]!;
    if (quote === "'") {
      if (char === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += char;
      continue;
    }
    if (char === '"') return { value: out, end: i + 1 };
    if (char === BACKSLASH) {
      const next = text[i + 1];
      if (next === undefined) break;
      const simple = SIMPLE_ESCAPES[next];
      if (simple !== undefined) {
        out += simple;
        i += 1;
        continue;
      }
      const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
      if (width === 0) throw new YamlError(line, 'an unsupported escape in a double-quoted string.');
      const code = hexValue(text.slice(i + 2, i + 2 + width), line);
      if (text.slice(i + 2, i + 2 + width).length !== width) throw new YamlError(line, 'a bad escape in a double-quoted string.');
      out += String.fromCodePoint(code);
      i += 1 + width;
      continue;
    }
    out += char;
  }
  throw new YamlError(line, 'a quoted string that does not end on its line (multi-line strings are not supported).');
}

function refuseIndicators(text: string, line: number): void {
  const first = text[0];
  if (first === '&') throw new YamlError(line, 'anchors (&) are not supported.');
  if (first === '*') throw new YamlError(line, 'aliases (*) are not supported.');
  if (first === '!') throw new YamlError(line, 'tags (!) are not supported.');
  if (first === '%') throw new YamlError(line, 'directives (%) are not supported.');
  if (first === '@' || first === '`') throw new YamlError(line, 'a value cannot start with ' + first + '.');
}

/** A one-line flow collection or scalar, parsed from text[pos]. */
class FlowReader {
  pos = 0;
  constructor(
    private readonly text: string,
    private readonly line: number,
  ) {}

  private skip(): void {
    while (isSpace(this.text[this.pos])) this.pos += 1;
  }

  value(inFlow: boolean): unknown {
    this.skip();
    const char = this.text[this.pos];
    if (char === '[') return this.sequence();
    if (char === '{') return this.mapping();
    if (char === '"' || char === "'") {
      const { value, end } = quoted(this.text, this.pos, this.line);
      this.pos = end;
      return value;
    }
    const start = this.pos;
    while (this.pos < this.text.length) {
      const c = this.text[this.pos]!;
      if (inFlow && (c === ',' || c === ']' || c === '}')) break;
      if (inFlow && c === ':' && (isSpace(this.text[this.pos + 1]) || this.text[this.pos + 1] === undefined)) break;
      this.pos += 1;
    }
    const plain = trimEnd(this.text.slice(start, this.pos));
    refuseIndicators(plain, this.line);
    return plainScalar(plain);
  }

  private sequence(): unknown[] {
    this.pos += 1;
    const out: unknown[] = [];
    this.skip();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      return out;
    }
    for (;;) {
      out.push(this.value(true));
      this.skip();
      const c = this.text[this.pos];
      if (c === ',') {
        this.pos += 1;
        this.skip();
        if (this.text[this.pos] === ']') {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (c === ']') {
        this.pos += 1;
        return out;
      }
      throw new YamlError(this.line, 'a flow sequence [...] that does not close on its line.');
    }
  }

  private mapping(): Record<string, unknown> {
    this.pos += 1;
    const out: Record<string, unknown> = {};
    this.skip();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      return out;
    }
    for (;;) {
      const key = this.value(true);
      this.skip();
      if (this.text[this.pos] !== ':') throw new YamlError(this.line, 'a flow mapping {...} entry without a colon.');
      this.pos += 1;
      const name = key === null ? '' : String(key);
      if (Object.prototype.hasOwnProperty.call(out, name)) throw new YamlError(this.line, 'the key "' + name + '" appears twice.');
      setKey(out, name, this.value(true));
      this.skip();
      const c = this.text[this.pos];
      if (c === ',') {
        this.pos += 1;
        this.skip();
        if (this.text[this.pos] === '}') {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (c === '}') {
        this.pos += 1;
        return out;
      }
      throw new YamlError(this.line, 'a flow mapping {...} that does not close on its line.');
    }
  }

  end(): void {
    this.skip();
    if (this.pos < this.text.length) throw new YamlError(this.line, 'unexpected text after a value.');
  }
}

/** Own properties only, so a key named __proto__ is data, not a prototype. */
function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Where a block mapping key ends: the index of its ':' (outside quotes), or -1. */
function mappingColon(text: string, line: number): number {
  if (text.startsWith('? ') || text === '?') throw new YamlError(line, 'complex keys (?) are not supported.');
  if (text[0] === '"' || text[0] === "'") {
    const { end } = quoted(text, 0, line);
    let i = end;
    while (isSpace(text[i])) i += 1;
    return text[i] === ':' && (text[i + 1] === undefined || isSpace(text[i + 1])) ? i : -1;
  }
  if (text[0] === '[' || text[0] === '{') return -1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ':' && (text[i + 1] === undefined || isSpace(text[i + 1]))) return i;
  }
  return -1;
}

function isSequenceItem(text: string): boolean {
  return text === '-' || (text.startsWith('-') && isSpace(text[1]));
}

class BlockReader {
  private index = 0;

  constructor(private readonly lines: Line[]) {}

  /** The next line with content, or undefined. */
  private peek(): Line | undefined {
    return this.lines[this.index];
  }

  document(): unknown {
    const first = this.peek();
    if (first === undefined) return null;
    const value = this.node(first.indent);
    const rest = this.peek();
    if (rest !== undefined) throw new YamlError(rest.no, 'unexpected indentation or text.');
    return value;
  }

  private node(indent: number): unknown {
    const line = this.peek()!;
    if (isSequenceItem(line.text)) return this.sequence(line.indent);
    if (mappingColon(line.text, line.no) >= 0) return this.mapping(line.indent);
    this.index += 1;
    const next = this.peek();
    if (next !== undefined && next.indent > indent && !isSequenceItem(next.text) && mappingColon(next.text, next.no) < 0) {
      throw new YamlError(next.no, 'a plain scalar that spans lines is not supported.');
    }
    return this.inline(line.text, line.no);
  }

  private inline(text: string, no: number): unknown {
    refuseIndicators(text, no);
    const reader = new FlowReader(text, no);
    const value = reader.value(false);
    reader.end();
    return value;
  }

  private mapping(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (;;) {
      const line = this.peek();
      if (line === undefined || line.indent < indent) return out;
      if (line.indent > indent) throw new YamlError(line.no, 'unexpected indentation.');
      if (isSequenceItem(line.text)) throw new YamlError(line.no, 'a list item where a key was expected.');
      const colon = mappingColon(line.text, line.no);
      if (colon < 0) throw new YamlError(line.no, 'expected "key: value".');
      const rawKey = trimEnd(line.text.slice(0, colon));
      let key: string;
      if (rawKey[0] === '"' || rawKey[0] === "'") key = quoted(rawKey, 0, line.no).value;
      else {
        refuseIndicators(rawKey, line.no);
        key = rawKey;
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(line.no, 'the key "' + key + '" appears twice.');
      const rest = line.text.slice(colon + 1).trim();
      this.index += 1;
      setKey(out, key, this.valueAfter(rest, indent, line, true));
    }
  }

  /** What follows "key:" or "- ": inline, a block scalar, or a nested block. */
  private valueAfter(rest: string, indent: number, line: Line, inMapping: boolean): unknown {
    if (rest.startsWith('|') || rest.startsWith('>')) return this.blockScalar(rest, indent, line);
    if (rest !== '') return this.inline(rest, line.no);
    const next = this.peek();
    if (next === undefined) return null;
    if (next.indent > indent) return this.node(next.indent);
    // YAML lets a mapping's list sit at the key's own indentation.
    if (inMapping && next.indent === indent && isSequenceItem(next.text)) return this.sequence(indent);
    return null;
  }

  private sequence(indent: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (line === undefined || line.indent < indent) return out;
      if (line.indent > indent) throw new YamlError(line.no, 'unexpected indentation.');
      if (!isSequenceItem(line.text)) return out;
      let offset = 1;
      while (isSpace(line.text[offset])) offset += 1;
      const rest = line.text.slice(offset);
      if (rest !== '' && (isSequenceItem(rest) || mappingColon(rest, line.no) >= 0)) {
        // "- key: value" opens a mapping (or "- - x" a list) at the item's column:
        // rewrite the line as if it started there and read it again.
        this.lines[this.index] = { ...line, indent: indent + offset, text: rest };
        out.push(this.node(indent + offset));
        continue;
      }
      this.index += 1;
      out.push(this.valueAfter(rest, indent, line, false));
    }
  }

  private blockScalar(header: string, indent: number, line: Line): string {
    const style = header[0]!;
    let chomp = 'clip';
    let explicit = 0;
    for (const char of header.slice(1)) {
      if (char === '-') chomp = 'strip';
      else if (char === '+') chomp = 'keep';
      else if (isDigit(char) && char !== '0') explicit = Number(char);
      else throw new YamlError(line.no, 'a block scalar header "' + header + '" this reader does not know.');
    }
    // Block content is read from the raw text, blank lines included.
    const all = this.allLines;
    let rawIndex = line.rawIndex + 1;
    const body: string[] = [];
    let blockIndent = explicit > 0 ? indent + explicit : 0;
    for (; rawIndex < all.length; rawIndex += 1) {
      const raw = all[rawIndex]!;
      if (raw.trim() === '') {
        body.push('');
        continue;
      }
      let width = 0;
      while (raw[width] === ' ') width += 1;
      if (blockIndent === 0) {
        if (width <= indent) break;
        blockIndent = width;
      }
      if (width < blockIndent) break;
      body.push(raw.slice(blockIndent));
    }
    // Skip the significant lines the block consumed.
    while (this.index < this.lines.length && this.lines[this.index]!.rawIndex < rawIndex) this.index += 1;

    let trailing = 0;
    while (body.length > 0 && body[body.length - 1] === '') {
      body.pop();
      trailing += 1;
    }
    let text: string;
    if (style === '|') text = body.join(NL);
    else {
      text = '';
      for (let i = 0; i < body.length; i += 1) {
        const current = body[i]!;
        if (i === 0) text = current;
        else if (current === '') text += NL;
        else if (body[i - 1] === '' || current.startsWith(' ') || body[i - 1]!.startsWith(' ')) text += (text.endsWith(NL) ? '' : NL) + current;
        else text += ' ' + current;
      }
    }
    if (body.length === 0) return chomp === 'keep' ? NL.repeat(trailing) : '';
    if (chomp === 'strip') return text;
    if (chomp === 'keep') return text + NL.repeat(trailing + 1);
    return text + NL;
  }

  allLines: string[] = [];
}

/** Parse the YAML subset described at the top of this file. Throws YamlError. */
export function parseYaml(source: string): unknown {
  const rawLines = source.split(NL).map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line));
  const lines: Line[] = [];
  let sawContent = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const no = i + 1;
    let indent = 0;
    while (raw[indent] === ' ') indent += 1;
    if (raw[indent] === TAB) throw new YamlError(no, 'tabs in indentation are not allowed in YAML.');
    const text = trimEnd(stripComment(raw.slice(indent)));
    if (text === '') continue;
    if (indent === 0 && (text === '---' || text.startsWith('--- '))) {
      if (sawContent) throw new YamlError(no, 'several documents in one file are not supported.');
      if (text !== '---') throw new YamlError(no, 'content on the --- line is not supported.');
      continue;
    }
    if (indent === 0 && text === '...') throw new YamlError(no, 'document end markers (...) are not supported.');
    if (indent === 0 && text.startsWith('%')) throw new YamlError(no, 'directives (%) are not supported.');
    sawContent = true;
    lines.push({ no, indent, text, raw, rawIndex: i });
  }
  const reader = new BlockReader(lines);
  reader.allLines = rawLines;
  return reader.document();
}
