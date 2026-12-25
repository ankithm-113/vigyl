/**
 * Part 3 feature 182: packaged agents for the marketplace.
 *
 * A package is one JSON file: a custom agent definition (custom-agents.ts),
 * the plugins it needs (by registry name), its runbooks, one permission
 * manifest covering all of it, listing metadata, a declared revenue split,
 * and Vigyl's review record. Install rules, each enforced here:
 *
 *   - Nothing unreviewed installs. The review record must be 'approved' and
 *     its digest must be the package's own (every field but the review), so
 *     a package changed after review is refused.
 *   - Its plugins go through the existing plugin path first: each must be
 *     installed with its permission manifest approved by a typed yes
 *     (`vigyl plugin install`), and that approved manifest must fit inside
 *     the package's manifest. This module never installs a plugin.
 *   - The agent may only name tools the package manifest declares.
 *   - The package manifest itself is shown and needs its own typed yes
 *     (the CLI asks; installAgentPackage takes the answer as `approved`).
 *
 * Installed packages are recorded in .vigyl/agent-packages.json (0600) with
 * the digest of the agent file written. packagedAgentProblem() refuses to
 * run a packaged agent whose file no longer matches, so an edited packaged
 * agent does not run as if it were the reviewed one.
 *
 * Money: the revenue split is declared and shown; payouts are recorded by
 * the billing server and paid by hand. Nothing here charges or pays.
 */
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { canonicalJson } from './audit-log';
import { AGENT_NAME_PATTERN, AgentFileSchema, agentFilePath, agentsDir } from './custom-agents';
import { PluginPermissionsSchema, describePermissions, permissionsWithin, type PluginPermissions } from './plugin-permissions';
import { approvedPermissions, findPluginServer, isPluginName } from './plugins';
import { runbooksDir } from './runbooks';

export const AGENT_PACKAGES_FILENAME = 'agent-packages.json';
const NL = String.fromCharCode(10);
const SEMVER = new RegExp('^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$');
const RUNBOOK_FILE = new RegExp('^[a-z0-9][a-z0-9-]{0,59}[.]md$');
const DIGEST = new RegExp('^[0-9a-f]{64}$');

export const AgentPackageSchema = z
  .object({
    name: z.string().regex(AGENT_NAME_PATTERN),
    version: z.string().regex(SEMVER),
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    author: z.string().trim().min(1).max(80),
    category: z.string().regex(new RegExp('^[a-z][a-z0-9-]{0,29}$')),
    tags: z.array(z.string().regex(new RegExp('^[a-z0-9][a-z0-9-]{0,29}$'))).max(10).default([]),
    agent: AgentFileSchema,
    plugins: z.array(z.string().refine(isPluginName, 'a plugin name')).max(20).default([]),
    runbooks: z
      .array(z.object({ file: z.string().regex(RUNBOOK_FILE), content: z.string().min(1).max(64 * 1024) }).strict())
      .max(20)
      .default([]),
    /** Everything the agent, its plugins and runbooks may do, approved once on install. */
    permissions: PluginPermissionsSchema,
    /** Declared split of each sale. Paid out by hand from the billing server's report. */
    revenue: z
      .object({
        price_cents: z.number().int().min(0).max(1_000_000),
        currency: z.string().regex(new RegExp('^[a-z]{3}$')).default('usd'),
        author_share: z.number().min(0).max(1),
      })
      .strict(),
    review: z
      .object({
        status: z.enum(['approved', 'rejected', 'pending']),
        reviewer: z.string().trim().min(1).max(80),
        reviewed_at: z.string().min(1).max(40),
        digest: z.string().regex(DIGEST),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((pkg) => pkg.agent.name === pkg.name, { message: 'the agent inside must have the package name', path: ['agent', 'name'] });

export type AgentPackage = z.infer<typeof AgentPackageSchema>;

export class AgentPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentPackageError';
  }
}

export function parseAgentPackage(raw: unknown): AgentPackage {
  const parsed = AgentPackageSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AgentPackageError('Not a valid agent package: ' + (issue === undefined ? 'invalid' : issue.path.join('.') + ': ' + issue.message));
  }
  return parsed.data;
}

/** What the reviewer signs off: every field except the review itself. */
export function packageDigest(pkg: AgentPackage): string {
  const rest: Record<string, unknown> = { ...pkg };
  delete rest['review'];
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** Undefined when reviewed and unchanged since; otherwise why not. */
export function reviewProblem(pkg: AgentPackage): string | undefined {
  if (pkg.review === undefined) return pkg.name + ' has not been reviewed. Only reviewed packages install.';
  if (pkg.review.status !== 'approved') return pkg.name + "'s review is " + pkg.review.status + ', not approved.';
  if (pkg.review.digest !== packageDigest(pkg)) return pkg.name + ' changed after it was reviewed (its digest does not match the review).';
  return undefined;
}

function agentFileText(pkg: AgentPackage): string {
  return JSON.stringify(pkg.agent, null, 2) + NL;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface InstalledRecord {
  name: string;
  version: string;
  package_digest: string;
  agent_digest: string;
  runbooks: string[];
  permissions: PluginPermissions;
  installed_at: string;
}

const InstalledFileSchema = z.object({
  version: z.literal(1),
  packages: z.array(z.object({
    name: z.string().regex(AGENT_NAME_PATTERN),
    version: z.string().regex(SEMVER),
    package_digest: z.string().regex(DIGEST),
    agent_digest: z.string().regex(DIGEST),
    runbooks: z.array(z.string().regex(RUNBOOK_FILE)),
    permissions: PluginPermissionsSchema,
    installed_at: z.string(),
  }).strict()),
}).strict();

function recordsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', AGENT_PACKAGES_FILENAME);
}

export function installedPackages(workspaceRoot: string): InstalledRecord[] {
  try {
    const parsed = InstalledFileSchema.safeParse(JSON.parse(fs.readFileSync(recordsPath(workspaceRoot), 'utf8')));
    return parsed.success ? parsed.data.packages : [];
  } catch {
    return [];
  }
}

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // No mode bits on Windows.
  }
}

export interface InstallCheck {
  ok: boolean;
  problems: string[];
  /** The manifest the operator is asked to approve, as lines. */
  manifest: string[];
}

/**
 * Everything that must hold before the operator is even asked: reviewed,
 * its plugins installed with approved manifests inside the package's,
 * the agent's tools declared, and nothing of the same name already there.
 */
export function checkAgentPackage(pkg: AgentPackage, options: { workspaceRoot: string; rawConfig: Record<string, unknown>; upgrade?: boolean }): InstallCheck {
  const problems: string[] = [];
  const review = reviewProblem(pkg);
  if (review !== undefined) problems.push(review);
  for (const plugin of pkg.plugins) {
    let server: Record<string, unknown> | undefined;
    try {
      server = findPluginServer(options.rawConfig, plugin);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    const approved = server === undefined ? undefined : approvedPermissions(server);
    if (server === undefined || approved === undefined) {
      problems.push('Plugin ' + plugin + ' is not installed with approved permissions. Install it first: vigyl plugin install ' + plugin);
      continue;
    }
    const within = permissionsWithin(approved, pkg.permissions);
    if (!within.ok) problems.push('Plugin ' + plugin + ' may do more than the package declares: ' + within.extra.join(', '));
  }
  for (const tool of pkg.agent.tools) {
    if (pkg.permissions.tools[tool] === undefined) problems.push('The agent uses tool ' + tool + ', which the package manifest does not declare.');
  }
  const installed = installedPackages(options.workspaceRoot).some((record) => record.name === pkg.name);
  if (!options.upgrade && (installed || fs.existsSync(agentFilePath(options.workspaceRoot, pkg.name)))) {
    problems.push('An agent called ' + pkg.name + ' is already installed.');
  }
  for (const runbook of pkg.runbooks) {
    const target = path.join(runbooksDir(options.workspaceRoot), runbook.file);
    if (!options.upgrade && fs.existsSync(target)) problems.push('A runbook ' + runbook.file + ' already exists.');
  }
  return { ok: problems.length === 0, problems, manifest: describePermissions(pkg.permissions) };
}

/**
 * Writes the agent file and runbooks and records the install. `approved` is
 * the operator's typed yes to the manifest shown by checkAgentPackage();
 * without it nothing is written.
 */
export function installAgentPackage(pkg: AgentPackage, options: { workspaceRoot: string; rawConfig: Record<string, unknown>; approved: boolean; upgrade?: boolean; now?: () => Date }): InstalledRecord {
  const check = checkAgentPackage(pkg, options);
  if (!check.ok) throw new AgentPackageError(check.problems.join(' '));
  if (options.approved !== true) throw new AgentPackageError('The package manifest was not approved. Nothing was installed.');
  const text = agentFileText(pkg);
  fs.mkdirSync(agentsDir(options.workspaceRoot), { recursive: true, mode: 0o700 });
  writePrivate(agentFilePath(options.workspaceRoot, pkg.name), text);
  for (const runbook of pkg.runbooks) {
    const dir = runbooksDir(options.workspaceRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivate(path.join(dir, runbook.file), runbook.content);
  }
  const record: InstalledRecord = {
    name: pkg.name,
    version: pkg.version,
    package_digest: packageDigest(pkg),
    agent_digest: sha256(text),
    runbooks: pkg.runbooks.map((runbook) => runbook.file),
    permissions: pkg.permissions,
    installed_at: (options.now ?? (() => new Date()))().toISOString(),
  };
  const others = installedPackages(options.workspaceRoot).filter((existing) => existing.name !== pkg.name);
  writePrivate(recordsPath(options.workspaceRoot), JSON.stringify({ version: 1, packages: [...others, record] }, null, 2) + NL);
  return record;
}

/**
 * Undefined for an agent that is not from a package, or a packaged one whose
 * file is the reviewed one; otherwise why it must not run.
 */
export function packagedAgentProblem(workspaceRoot: string, name: string): string | undefined {
  const record = installedPackages(workspaceRoot).find((entry) => entry.name === name);
  if (record === undefined) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(agentFilePath(workspaceRoot, name), 'utf8');
  } catch {
    return 'The packaged agent ' + name + ' is missing its file. Reinstall it.';
  }
  if (sha256(text) !== record.agent_digest) {
    return 'The packaged agent ' + name + ' was changed after install, so it is no longer the reviewed agent and will not run. Reinstall it, or remove it from ' + AGENT_PACKAGES_FILENAME + ' to treat it as your own.';
  }
  return undefined;
}

export function describeAgentPackage(pkg: AgentPackage): string[] {
  const share = Math.round(pkg.revenue.author_share * 100);
  return [
    pkg.title + ' (' + pkg.name + ' ' + pkg.version + ') by ' + pkg.author,
    pkg.description,
    'Category: ' + pkg.category + (pkg.tags.length === 0 ? '' : '; tags: ' + pkg.tags.join(', ')),
    'Plugins: ' + (pkg.plugins.length === 0 ? 'none' : pkg.plugins.join(', ')),
    'Runbooks: ' + (pkg.runbooks.length === 0 ? 'none' : pkg.runbooks.map((runbook) => runbook.file).join(', ')),
    'Price: ' + (pkg.revenue.price_cents === 0 ? 'free' : (pkg.revenue.price_cents / 100).toFixed(2) + ' ' + pkg.revenue.currency.toUpperCase()) +
      '; author share ' + share + '%, Vigyl ' + (100 - share) + '% (paid out by hand)',
    'Review: ' + (pkg.review === undefined ? 'none' : pkg.review.status + ' by ' + pkg.review.reviewer + ' on ' + pkg.review.reviewed_at),
  ];
}
