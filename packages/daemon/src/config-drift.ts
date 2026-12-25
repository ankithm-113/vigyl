/**
 * Config drift (part 2, feature 100): a live config file against the version
 * in git.
 *
 *   vigyl drift add <live path> --repo <git url or local path> --ref <branch> --file <path in repo> [--clone <local clone>]
 *
 * Vigyl never clones or fetches: it reads the expected file from a LOCAL
 * clone the operator points to, with `git -C <clone> cat-file blob
 * <ref>:<file>` (execFile, argument array; cat-file applies no textconv or
 * filters from the repository's config). With a URL as --repo, --clone names
 * the local clone and its remotes must include that URL. Keeping the clone up
 * to date (git fetch) is the operator's.
 *
 * The live file must be inside the workspace or analyze.paths, by its real
 * path (read-only.ts allowedFile), when it is added and again on every check
 * and restore.
 *
 * A check shows a line diff, capped and with secrets redacted (the logger's
 * patterns plus any "password = ..." style value). Restoring writes the git
 * version back ONLY through an approval in the app (destructive), only if the
 * git version is still the one that was shown (its sha-256), and only after a
 * backup of the live file is written to .vigyl/drift-backups (0600).
 *
 * Feature 157 follow-up: and only after a checkpoint (checkpoints.ts) is
 * recorded, when the daemon wires one in. For a live file inside the
 * workspace the checkpoint holds a copy in .vigyl/backups, so `/undo` can put
 * the drifted file back (an undo is itself an approval). For a file outside
 * the workspace (analyze.paths, such as /etc) undo cannot write there, so the
 * checkpoint says so and names the backup. A checkpoint that cannot be
 * recorded stops the restore: nothing is written.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic } from './incidents';
import { defaultRunner, type CommandRunner } from './log-analyzer';
import { scrubString } from './logger';
import { allowedFile, ReadOnlyRefusal } from './read-only';

export const DRIFT_FILENAME = 'drift.json';
export const DRIFT_BACKUP_DIRNAME = 'drift-backups';
export const MAX_DRIFT_FILE_BYTES = 1024 * 1024;
export const MAX_DIFF_LINES = 120;
export const MAX_DIFF_CHARS = 8_000;
const MAX_ENTRIES = 100;
const MAX_LCS_CELLS = 4_000_000;
const GIT_TIMEOUT_MS = 15_000;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);

const REF_PATTERN = new RegExp('^[A-Za-z0-9._/-]{1,200}$');
const FILE_PATTERN = new RegExp('^[A-Za-z0-9._@+][A-Za-z0-9._/@+-]{0,499}$');
const ID_PATTERN = new RegExp('^d[0-9]{1,6}$');
const URL_PATTERN = new RegExp('^(?:[a-z][a-z0-9+.-]{0,20}://|[A-Za-z0-9._-]{1,64}@[A-Za-z0-9.-]{1,253}:)');
const SECRET_KEY = new RegExp(
  '((?:^|[^A-Za-z0-9])(?:[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential)[A-Za-z0-9_.-]*)["' + "'" + ']?[ ' + TAB + ']*[:=][ ' + TAB + ']*)(.+)$',
  'i',
);

export interface DriftEntry {
  id: string;
  /** The live file, by its real path when it was added. */
  live: string;
  /** What the operator gave: a git URL or a local path. */
  repo: string;
  /** The local clone read with git (the repo itself when it is a path). */
  clone: string;
  ref: string;
  file: string;
  addedAt: number;
}

export interface DriftPaths {
  workspaceRoot: string;
  /** analyze.paths. */
  analyzePaths: readonly string[];
}

export function driftPath(stateDir: string): string {
  return path.join(stateDir, DRIFT_FILENAME);
}

export function readDriftEntries(stateDir: string): DriftEntry[] {
  try {
    const file = driftPath(stateDir);
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > 1024 * 1024) return [];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; entries?: unknown };
    if (raw.version !== 1 || !Array.isArray(raw.entries)) return [];
    return raw.entries.filter((value): value is DriftEntry => {
      if (typeof value !== 'object' || value === null) return false;
      const e = value as Partial<DriftEntry>;
      return (
        typeof e.id === 'string' && ID_PATTERN.test(e.id) &&
        typeof e.live === 'string' && path.isAbsolute(e.live) &&
        typeof e.repo === 'string' &&
        typeof e.clone === 'string' && path.isAbsolute(e.clone) &&
        typeof e.ref === 'string' && validRef(e.ref) &&
        typeof e.file === 'string' && validRepoFile(e.file) &&
        typeof e.addedAt === 'number'
      );
    });
  } catch {
    return [];
  }
}

function writeDriftEntries(stateDir: string, entries: readonly DriftEntry[]): void {
  writeFileAtomic(driftPath(stateDir), JSON.stringify({ version: 1, entries }, null, 2));
}

export function validRef(ref: string): boolean {
  return REF_PATTERN.test(ref) && !ref.startsWith('-') && !ref.startsWith('/') && !ref.endsWith('/') && !ref.includes('..') && !ref.endsWith('.lock') && !ref.includes('//');
}

export function validRepoFile(file: string): boolean {
  if (!FILE_PATTERN.test(file) || file.endsWith('/')) return false;
  return file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The live file by its real path, inside the workspace or analyze.paths, or why not. */
export function allowedLiveFile(raw: string, paths: DriftPaths): { ok: true; file: string } | { ok: false; reason: string } {
  try {
    return { ok: true, file: allowedFile('drift', raw, { allowedPaths: [paths.workspaceRoot, ...paths.analyzePaths], workspaceRoot: paths.workspaceRoot }) };
  } catch (err) {
    if (err instanceof ReadOnlyRefusal) return { ok: false, reason: 'The live file must be an existing file inside the workspace or analyze.paths.' };
    throw err;
  }
}

function gitArgs(clone: string, ...rest: string[]): string[] {
  // core.fsmonitor off: a repository's config must not get to start a program.
  return ['-C', clone, '-c', 'core.fsmonitor=false', ...rest];
}

/** What a restore hands the checkpoint hook before it writes. */
export interface DriftCheckpointInput {
  id: string;
  /** The live file, by its real path. */
  live: string;
  /** Inside the workspace: /undo can write it back. */
  inWorkspace: boolean;
  /** Workspace-relative path, when inWorkspace. */
  relative?: string;
  /** The copy in <workspace>/.vigyl/backups, when inWorkspace. */
  copy?: string;
  /** The drift backup (.vigyl/drift-backups). */
  backup: string;
  actor?: string;
}

export interface DriftDeps {
  stateDir: string;
  paths: DriftPaths;
  runner?: CommandRunner;
  now?: () => number;
  /** Records the checkpoint and returns its id; throws when it cannot. */
  checkpoint?: (input: DriftCheckpointInput) => string;
}

export type AddResult = { ok: true; entry: DriftEntry } | { ok: false; reason: string };

export interface AddInput {
  live: string;
  repo: string;
  ref: string;
  file: string;
  clone?: string;
}

export type GitVersion = { ok: true; text: string; sha256: string } | { ok: false; reason: string };

export interface DriftDiff {
  inSync: boolean;
  /** Lines of the shown diff, redacted, capped. */
  lines: string[];
  truncated: boolean;
  added: number;
  removed: number;
}

export type DriftCheck =
  | { ok: true; entry: DriftEntry; diff: DriftDiff; liveSha256: string; gitSha256: string }
  | { ok: false; entry: DriftEntry; reason: string };

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** One line for display: secrets redacted, control characters gone, capped. */
export function redactLine(line: string): string {
  let out = scrubString(line);
  const keyed = SECRET_KEY.exec(out);
  if (keyed !== null) out = out.slice(0, keyed.index) + keyed[1] + '[redacted]';
  let clean = '';
  for (const char of out) {
    const code = char.codePointAt(0) ?? 0;
    clean += code === 9 ? ' ' : code < 32 || code === 127 ? '?' : char;
  }
  return clean.length > 300 ? clean.slice(0, 297) + '...' : clean;
}

function splitText(text: string): string[] {
  const lines = text.split(NL);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => (line.endsWith(String.fromCharCode(13)) ? line.slice(0, -1) : line));
}

/**
 * A line diff, git (expected) against live: "-" is in git and not live, "+"
 * is live and not in git, two lines of context, capped. Above the LCS budget
 * only the counts are given.
 */
export function diffText(expected: string, live: string): DriftDiff {
  if (expected === live) return { inSync: true, lines: [], truncated: false, added: 0, removed: 0 };
  const a = splitText(expected);
  const b = splitText(live);
  // Common head and tail first: most config drift is one changed region.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: Array<{ op: ' ' | '-' | '+'; line: string }> = [];
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    return {
      inSync: false,
      lines: ['The files differ in ' + midA.length + ' git lines and ' + midB.length + ' live lines: too large to show here.'],
      truncated: true,
      added: midB.length,
      removed: midA.length,
    };
  }
  const n = midA.length;
  const m = midB.length;
  const table: Uint32Array[] = [];
  for (let i = 0; i <= n; i += 1) table.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      ops.push({ op: ' ', line: midA[i]! });
      i += 1;
      j += 1;
    } else if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      ops.push({ op: '+', line: midB[j]! });
      j += 1;
    } else {
      ops.push({ op: '-', line: midA[i]! });
      i += 1;
    }
  }
  const before = a.slice(Math.max(0, start - 2), start).map((line) => ({ op: ' ' as const, line }));
  const after = a.slice(endA, endA + 2).map((line) => ({ op: ' ' as const, line }));
  const all = [...before, ...ops, ...after];
  // Inside a long unchanged run in the middle, only two lines each side are kept.
  const keep = all.map((entry, index) => entry.op !== ' ' || all.slice(Math.max(0, index - 2), index + 3).some((near) => near.op !== ' '));
  const lines: string[] = ['@@ line ' + (Math.max(0, start - 2) + 1) + ' (- git ' + midA.length + ' lines, + live ' + midB.length + ' lines)'];
  let chars = 0;
  let truncated = false;
  let gap = false;
  for (let index = 0; index < all.length; index += 1) {
    if (!keep[index]) {
      if (!gap) lines.push('...');
      gap = true;
      continue;
    }
    gap = false;
    const shown = all[index]!.op + ' ' + redactLine(all[index]!.line);
    if (lines.length >= MAX_DIFF_LINES || chars + shown.length > MAX_DIFF_CHARS) {
      truncated = true;
      break;
    }
    chars += shown.length;
    lines.push(shown);
  }
  return {
    inSync: false,
    lines,
    truncated,
    added: ops.filter((entry) => entry.op === '+').length,
    removed: ops.filter((entry) => entry.op === '-').length,
  };
}

export class ConfigDrift {
  private readonly deps: DriftDeps;
  /** The live sha-256 last alerted per entry: one alert per distinct drift. */
  private readonly alerted = new Map<string, string>();

  constructor(deps: DriftDeps) {
    this.deps = deps;
  }

  private get runner(): CommandRunner {
    return this.deps.runner ?? defaultRunner;
  }

  list(): DriftEntry[] {
    return readDriftEntries(this.deps.stateDir);
  }

  find(id: string): DriftEntry | undefined {
    return this.list().find((entry) => entry.id === id);
  }

  private async git(args: string[]): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
    const outcome = await this.runner('git', args, { timeoutMs: GIT_TIMEOUT_MS, maxBytes: MAX_DRIFT_FILE_BYTES + 1 });
    if (outcome.kind === 'missing') return { ok: false, reason: 'git is not installed' };
    if (outcome.kind === 'failed') return { ok: false, reason: 'git failed' };
    return { ok: true, stdout: outcome.stdout };
  }

  async add(input: AddInput): Promise<AddResult> {
    const live = allowedLiveFile(input.live, this.deps.paths);
    if (!live.ok) return live;
    if (!validRef(input.ref)) return { ok: false, reason: '--ref must be a branch, tag or commit name (letters, digits, . _ / -).' };
    if (!validRepoFile(input.file)) return { ok: false, reason: '--file must be a relative path inside the repository, without .. or a leading /.' };
    const isUrl = URL_PATTERN.test(input.repo);
    let cloneText: string;
    if (isUrl) {
      if (input.clone === undefined) {
        return { ok: false, reason: 'Vigyl never clones. Clone ' + input.repo.slice(0, 200) + ' yourself and pass the local copy with --clone <path>.' };
      }
      cloneText = input.clone;
    } else {
      cloneText = input.repo;
    }
    let clone: string;
    try {
      clone = fs.realpathSync.native(path.resolve(this.deps.paths.workspaceRoot, cloneText));
      if (!fs.statSync(clone).isDirectory()) return { ok: false, reason: 'The clone must be a directory.' };
    } catch {
      return { ok: false, reason: 'The local clone was not found.' };
    }
    const top = await this.git(gitArgs(clone, 'rev-parse', '--git-dir'));
    if (!top.ok) return { ok: false, reason: clone + ' is not a git repository (' + top.reason + ').' };
    if (isUrl) {
      const remotes = await this.git(gitArgs(clone, 'remote', '-v'));
      if (!remotes.ok || !remotes.stdout.split(NL).some((line) => line.split(new RegExp('[ ' + TAB + ']+'))[1] === input.repo)) {
        return { ok: false, reason: 'No remote of ' + clone + ' is ' + input.repo.slice(0, 200) + '.' };
      }
    }
    const entries = this.list();
    if (entries.length >= MAX_ENTRIES) return { ok: false, reason: 'At most ' + MAX_ENTRIES + ' files can be watched.' };
    if (entries.some((entry) => entry.live === live.file)) return { ok: false, reason: live.file + ' is already watched (vigyl drift list).' };
    const next = entries.reduce((max, entry) => Math.max(max, Number(entry.id.slice(1))), 0) + 1;
    const entry: DriftEntry = {
      id: 'd' + next,
      live: live.file,
      repo: input.repo.slice(0, 500),
      clone,
      ref: input.ref,
      file: input.file,
      addedAt: (this.deps.now ?? Date.now)(),
    };
    const version = await this.gitVersion(entry);
    if (!version.ok) return { ok: false, reason: 'Could not read ' + input.ref + ':' + input.file + ' from the clone (' + version.reason + ').' };
    writeDriftEntries(this.deps.stateDir, [...entries, entry]);
    return { ok: true, entry };
  }

  remove(id: string): boolean {
    const entries = this.list();
    const kept = entries.filter((entry) => entry.id !== id);
    if (kept.length === entries.length) return false;
    writeDriftEntries(this.deps.stateDir, kept);
    this.alerted.delete(id);
    return true;
  }

  async gitVersion(entry: DriftEntry): Promise<GitVersion> {
    if (!validRef(entry.ref) || !validRepoFile(entry.file)) return { ok: false, reason: 'the ref or file is not valid' };
    const shown = await this.git(gitArgs(entry.clone, 'cat-file', 'blob', entry.ref + ':' + entry.file));
    if (!shown.ok) return shown;
    if (Buffer.byteLength(shown.stdout, 'utf8') > MAX_DRIFT_FILE_BYTES) return { ok: false, reason: 'the file in git is over 1 MB' };
    return { ok: true, text: shown.stdout, sha256: sha256(shown.stdout) };
  }

  private readLive(entry: DriftEntry): { ok: true; file: string; text: string } | { ok: false; reason: string } {
    const live = allowedLiveFile(entry.live, this.deps.paths);
    if (!live.ok) return live;
    try {
      const stats = fs.statSync(live.file);
      if (stats.size > MAX_DRIFT_FILE_BYTES) return { ok: false, reason: 'the live file is over 1 MB' };
      return { ok: true, file: live.file, text: fs.readFileSync(live.file, 'utf8') };
    } catch {
      return { ok: false, reason: 'the live file could not be read' };
    }
  }

  async check(entry: DriftEntry): Promise<DriftCheck> {
    const live = this.readLive(entry);
    if (!live.ok) return { ok: false, entry, reason: live.reason };
    const version = await this.gitVersion(entry);
    if (!version.ok) return { ok: false, entry, reason: version.reason };
    return { ok: true, entry, diff: diffText(version.text, live.text), liveSha256: sha256(live.text), gitSha256: version.sha256 };
  }

  /** The scheduled check: drifted entries not alerted before for this live content. */
  async checkAll(): Promise<DriftCheck[]> {
    const out: DriftCheck[] = [];
    for (const entry of this.list()) {
      const result = await this.check(entry);
      if (!result.ok) continue;
      if (result.diff.inSync) {
        this.alerted.delete(entry.id);
        continue;
      }
      if (this.alerted.get(entry.id) === result.liveSha256 + result.gitSha256) continue;
      this.alerted.set(entry.id, result.liveSha256 + result.gitSha256);
      out.push(result);
    }
    return out;
  }

  /**
   * Write the git version back. Only called for an approved restore: the git
   * version must still hash to what the approver was shown, the live path is
   * checked against the allowed roots again, and a backup is written first.
   */
  async restore(
    id: string,
    expectedGitSha256: string,
    expectedLive?: string,
    actor?: string,
  ): Promise<{ ok: true; backup: string; file: string; checkpoint?: string } | { ok: false; reason: string }> {
    const entry = this.find(id);
    if (entry === undefined) return { ok: false, reason: 'Drift entry ' + id + ' is no longer watched.' };
    // The file the approver was shown, not whatever drift.json says now.
    if (expectedLive !== undefined && entry.live !== expectedLive) return { ok: false, reason: 'Drift entry ' + id + ' now points at another file. Check the drift again.' };
    const version = await this.gitVersion(entry);
    if (!version.ok) return { ok: false, reason: 'Could not read the git version (' + version.reason + ').' };
    if (version.sha256 !== expectedGitSha256) return { ok: false, reason: 'The git version changed since this restore was approved. Check the drift again.' };
    const live = this.readLive(entry);
    if (!live.ok) return { ok: false, reason: live.reason };
    const backupDir = path.join(this.deps.stateDir, DRIFT_BACKUP_DIRNAME);
    const stamp = new Date((this.deps.now ?? Date.now)()).toISOString().split(':').join('-');
    const backup = path.join(backupDir, entry.id + '-' + stamp + '-' + randomBytes(3).toString('hex') + '.bak');
    try {
      writeFileAtomic(backup, live.text);
    } catch {
      return { ok: false, reason: 'The backup could not be written, so nothing was restored.' };
    }
    let checkpoint: string | undefined;
    if (this.deps.checkpoint !== undefined) {
      const recorded = this.recordCheckpoint(entry, live, backup, stamp, actor);
      if (!recorded.ok) return recorded;
      checkpoint = recorded.id;
    }
    try {
      const mode = fs.statSync(live.file).mode & 0o777;
      const temporary = path.join(path.dirname(live.file), '.' + path.basename(live.file) + '.vigyl-' + randomBytes(4).toString('hex') + '.tmp');
      fs.writeFileSync(temporary, version.text, { mode: 0o600, flag: 'wx' });
      try {
        fs.chmodSync(temporary, mode);
        fs.renameSync(temporary, live.file);
      } catch (err) {
        fs.rmSync(temporary, { force: true });
        throw err;
      }
    } catch {
      return { ok: false, reason: 'The file could not be written. The backup is at ' + backup + '.' };
    }
    this.alerted.delete(entry.id);
    return { ok: true, backup, file: live.file, ...(checkpoint === undefined ? {} : { checkpoint }) };
  }

  private recordCheckpoint(
    entry: DriftEntry,
    live: { file: string; text: string },
    backup: string,
    stamp: string,
    actor: string | undefined,
  ): { ok: true; id: string } | { ok: false; reason: string } {
    let root: string;
    try {
      root = fs.realpathSync.native(this.deps.paths.workspaceRoot);
    } catch {
      return { ok: false, reason: 'The workspace could not be read, so no checkpoint was taken and nothing was restored.' };
    }
    const rel = path.relative(root, live.file);
    const inWorkspace = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    let copy: string | undefined;
    try {
      if (inWorkspace) {
        copy = path.join(root, '.vigyl', 'backups', path.basename(live.file) + '.' + stamp + '.before-drift-restore.bak');
        writeFileAtomic(copy, live.text);
      }
      const id = this.deps.checkpoint!({
        id: entry.id,
        live: live.file,
        inWorkspace,
        ...(inWorkspace ? { relative: rel.split(path.sep).join('/') } : {}),
        ...(copy === undefined ? {} : { copy }),
        backup,
        ...(actor === undefined ? {} : { actor }),
      });
      return { ok: true, id };
    } catch {
      return { ok: false, reason: 'The checkpoint could not be recorded, so nothing was restored.' };
    }
  }
}

export function formatDriftCheck(result: DriftCheck): string {
  const where = result.entry.id + ' ' + result.entry.live + ' vs ' + result.entry.ref + ':' + result.entry.file;
  if (!result.ok) return where + ': could not check (' + result.reason + ').';
  if (result.diff.inSync) return where + ': in sync with git.';
  return [
    where + ': differs from git (' + result.diff.removed + ' lines only in git, ' + result.diff.added + ' only live).',
    ...result.diff.lines,
    ...(result.diff.truncated ? ['(diff cut short)'] : []),
  ].join(NL);
}
