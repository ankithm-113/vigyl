/**
 * Code and repo graph (part 3, feature 152): for the workspace's git repo,
 *   - CODEOWNERS (.github/, the root or docs/), last matching rule wins;
 *   - per-file history from `git log` (last changer, when, how often), run
 *     with execFile (no shell), bounded in commits, time and output;
 *   - the import graph for TypeScript / JavaScript / Python, by regex over at
 *     most MAX_FILES files of at most MAX_SOURCE_BYTES each (no parser, no
 *     native dependency: board X-4);
 *   - a service to paths map from the catalog's `paths` globs.
 *
 * Used by investigate and self-heal to rank suspect files and to name the
 * owner. `rankSuspects` scores files named in the error output, their
 * importers and imports, recent churn and the incident's service, and says
 * why for each. Read-only: nothing here writes to the repo.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CatalogService } from './catalog';
import { extractLocation } from './monitor';

const NL = String.fromCharCode(10);
const RS = String.fromCharCode(30);
const US = String.fromCharCode(31);
const Q = "['" + '"' + ']';
const NQ = "[^'" + '"' + ']';

export const MAX_FILES = 5_000;
export const MAX_SOURCE_BYTES = 512 * 1024;
export const GIT_MAX_COMMITS = 2_000;
export const GIT_TIMEOUT_MS = 15_000;
export const GIT_MAX_BUFFER = 16 * 1024 * 1024;
export const CODEOWNERS_LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.vigyl', 'dist', 'build', 'coverage', 'vendor', '.venv', 'venv', '__pycache__', 'test-dist', '.next', 'out']);

// ---------------------------------------------------------------------------
// CODEOWNERS
// ---------------------------------------------------------------------------

export interface OwnerRule {
  pattern: string;
  owners: string[];
  regex: RegExp;
  line: number;
}

/**
 * A CODEOWNERS / gitignore-style glob as a regex over a forward-slash path.
 * A pattern without a slash (other than a trailing one) matches at any depth;
 * a leading slash anchors it to the root; a trailing slash means a directory
 * and everything in it; `*` stays inside one segment, `**` crosses them.
 * A match on a directory matches everything under it.
 */
export function globToRegex(pattern: string): RegExp {
  let glob = pattern.trim();
  const anchored = glob.startsWith('/') || glob.replace(new RegExp('/$'), '').includes('/');
  glob = glob.replace(new RegExp('^/'), '');
  const directory = glob.endsWith('/');
  if (directory) glob = glob.slice(0, -1);
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] as string;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        // "**/" is zero or more directories; a bare "**" anything.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if ('.+()|^$[]{}'.includes(char)) {
      out += '[' + (char === ']' || char === '^' ? String.fromCharCode(92) + char : char) + ']';
    } else {
      out += char;
    }
  }
  const prefix = anchored ? '^' : '^(?:.*/)?';
  return new RegExp(prefix + out + (directory ? '/.*$' : '(?:/.*)?$'));
}

export function parseCodeowners(text: string): OwnerRule[] {
  const rules: OwnerRule[] = [];
  text.split(NL).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const parts = line.split(new RegExp('[ ' + String.fromCharCode(9) + ']+'));
    const pattern = parts[0];
    if (pattern === undefined || pattern.startsWith('[') || pattern.startsWith('^')) return; // GitLab sections
    const owners = parts.slice(1).filter((part) => !part.startsWith('#'));
    try {
      rules.push({ pattern, owners, regex: globToRegex(pattern), line: index + 1 });
    } catch {
      // A pattern that does not compile is skipped, as git hosts do.
    }
  });
  return rules;
}

/** The owners of a file: the LAST matching rule wins (an empty owner list un-owns it). */
export function ownersFor(file: string, rules: readonly OwnerRule[]): { owners: string[]; rule?: OwnerRule } {
  const normal = file.split(String.fromCharCode(92)).join('/').replace(new RegExp('^[.]/'), '');
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i] as OwnerRule;
    if (rule.regex.test(normal)) return { owners: rule.owners, rule };
  }
  return { owners: [] };
}

export function loadCodeowners(root: string): { file?: string; rules: OwnerRule[] } {
  for (const location of CODEOWNERS_LOCATIONS) {
    const file = path.join(root, location);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      return { file: location, rules: parseCodeowners(fs.readFileSync(file, 'utf8')) };
    } catch {
      continue;
    }
  }
  return { rules: [] };
}

// ---------------------------------------------------------------------------
// git history
// ---------------------------------------------------------------------------

export type GitRunner = (file: string, args: readonly string[], options: { timeout: number; maxBuffer: number }) => Promise<string>;

export const defaultGitRunner: GitRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: options.timeout, maxBuffer: options.maxBuffer, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });

export interface FileHistory {
  file: string;
  commits: number;
  lastAuthor: string;
  lastAt: string;
  lastCommit: string;
  authors: string[];
}

/** The git arguments for the history scan. Exported so tests can pin them. */
export function gitLogArgs(root: string, sinceDays: number, maxCommits = GIT_MAX_COMMITS, file?: string): string[] {
  const days = Math.max(1, Math.min(3650, Math.floor(sinceDays)));
  return [
    '-C', root,
    '-c', 'core.quotepath=off',
    'log',
    '--no-color',
    '--no-renames',
    '--no-merges',
    '--since=' + days + '.days',
    '-n', String(Math.max(1, Math.min(GIT_MAX_COMMITS, Math.floor(maxCommits)))),
    '--format=%x1e%H%x1f%an%x1f%aI',
    '--name-only',
    ...(file === undefined ? [] : ['--', file]),
  ];
}

/** Parse `git log --format=%x1e%H%x1f%an%x1f%aI --name-only`. Newest commit first, so the first author seen is the last changer. */
export function parseGitLog(output: string): Map<string, FileHistory> {
  const files = new Map<string, FileHistory>();
  for (const record of output.split(RS)) {
    const lines = record.split(NL);
    const header = (lines.shift() ?? '').split(US);
    if (header.length < 3) continue;
    const [hash, author, at] = header as [string, string, string];
    for (const name of lines.map((line) => line.trim()).filter((line) => line !== '')) {
      const entry = files.get(name);
      if (entry === undefined) {
        files.set(name, { file: name, commits: 1, lastAuthor: author, lastAt: at, lastCommit: hash.slice(0, 12), authors: [author] });
      } else {
        entry.commits += 1;
        if (!entry.authors.includes(author) && entry.authors.length < 10) entry.authors.push(author);
      }
    }
  }
  return files;
}

export async function gitHistory(root: string, options: { sinceDays?: number; maxCommits?: number; file?: string; runner?: GitRunner } = {}): Promise<Map<string, FileHistory> | undefined> {
  const runner = options.runner ?? defaultGitRunner;
  try {
    const output = await runner('git', gitLogArgs(root, options.sinceDays ?? 90, options.maxCommits, options.file), { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
    return parseGitLog(output);
  } catch {
    // Not a git repo, git missing, or too slow: the graph works without history.
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Import graph
// ---------------------------------------------------------------------------

const JS_FROM = new RegExp('(?:^|[;}' + NL + '])[ ]*(?:import|export)[^;]*?from[ ]*' + Q + '(' + NQ + '+)' + Q, 'g');
const JS_BARE = new RegExp('(?:^|[;' + NL + '])[ ]*import[ ]*' + Q + '(' + NQ + '+)' + Q, 'g');
const JS_REQUIRE = new RegExp('(?:require|import)[ ]*[(][ ]*' + Q + '(' + NQ + '+)' + Q + '[ ]*[)]', 'g');
const PY_IMPORT = new RegExp('^[ ]*import[ ]+([A-Za-z0-9_., ]+)', 'gm');
const PY_FROM = new RegExp('^[ ]*from[ ]+([.]*[A-Za-z0-9_.]*)[ ]+import[ ]+([A-Za-z0-9_, *()]+)', 'gm');

/** The module specifiers a source file names. Regex-based: comments and strings can give false positives, which only add edges. */
export function importSpecifiers(source: string, language: 'js' | 'py'): string[] {
  const out = new Set<string>();
  if (language === 'js') {
    for (const pattern of [JS_FROM, JS_BARE, JS_REQUIRE]) {
      pattern.lastIndex = 0;
      for (const match of source.matchAll(pattern)) if (match[1] !== undefined) out.add(match[1]);
    }
  } else {
    for (const match of source.matchAll(PY_IMPORT)) {
      for (const name of (match[1] ?? '').split(',')) {
        const module = name.trim().split(' ')[0] ?? '';
        if (module !== '') out.add(module);
      }
    }
    for (const match of source.matchAll(PY_FROM)) {
      const module = match[1] ?? '';
      if (module.replace(new RegExp('[.]', 'g'), '') === '') {
        // "from . import a, b": each name is a sibling module.
        for (const name of (match[2] ?? '').replace(new RegExp('[()]', 'g'), '').split(',')) {
          const trimmed = name.trim().split(' ')[0] ?? '';
          if (trimmed !== '' && trimmed !== '*') out.add(module + trimmed);
        }
      } else {
        out.add(module);
        // "from pkg import mod" may name a submodule: try pkg.mod too (unresolved ones are dropped).
        for (const name of (match[2] ?? '').replace(new RegExp('[()]', 'g'), '').split(',')) {
          const trimmed = name.trim().split(' ')[0] ?? '';
          if (trimmed !== '' && trimmed !== '*') out.add(module + (module.endsWith('.') ? '' : '.') + trimmed);
        }
      }
    }
  }
  return [...out];
}

export interface ImportGraph {
  files: string[];
  /** file -> files it imports (workspace-relative, forward slashes). */
  imports: Map<string, Set<string>>;
  /** file -> files that import it. */
  importedBy: Map<string, Set<string>>;
  truncated: boolean;
}

function listSources(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const walk = (dir: string, depth: number) => {
    if (depth > 20 || truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.includes(path.extname(entry.name)) && !entry.name.endsWith('.d.ts')) {
        if (files.length >= MAX_FILES) {
          truncated = true;
          return;
        }
        files.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(root, 0);
  return { files, truncated };
}

function resolveJs(from: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  const stripped = base.replace(new RegExp('[.](js|mjs|cjs|jsx)$'), '');
  const candidates = [base, ...SOURCE_EXTENSIONS.map((ext) => stripped + ext), ...SOURCE_EXTENSIONS.map((ext) => base + '/index' + ext)];
  return candidates.find((candidate) => known.has(candidate));
}

function resolvePy(from: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  let base: string;
  if (specifier.startsWith('.')) {
    const dots = specifier.length - specifier.replace(new RegExp('^[.]+'), '').length;
    let dir = path.posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
    const rest = specifier.slice(dots).split('.').filter((part) => part !== '').join('/');
    base = rest === '' ? dir : path.posix.join(dir, rest);
  } else {
    base = specifier.split('.').join('/');
  }
  base = base.replace(new RegExp('^[.]/'), '');
  const candidates = [base + '.py', base + '/__init__.py', 'src/' + base + '.py', 'src/' + base + '/__init__.py'];
  return candidates.find((candidate) => known.has(candidate));
}

export function buildImportGraph(root: string, readFile: (file: string) => string | undefined = defaultRead(root)): ImportGraph {
  const { files, truncated } = listSources(root);
  const known = new Set(files);
  const imports = new Map<string, Set<string>>();
  const importedBy = new Map<string, Set<string>>();
  for (const file of files) {
    const source = readFile(file);
    if (source === undefined) continue;
    const language = file.endsWith('.py') ? 'py' : 'js';
    const targets = new Set<string>();
    for (const specifier of importSpecifiers(source, language)) {
      const target = language === 'js' ? resolveJs(file, specifier, known) : resolvePy(file, specifier, known);
      if (target !== undefined && target !== file) targets.add(target);
    }
    imports.set(file, targets);
    for (const target of targets) {
      const set = importedBy.get(target) ?? new Set<string>();
      set.add(file);
      importedBy.set(target, set);
    }
  }
  return { files, imports, importedBy, truncated };
}

function defaultRead(root: string): (file: string) => string | undefined {
  return (file) => {
    const full = path.join(root, file);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return undefined;
      return fs.readFileSync(full, 'utf8');
    } catch {
      return undefined;
    }
  };
}

// ---------------------------------------------------------------------------
// Services, suspects, and the whole graph
// ---------------------------------------------------------------------------

/** service -> its path rules, from the catalog's `paths`. */
export function servicePaths(services: Iterable<CatalogService>): Map<string, RegExp[]> {
  const out = new Map<string, RegExp[]>();
  for (const service of services) {
    const rules = (service.paths ?? []).map((glob) => globToRegex(glob));
    if (rules.length > 0) out.set(service.name, rules);
  }
  return out;
}

export function servicesForFile(file: string, map: ReadonlyMap<string, readonly RegExp[]>): string[] {
  return [...map].filter(([, rules]) => rules.some((rule) => rule.test(file))).map(([name]) => name);
}

export interface RepoGraph {
  root: string;
  codeownersFile?: string;
  rules: OwnerRule[];
  history?: Map<string, FileHistory>;
  imports: ImportGraph;
  services: Map<string, RegExp[]>;
}

export async function buildRepoGraph(root: string, options: { services?: Iterable<CatalogService>; runner?: GitRunner; sinceDays?: number } = {}): Promise<RepoGraph> {
  const real = fs.realpathSync(root);
  const owners = loadCodeowners(real);
  const history = await gitHistory(real, { ...(options.runner === undefined ? {} : { runner: options.runner }), ...(options.sinceDays === undefined ? {} : { sinceDays: options.sinceDays }) });
  return {
    root: real,
    ...(owners.file === undefined ? {} : { codeownersFile: owners.file }),
    rules: owners.rules,
    ...(history === undefined ? {} : { history }),
    imports: buildImportGraph(real),
    services: servicePaths(options.services ?? []),
  };
}

export interface FileFacts {
  file: string;
  owners: string[];
  services: string[];
  history?: FileHistory;
  imports: string[];
  importedBy: string[];
}

export function fileFacts(graph: RepoGraph, file: string): FileFacts {
  const normal = normaliseFile(graph.root, file);
  const history = graph.history?.get(normal);
  return {
    file: normal,
    owners: ownersFor(normal, graph.rules).owners,
    services: servicesForFile(normal, graph.services),
    ...(history === undefined ? {} : { history }),
    imports: [...(graph.imports.imports.get(normal) ?? [])].sort(),
    importedBy: [...(graph.imports.importedBy.get(normal) ?? [])].sort(),
  };
}

function normaliseFile(root: string, file: string): string {
  const forward = file.split(String.fromCharCode(92)).join('/');
  const relative = path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join('/') : forward;
  return relative.replace(new RegExp('^[.]/'), '');
}

export interface Suspect {
  file: string;
  score: number;
  owners: string[];
  why: string[];
  lastChange?: string;
}

/**
 * Rank the files most likely behind a failure. Signals, each with its weight:
 * named in the error output (5, the first frame named 6), imported by or
 * importing a named file (2), in the incident's service (2), changed in the
 * last 7 days (2) or 30 days (1), changed often (up to 1). Only files in the
 * graph are ranked; the reasons are what a person reads.
 */
export function rankSuspects(graph: RepoGraph, input: { outputLines?: readonly string[]; service?: string; now?: Date; limit?: number }): Suspect[] {
  const known = new Set(graph.imports.files);
  const scores = new Map<string, { score: number; why: string[] }>();
  const add = (file: string, score: number, why: string) => {
    if (!known.has(file)) return;
    const entry = scores.get(file) ?? { score: 0, why: [] };
    entry.score += score;
    if (!entry.why.includes(why)) entry.why.push(why);
    scores.set(file, entry);
  };
  const named: string[] = [];
  for (const line of input.outputLines ?? []) {
    const location = extractLocation(line);
    if (location === undefined) continue;
    const file = normaliseFile(graph.root, location.file.replace(new RegExp('^file://'), ''));
    if (known.has(file) && !named.includes(file)) named.push(file);
  }
  named.forEach((file, index) => add(file, index === 0 ? 6 : 5, 'named in the error output'));
  for (const file of named) {
    for (const other of graph.imports.importedBy.get(file) ?? []) add(other, 2, 'imports ' + file);
    for (const other of graph.imports.imports.get(file) ?? []) add(other, 2, 'imported by ' + file);
  }
  if (input.service !== undefined) {
    const rules = graph.services.get(input.service) ?? [];
    if (named.length === 0) {
      for (const file of graph.imports.files) if (rules.some((rule) => rule.test(file))) add(file, 2, 'in service ' + input.service);
    } else {
      for (const file of [...scores.keys()]) if (rules.some((rule) => rule.test(file))) add(file, 2, 'in service ' + input.service);
    }
  }
  const now = (input.now ?? new Date()).getTime();
  const maxCommits = Math.max(1, ...[...(graph.history?.values() ?? [])].map((entry) => entry.commits));
  for (const [file, entry] of scores) {
    const history = graph.history?.get(file);
    if (history === undefined) continue;
    const ageDays = (now - Date.parse(history.lastAt)) / 86_400_000;
    if (ageDays <= 7) {
      entry.score += 2;
      entry.why.push('changed ' + Math.max(0, Math.round(ageDays)) + ' day(s) ago by ' + history.lastAuthor);
    } else if (ageDays <= 30) {
      entry.score += 1;
      entry.why.push('changed ' + Math.round(ageDays) + ' days ago by ' + history.lastAuthor);
    }
    entry.score += history.commits / maxCommits;
  }
  return [...scores]
    .map(([file, entry]) => {
      const history = graph.history?.get(file);
      return {
        file,
        score: Math.round(entry.score * 100) / 100,
        owners: ownersFor(file, graph.rules).owners,
        why: entry.why,
        ...(history === undefined ? {} : { lastChange: history.lastAt.slice(0, 10) + ' by ' + history.lastAuthor }),
      };
    })
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, Math.max(1, Math.min(input.limit ?? 5, 20)));
}

/** "Likely files: ..." for chat, investigate and self-heal reports. */
export function formatSuspects(suspects: readonly Suspect[]): string {
  if (suspects.length === 0) return 'No suspect files found in the repo graph.';
  return suspects
    .map((suspect, index) =>
      (index + 1) + '. ' + suspect.file + '  (score ' + suspect.score + ')' +
      (suspect.owners.length === 0 ? '' : '  owner ' + suspect.owners.join(' ')) +
      NL + '   ' + suspect.why.join('; ') + (suspect.lastChange === undefined ? '' : NL + '   last change ' + suspect.lastChange),
    )
    .join(NL);
}

export function formatFileFacts(facts: FileFacts): string {
  const lines = [
    facts.file,
    '  owners: ' + (facts.owners.length === 0 ? 'none in CODEOWNERS' : facts.owners.join(' ')),
    '  services: ' + (facts.services.length === 0 ? 'none in the catalog' : facts.services.join(', ')),
  ];
  if (facts.history !== undefined) {
    lines.push('  last change: ' + facts.history.lastAt.slice(0, 10) + ' by ' + facts.history.lastAuthor + ' (' + facts.history.lastCommit + '), ' + facts.history.commits + ' commit(s) in the window');
  } else {
    lines.push('  last change: no git history in the window');
  }
  lines.push('  imports: ' + (facts.imports.length === 0 ? 'none in the workspace' : facts.imports.join(', ')));
  lines.push('  imported by: ' + (facts.importedBy.length === 0 ? 'nothing in the workspace' : facts.importedBy.join(', ')));
  return lines.join(NL);
}

export function formatGraphSummary(graph: RepoGraph): string {
  const edges = [...graph.imports.imports.values()].reduce((sum, set) => sum + set.size, 0);
  const hot = [...(graph.history?.values() ?? [])].sort((a, b) => b.commits - a.commits).slice(0, 5);
  return [
    'Repo graph for ' + graph.root,
    '  source files: ' + graph.imports.files.length + (graph.imports.truncated ? ' (stopped at ' + MAX_FILES + ')' : '') + ', import edges: ' + edges,
    '  CODEOWNERS: ' + (graph.codeownersFile === undefined ? 'none found' : graph.codeownersFile + ', ' + graph.rules.length + ' rule(s)'),
    '  git history: ' + (graph.history === undefined ? 'not available (not a git repo, or git is missing)' : graph.history.size + ' file(s) changed in the window'),
    '  services with paths: ' + (graph.services.size === 0 ? 'none (add "paths" to services in .vigyl/catalog.json)' : [...graph.services.keys()].join(', ')),
    ...(hot.length === 0 ? [] : ['  most changed: ' + hot.map((entry) => entry.file + ' (' + entry.commits + ')').join(', ')]),
  ].join(NL);
}
