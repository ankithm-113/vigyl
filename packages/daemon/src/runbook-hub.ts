/**
 * The community runbook hub (part 2, feature 105).
 *
 * Like the plugin registry, the hub is a static file in the Vigyl repo
 * (runbooks/registry.json, bundled with the CLI) beside the runbook files it
 * lists. Nothing is fetched. Every entry names its author and version, pins
 * the sha256 of its file, and says whether a Vigyl maintainer reviewed it.
 *
 *   - `vigyl runbook install <name>` checks the sha256 before anything else,
 *     parses the file strictly, checks the id matches, and shows every step
 *     with its EFFECTIVE risk (assessStep: a tag can only raise it).
 *   - An entry with "reviewed": false installs only with --unreviewed, and the
 *     installed file carries a warning banner under its front matter.
 *   - Run counts and success rates are local only: counted from this
 *     server's own audit log (runbook_step entries). Nothing is sent
 *     anywhere; there is no telemetry. The registry's "rating" field is the
 *     hub's published rating, null until there is one.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import type { AuditEntry } from './audit-log';
import { parseRunbook, formatParseErrors, runbooksDir, RUNBOOK_ID_PATTERN, RUNBOOK_LIMITS, type Runbook } from './runbooks';

const NL = String.fromCharCode(10);
const GITHUB_LOGIN = new RegExp('^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$');
const SHA256 = new RegExp('^[0-9a-f]{64}$');
const SEMVER = new RegExp('^(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)$');
const FILE_NAME = new RegExp('^[a-z0-9][a-z0-9-]{0,47}[.]md$');

export const HubEntrySchema = z
  .object({
    name: z.string().regex(RUNBOOK_ID_PATTERN, 'a runbook id: a-z, 0-9 and -'),
    title: z.string().min(1).max(120),
    description: z.string().min(1).max(300),
    author: z.string().regex(GITHUB_LOGIN, 'a GitHub login'),
    version: z.string().regex(SEMVER, 'an exact version such as 1.0.0'),
    /** The runbook file, beside registry.json. */
    file: z.string().regex(FILE_NAME, 'a file name such as nginx-502.md'),
    sha256: z.string().regex(SHA256, 'the hex sha256 of the file'),
    /** The hub's published rating, 0 to 5; null until there is one. */
    rating: z.number().min(0).max(5).nullable(),
    /** A Vigyl maintainer read every step. Unreviewed entries need --unreviewed. */
    reviewed: z.boolean(),
    reviewed_by: z.string().regex(GITHUB_LOGIN).optional(),
    tags: z.array(z.string().min(1).max(30)).max(10).default([]),
  })
  .strict()
  .refine((entry) => entry.reviewed || entry.reviewed_by === undefined, {
    error: 'reviewed_by is set only on a reviewed entry',
    path: ['reviewed_by'],
  });

export const HubRegistrySchema = z
  .object({ version: z.literal(1), runbooks: z.array(HubEntrySchema) })
  .strict()
  .refine((registry) => new Set(registry.runbooks.map((r) => r.name)).size === registry.runbooks.length, {
    error: 'runbook names must be unique',
    path: ['runbooks'],
  });

export type HubEntry = z.infer<typeof HubEntrySchema>;
export type HubRegistry = z.infer<typeof HubRegistrySchema>;

export class HubError extends Error {
  constructor(
    readonly code: 'invalid_registry' | 'unknown_runbook' | 'checksum_mismatch' | 'invalid_runbook' | 'unreviewed' | 'exists',
    message: string,
  ) {
    super(message);
    this.name = 'HubError';
  }
}

export function parseHubRegistry(raw: unknown, source = 'the runbook hub registry'): HubRegistry {
  const result = HubRegistrySchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new HubError('invalid_registry', `${source} is not valid: ${problems.join('; ')}`);
  }
  return result.data;
}

export function loadHubRegistry(file: string): HubRegistry {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    throw new HubError('invalid_registry', `Cannot read the runbook hub registry at ${file}.`);
  }
  return parseHubRegistry(raw, file);
}

export function findHubRunbook(registry: HubRegistry, name: string): HubEntry {
  const entry = registry.runbooks.find((candidate) => candidate.name === name);
  if (!entry) throw new HubError('unknown_runbook', `No runbook called "${name}" in the hub.`);
  return entry;
}

export function searchHub(registry: HubRegistry, query: string): HubEntry[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [...registry.runbooks];
  return registry.runbooks.filter(
    (entry) =>
      entry.name.includes(q) ||
      entry.title.toLowerCase().includes(q) ||
      entry.description.toLowerCase().includes(q) ||
      entry.tags.some((tag) => tag.toLowerCase().includes(q)),
  );
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Read an entry's file from beside the registry, check its sha256 FIRST, then
 * parse it strictly and check its id. Throws HubError.
 */
export function readHubRunbook(registryFile: string, entry: HubEntry): { text: string; runbook: Runbook } {
  const file = path.join(path.dirname(registryFile), entry.file);
  let bytes: Buffer;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > RUNBOOK_LIMITS.fileBytes) throw new Error('not a small regular file');
    bytes = fs.readFileSync(file);
  } catch {
    throw new HubError('invalid_runbook', `${entry.name}: cannot read ${entry.file} beside the registry.`);
  }
  const actual = sha256Hex(bytes);
  if (actual !== entry.sha256) {
    throw new HubError('checksum_mismatch', `${entry.name}: the file's sha256 does not match the registry. Nothing was installed.`);
  }
  const text = bytes.toString('utf-8');
  const parsed = parseRunbook(text, file);
  if (!parsed.ok) throw new HubError('invalid_runbook', `${entry.name} is not a valid runbook: ${formatParseErrors(parsed.errors)}`);
  if (parsed.runbook.id !== entry.name) {
    throw new HubError('invalid_runbook', `${entry.name}: the file's id is "${parsed.runbook.id}", not the registry's name.`);
  }
  return { text, runbook: parsed.runbook };
}

export const UNREVIEWED_BANNER = 'WARNING: UNREVIEWED COMMUNITY RUNBOOK.';

/**
 * The file as installed: the original, with provenance (and, for an
 * unreviewed one, a warning banner) as Markdown lines after the front matter,
 * where the parser treats them as prose.
 */
export function installedRunbookText(text: string, entry: HubEntry): string {
  const lines = text.split(NL);
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() === '---') {
      close = i;
      break;
    }
  }
  const banner = [
    '',
    `> Installed from the Vigyl runbook hub: ${entry.name} ${entry.version} by ${entry.author} (sha256 ${entry.sha256.slice(0, 12)}...).`,
    ...(entry.reviewed
      ? [`> Reviewed${entry.reviewed_by === undefined ? '' : ' by ' + entry.reviewed_by}.`]
      : [
          `> ${UNREVIEWED_BANNER} Nobody at Vigyl has read these steps.`,
          '> Read every step before running it. Write and destructive steps still ask a person first.',
        ]),
    '',
  ];
  return [...lines.slice(0, close + 1), ...banner, ...lines.slice(close + 1)].join(NL);
}

export interface HubInstallOptions {
  workspaceRoot: string;
  unreviewed?: boolean;
  force?: boolean;
}

/** Write the checked runbook into .vigyl/runbooks/<name>.md (0600). */
export function installHubRunbook(registryFile: string, entry: HubEntry, options: HubInstallOptions): string {
  if (!entry.reviewed && options.unreviewed !== true) {
    throw new HubError('unreviewed', `${entry.name} has not been reviewed. Install it anyway with --unreviewed (it gets a warning banner).`);
  }
  const { text } = readHubRunbook(registryFile, entry);
  const out = installedRunbookText(text, entry);
  const check = parseRunbook(out);
  if (!check.ok) throw new HubError('invalid_runbook', `${entry.name}: ${formatParseErrors(check.errors)}`);
  const dir = runbooksDir(options.workspaceRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, entry.name + '.md');
  if (fs.existsSync(target) && options.force !== true) {
    throw new HubError('exists', `${target} already exists. Use --force to replace it.`);
  }
  const temp = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, out, { encoding: 'utf-8', mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, target);
  return target;
}

// ---------------------------------------------------------------------------
// Local stats, from this server's audit log only
// ---------------------------------------------------------------------------

export interface LocalRunbookStats {
  /** Runs started (step 1 entries). */
  runs: number;
  /** Runs whose last step finished ok. */
  succeeded: number;
  lastRunAt?: string;
}

/**
 * Count runs per runbook from runbook_step audit entries. A run starts with
 * its step 1; it succeeded when its last step (from `stepCounts`) was ok.
 */
export function localRunbookStats(
  entries: readonly AuditEntry[],
  stepCounts: ReadonlyMap<string, number>,
): Map<string, LocalRunbookStats> {
  const out = new Map<string, LocalRunbookStats>();
  for (const entry of entries) {
    if (entry.type !== 'runbook_step') continue;
    const id = entry.detail['runbook'];
    const step = entry.detail['step'];
    const status = entry.detail['status'];
    if (typeof id !== 'string' || typeof step !== 'number') continue;
    const stats = out.get(id) ?? { runs: 0, succeeded: 0 };
    if (step === 1 && status !== 'pending') {
      stats.runs += 1;
      stats.lastRunAt = entry.at;
    }
    if (status === 'ok' && stepCounts.get(id) === step) stats.succeeded += 1;
    out.set(id, stats);
  }
  return out;
}

export function formatLocalStats(stats: LocalRunbookStats | undefined): string {
  if (stats === undefined || stats.runs === 0) return 'not run here yet';
  const rate = Math.round((100 * Math.min(stats.succeeded, stats.runs)) / stats.runs);
  return `${stats.runs} run${stats.runs === 1 ? '' : 's'} here, ${rate}% finished ok (local only)`;
}
