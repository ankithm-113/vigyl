/**
 * Action checkpoints and undo (part 3 feature 158).
 *
 * Before (or as part of) each risky action, a restore point is recorded in
 * <workspace>/.vigyl/checkpoints/<id>.json (atomic, 0600):
 *
 *   files        the backups of every file a self-heal patch overwrote
 *                (self-heal.ts already copies each file to .vigyl/backups
 *                before writing it), or any other file write that hands
 *                its backups in;
 *   deploy       the rollback deploy-watch.ts's planRollback finds for a
 *                deploy tool (the previous Vercel deployment it knows, the
 *                previous Helm revision, kubectl rollout undo), or only the
 *                manual hint when no connected tool can do it;
 *   db_snapshot  a verified db_snapshot taken just before an approved
 *                sql_write, when the database server offers db_snapshot.
 *
 * Each checkpoint also lists what cannot be taken back (a message sent, an
 * email, a page), and undoLabel() says it plainly: "can be undone: restores
 * 3 files", "partly: the database snapshot covers it but sent messages cannot
 * be unsent", "cannot be undone". Nothing is promised that is not there.
 *
 * Undo is itself an action and always takes an approval: write for files and
 * deploy rollbacks, destructive for a database restore (it replaces the
 * database's contents). File restores validate every target against the
 * workspace again and write through a temp file and a rename, after backing
 * up what is there now, so an undo can itself be undone.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpToolCall } from './mcp-guy';
import { SecurityLayer } from './security';

export const CHECKPOINTS_DIR = 'checkpoints';
export const CHECKPOINT_ID_PATTERN = new RegExp('^cp-[0-9a-f]{12}$');
export const CHECKPOINT_LIMITS = { keep: 200, files: 100, fileBytes: 512 * 1024 } as const;

export interface FileRestore {
  /** Workspace-relative, forward slashes. */
  path: string;
  /** Absolute path of the copy taken before the change. */
  backup: string;
}

export type RestorePoint =
  | { kind: 'files'; files: FileRestore[] }
  | { kind: 'deploy'; tool: string; rollback?: McpToolCall; hint: string }
  | { kind: 'db_snapshot'; file: string; database: string; verified: boolean; serverId: string }
  | { kind: 'none'; why: string };

export interface Checkpoint {
  version: 1;
  id: string;
  at: number;
  /** Who did the action (an owner key), for "undo last action" per person. */
  actor?: string;
  /** What was done, in a sentence. */
  action: string;
  restore: RestorePoint[];
  /** What no restore point covers, in plain words ("sent messages cannot be unsent"). */
  irreversible: string[];
  undone?: { at: number; by: string; outcome: string };
}

export type UndoLevel = 'full' | 'partial' | 'none';

export interface UndoLabel {
  level: UndoLevel;
  text: string;
  /** The approval risk an undo takes. */
  risk: 'write' | 'destructive';
}

function plural(count: number, one: string, many: string): string {
  return count + ' ' + (count === 1 ? one : many);
}

/** The honest label for one checkpoint. Pure. */
export function undoLabel(checkpoint: Pick<Checkpoint, 'restore' | 'irreversible' | 'undone'>): UndoLabel {
  if (checkpoint.undone !== undefined) return { level: 'none', text: 'already undone (' + checkpoint.undone.outcome + ')', risk: 'write' };
  const covered: string[] = [];
  const gaps: string[] = [...checkpoint.irreversible];
  let risk: 'write' | 'destructive' = 'write';
  for (const point of checkpoint.restore) {
    if (point.kind === 'files') {
      if (point.files.length > 0) covered.push('restores ' + plural(point.files.length, 'file', 'files'));
    } else if (point.kind === 'deploy') {
      if (point.rollback !== undefined) covered.push(point.rollback.description.replace(new RegExp('[.]$'), '').toLowerCase());
      else gaps.push('Vigyl cannot roll back this deploy itself (' + point.hint + ')');
    } else if (point.kind === 'db_snapshot') {
      covered.push('the database snapshot ' + point.file + (point.verified ? '' : ' (not verified)') + ' covers it');
      risk = 'destructive';
    } else {
      gaps.push(point.why);
    }
  }
  if (covered.length === 0) {
    return { level: 'none', text: 'cannot be undone' + (gaps.length === 0 ? '' : ': ' + gaps.join('; ')), risk };
  }
  if (gaps.length === 0) return { level: 'full', text: 'can be undone: ' + covered.join(', '), risk };
  return { level: 'partial', text: 'partly: ' + covered.join(', ') + ' but ' + gaps.join('; '), risk };
}

/** Tools whose effect leaves this machine and cannot be called back. */
const SENDS = new RegExp('(^|_)(send|post|notify|email|mail|sms|page|message|publish|tweet|webhook|chat)(_|$)', 'i');

/** What an action does that nothing can take back, in plain words. */
export function irreversibleEffects(tools: readonly string[]): string[] {
  const out = new Set<string>();
  for (const tool of tools) {
    if (SENDS.test(tool)) out.add(new RegExp('mail', 'i').test(tool) ? 'sent emails cannot be unsent' : 'sent messages cannot be unsent');
  }
  return [...out];
}

export class CheckpointStore {
  readonly dir: string;
  /** The canonical workspace root. */
  readonly root: string;
  private readonly security: SecurityLayer;

  constructor(workspaceRoot: string, private readonly now: () => number = Date.now) {
    this.security = new SecurityLayer(workspaceRoot);
    this.root = this.security.workspaceRoot;
    this.dir = path.join(this.root, '.vigyl', CHECKPOINTS_DIR);
  }

  private file(id: string): string {
    if (!CHECKPOINT_ID_PATTERN.test(id)) throw new Error('not a checkpoint id: ' + id.slice(0, 40));
    return path.join(this.dir, id + '.json');
  }

  record(input: { actor?: string | undefined; action: string; restore: RestorePoint[]; irreversible?: readonly string[] }): Checkpoint {
    const checkpoint: Checkpoint = {
      version: 1,
      id: 'cp-' + randomBytes(6).toString('hex'),
      at: this.now(),
      ...(input.actor === undefined ? {} : { actor: input.actor }),
      action: input.action.slice(0, 500),
      restore: input.restore,
      irreversible: [...(input.irreversible ?? [])],
    };
    this.save(checkpoint);
    this.prune();
    return checkpoint;
  }

  get(id: string): Checkpoint | undefined {
    try {
      const file = this.file(id);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > CHECKPOINT_LIMITS.fileBytes) return undefined;
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<Checkpoint>;
      if (raw.version !== 1 || raw.id !== id || !Array.isArray(raw.restore) || typeof raw.action !== 'string') return undefined;
      return { ...raw, irreversible: Array.isArray(raw.irreversible) ? raw.irreversible : [] } as Checkpoint;
    } catch {
      return undefined;
    }
  }

  list(): Checkpoint[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => this.get(name.slice(0, -5)))
      .filter((entry): entry is Checkpoint => entry !== undefined)
      .sort((a, b) => b.at - a.at);
  }

  /** The newest checkpoint not yet undone, for this actor when one is given. */
  latest(actor?: string): Checkpoint | undefined {
    return this.list().find((entry) => entry.undone === undefined && (actor === undefined || entry.actor === undefined || entry.actor === actor));
  }

  markUndone(id: string, by: string, outcome: string): void {
    const checkpoint = this.get(id);
    if (checkpoint === undefined) return;
    checkpoint.undone = { at: this.now(), by, outcome: outcome.slice(0, 300) };
    this.save(checkpoint);
  }

  /**
   * Put back every file of a 'files' restore point. All targets and backups
   * are checked before any is written; what is there now is backed up first
   * (into the same .vigyl/backups), so this undo has its own way back.
   */
  restoreFiles(point: Extract<RestorePoint, { kind: 'files' }>): { restored: string[]; backups: FileRestore[] } | string {
    const backupDir = path.join(this.security.workspaceRoot, '.vigyl', 'backups');
    const checked: Array<{ target: string; backup: string; rel: string }> = [];
    for (const entry of point.files.slice(0, CHECKPOINT_LIMITS.files)) {
      let target: string;
      try {
        target = this.security.validatePath(entry.path, { mustExist: false, label: 'undo target' });
      } catch (err) {
        return 'Not restored: ' + entry.path + ' is outside the workspace (' + (err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err)) + ').';
      }
      // A backup must be one of ours: inside the workspace's .vigyl/backups.
      const backup = path.resolve(entry.backup);
      const rel = path.relative(backupDir, backup);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return 'Not restored: the backup for ' + entry.path + ' is not in .vigyl/backups.';
      try {
        if (!fs.lstatSync(backup).isFile()) return 'Not restored: the backup for ' + entry.path + ' is not a file.';
      } catch {
        return 'Not restored: the backup for ' + entry.path + ' is gone.';
      }
      checked.push({ target, backup, rel: entry.path });
    }
    const restored: string[] = [];
    const backups: FileRestore[] = [];
    fs.mkdirSync(backupDir, { recursive: true });
    for (const item of checked) {
      if (fs.existsSync(item.target)) {
        const stamp = new Date(this.now()).toISOString().replace(new RegExp('[:.]', 'g'), '-');
        const before = path.join(backupDir, path.basename(item.target) + '.' + stamp + '.before-undo.bak');
        fs.copyFileSync(item.target, before);
        backups.push({ path: item.rel, backup: before });
      }
      const temp = item.target + '.vigyl-tmp';
      fs.copyFileSync(item.backup, temp);
      fs.renameSync(temp, item.target);
      restored.push(item.rel);
    }
    return { restored, backups };
  }

  private save(checkpoint: Checkpoint): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(checkpoint.id);
    const temp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(checkpoint, null, 2) + String.fromCharCode(10), { mode: 0o600 });
    try {
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, file);
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
  }

  private prune(): void {
    const all = this.list();
    for (const old of all.slice(CHECKPOINT_LIMITS.keep)) {
      try {
        fs.rmSync(this.file(old.id), { force: true });
      } catch {
        // best effort
      }
    }
  }
}

/** The workspace-relative form used in a restore point. */
export function relativeTo(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join('/');
}

export type UndoCommand = { action: 'last' } | { action: 'id'; id: string } | { action: 'list' } | { action: 'usage'; message: string };

export const UNDO_USAGE = 'Usage: /undo (the last action), /undo <checkpoint id>, or /undo list';

export function parseUndoCommand(text: string): UndoCommand | undefined {
  const words = text.trim().split(' ').filter((word) => word !== '');
  if (words[0] !== '/undo') return undefined;
  if (words.length === 1) return { action: 'last' };
  if (words.length === 2 && words[1] === 'list') return { action: 'list' };
  if (words.length === 2 && CHECKPOINT_ID_PATTERN.test(words[1] ?? '')) return { action: 'id', id: words[1] ?? '' };
  return { action: 'usage', message: UNDO_USAGE };
}

export function formatCheckpoints(checkpoints: readonly Checkpoint[]): string {
  if (checkpoints.length === 0) return 'No actions recorded yet.';
  return checkpoints
    .slice(0, 20)
    .map((entry) => entry.id + '  ' + new Date(entry.at).toISOString() + '  ' + entry.action + String.fromCharCode(10) + '    ' + undoLabel(entry).text)
    .join(String.fromCharCode(10));
}
