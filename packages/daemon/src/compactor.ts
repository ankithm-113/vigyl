/**
 * Smart context compaction (part 3, feature 150).
 *
 * One compactor for long command output, long logs and long evidence, run
 * before the text reaches a model. It replaces "keep the last N lines" at the
 * existing truncation points (self-heal's context lines, the log analyzer's
 * prompt, investigate's check output and log evidence), behind
 * context.compaction (default on).
 *
 * WHAT IT KEEPS, exactly as printed:
 *   - every line a monitor.ts classification rule matches (the error lines);
 *   - stack frames and file:line references inside the workspace;
 *   - lines that share a word with the request, when one is given;
 *   - the first and last N lines.
 * WHAT IT DROPS: blank lines, progress bars and spinners, and repeats. A
 * repeated line is kept once with a note of how many more times it came
 * (lines that differ only in digits, like timestamps, count as repeats; an
 * error line is only folded into an exact copy of itself). Whatever else does
 * not fit the budget is dropped too, and every gap is marked in place.
 * The last line says what was dropped and why, so the model (and a person
 * reading the prompt) knows the text is not the whole output.
 *
 * Text that already fits the budget is returned unchanged: compaction only
 * ever acts where the old code would have cut, so short outputs reach the
 * model exactly as before.
 */
import * as path from 'node:path';
import { extractLocation, isLikelyUserFile, matchesFailureRule } from './monitor';
import { relevantWords } from './server-memory';

const NL = String.fromCharCode(10);

export const DEFAULT_HEAD_LINES = 10;
export const DEFAULT_TAIL_LINES = 30;

export interface CompactOptions {
  /** At most this many lines out (markers included). */
  maxLines: number;
  /** And at most this many characters, when given. */
  maxChars?: number;
  headLines?: number;
  tailLines?: number;
  /** The request or incident text: lines sharing a word with it are kept. */
  terms?: string;
  /** Stack frames under this root are kept. Without it, any frame outside node_modules and node internals. */
  workspaceRoot?: string;
}

export interface CompactStats {
  totalLines: number;
  keptLines: number;
  duplicates: number;
  noise: number;
  /** Dropped only for space. */
  other: number;
}

export interface CompactResult {
  lines: string[];
  text: string;
  compacted: boolean;
  stats: CompactStats;
}

const PROGRESS_BAR = new RegExp('(?:[=#>]{6,}|[' + String.fromCharCode(0x2588, 0x2593, 0x2592, 0x2591, 0x25a0, 0x25a1) + ']{3,})');
const PERCENT = new RegExp('(?:^|[^0-9])[0-9]{1,3}(?:[.][0-9]+)?[ ]?%');
const PROGRESS_WORDS = new RegExp('(?:eta|downloading|progress|fetching|extracting|[0-9]+/[0-9]+)', 'i');
const SPINNER_ONLY = new RegExp('^[ |/-]*$');
const DIGITS = new RegExp('[0-9]+', 'g');

/** A progress bar, a spinner frame or a blank line: never worth a model's attention. */
export function isNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '') return true;
  if (SPINNER_ONLY.test(trimmed)) return true;
  if (matchesFailureRule(line)) return false;
  if (PROGRESS_BAR.test(trimmed)) return true;
  return PERCENT.test(trimmed) && PROGRESS_WORDS.test(trimmed);
}

/** A stack frame or file:line reference to code the developer could edit. */
export function isWorkspaceFrame(line: string, workspaceRoot?: string): boolean {
  const location = extractLocation(line);
  if (location === undefined) return false;
  const file = location.file.startsWith('file://') ? location.file.slice('file://'.length) : location.file;
  if (!isLikelyUserFile(file)) return false;
  if (workspaceRoot === undefined || !path.isAbsolute(file)) return true;
  const relative = path.relative(path.resolve(workspaceRoot), path.resolve(file));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

interface Entry {
  index: number;
  line: string;
  repeats: number;
  priority: number;
}

// Lower is kept first when the budget is short.
const P_TAIL = 0;
const P_ERROR = 1;
const P_FRAME = 2;
const P_HEAD = 3;
const P_TERM = 4;
const P_REST = 9;

function marker(text: string): string {
  return '[vigyl: ' + text + ']';
}

/** Compact lines to the budget. Pure. */
export function compactLines(input: readonly string[], options: CompactOptions): CompactResult {
  const lines = [...input];
  const maxLines = Math.max(4, Math.floor(options.maxLines));
  const maxChars = options.maxChars === undefined ? Number.POSITIVE_INFINITY : Math.max(200, options.maxChars);
  const totalChars = lines.reduce((sum, line) => sum + line.length + 1, 0);
  const unchanged = (): CompactResult => ({
    lines,
    text: lines.join(NL),
    compacted: false,
    stats: { totalLines: lines.length, keptLines: lines.length, duplicates: 0, noise: 0, other: 0 },
  });
  if (lines.length <= maxLines && totalChars <= maxChars) return unchanged();

  const headLines = Math.max(0, options.headLines ?? DEFAULT_HEAD_LINES);
  const tailLines = Math.max(1, options.tailLines ?? DEFAULT_TAIL_LINES);
  const wanted = options.terms === undefined ? new Set<string>() : relevantWords(options.terms);

  // 1. Drop noise; fold repeats into their first copy.
  let noise = 0;
  const entries: Entry[] = [];
  const seen = new Map<string, Entry>();
  lines.forEach((line, index) => {
    if (isNoiseLine(line)) {
      noise += 1;
      return;
    }
    const error = matchesFailureRule(line);
    const key = (error ? 'e:' + line : 'n:' + line.replace(DIGITS, '#')).trim();
    const first = seen.get(key);
    if (first !== undefined) {
      first.repeats += 1;
      return;
    }
    const entry: Entry = { index, line, repeats: 0, priority: P_REST };
    seen.set(key, entry);
    entries.push(entry);
  });

  // 2. What each surviving line is worth.
  const lastIndex = lines.length - 1;
  for (const entry of entries) {
    let priority = P_REST;
    if (entry.index < headLines) priority = Math.min(priority, P_HEAD);
    if (entry.index > lastIndex - tailLines) priority = Math.min(priority, P_TAIL);
    if (matchesFailureRule(entry.line)) priority = Math.min(priority, P_ERROR);
    else if (isWorkspaceFrame(entry.line, options.workspaceRoot)) priority = Math.min(priority, P_FRAME);
    if (priority === P_REST && wanted.size > 0) {
      for (const word of relevantWords(entry.line)) {
        if (wanted.has(word)) {
          priority = P_TERM;
          break;
        }
      }
    }
    entry.priority = priority;
  }

  // 3. Fill the budget, best first; newest first within a priority. Counted
  // exactly: a kept line inside a dropped run splits it into two gap markers.
  const order = [...entries].sort((a, b) => a.priority - b.priority || b.index - a.index);
  const position = new Map<Entry, number>(entries.map((entry, at) => [entry, at]));
  const isKept: boolean[] = entries.map(() => false);
  const kept = new Set<Entry>();
  const GAP_CHARS = 32;
  let gaps = entries.length > 0 ? 1 : 0;
  let lineCount = 1 + gaps; // the summary line, and the one gap that is everything
  let charCount = 260 + gaps * GAP_CHARS;
  for (const entry of order) {
    const at = position.get(entry) ?? 0;
    const left = at > 0 && !isKept[at - 1];
    const right = at < entries.length - 1 && !isKept[at + 1];
    const gapChange = left && right ? 1 : !left && !right ? -1 : 0;
    const lines = 1 + (entry.repeats > 0 ? 1 : 0) + gapChange;
    const chars = entry.line.length + 1 + (entry.repeats > 0 ? 48 : 0) + gapChange * GAP_CHARS;
    if (lineCount + lines > maxLines || charCount + chars > maxChars) continue;
    isKept[at] = true;
    kept.add(entry);
    gaps += gapChange;
    lineCount += lines;
    charCount += chars;
  }

  // 4. Write out in the original order, marking every gap.
  const out: string[] = [];
  let cursor = 0;
  let other = 0;
  const byIndex = [...kept].sort((a, b) => a.index - b.index);
  const droppedBetween = (from: number, to: number): number => {
    let count = 0;
    for (const entry of entries) if (entry.index >= from && entry.index < to && !kept.has(entry)) count += 1 + entry.repeats;
    return count;
  };
  for (const entry of byIndex) {
    const gap = droppedBetween(cursor, entry.index);
    if (gap > 0) {
      out.push(marker(gap + ' line' + (gap === 1 ? '' : 's') + ' dropped'));
      other += gap;
    }
    out.push(entry.line);
    if (entry.repeats > 0) out.push(marker('the line above came ' + entry.repeats + ' more time' + (entry.repeats === 1 ? '' : 's')));
    cursor = entry.index + 1;
  }
  const trailing = droppedBetween(cursor, lines.length);
  if (trailing > 0) {
    out.push(marker(trailing + ' line' + (trailing === 1 ? '' : 's') + ' dropped'));
    other += trailing;
  }
  // Repeats of a dropped line are counted in "other" above, with it.
  const folded = byIndex.reduce((sum, entry) => sum + entry.repeats, 0);
  const stats: CompactStats = {
    totalLines: lines.length,
    keptLines: byIndex.length,
    duplicates: folded,
    noise,
    other,
  };
  out.push(marker(summary(stats)));
  return { lines: out, text: out.join(NL), compacted: true, stats };
}

/** "compacted: kept 40 of 900 lines; dropped 300 repeated, 500 progress or blank, 60 other lines". */
export function summary(stats: CompactStats): string {
  const parts: string[] = [];
  if (stats.duplicates > 0) parts.push(stats.duplicates + ' repeated (folded into the line they repeat)');
  if (stats.noise > 0) parts.push(stats.noise + ' progress, spinner or blank');
  if (stats.other > 0) parts.push(stats.other + ' other (no error, frame or match, and over the budget)');
  return 'compacted: kept ' + stats.keptLines + ' of ' + stats.totalLines + ' lines exactly as printed' +
    (parts.length === 0 ? '' : '; dropped ' + parts.join(', ') + ' lines') +
    '. Error lines, workspace stack frames and the first and last lines are kept first.';
}

/** compactLines over text split on line breaks. */
export function compactText(text: string, options: CompactOptions): CompactResult {
  return compactLines(text.split(NL), options);
}

let enabled = true;

/** Set once by the daemon from context.compaction (default on). */
export function configureCompaction(on: boolean): void {
  enabled = on;
}

export function compactionEnabled(): boolean {
  return enabled;
}
