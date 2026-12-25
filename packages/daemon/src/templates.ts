/**
 * One-click templates (part 2, feature 104): ready setups for common stacks.
 *
 * A template is data (packages/cli/templates/<name>/template.json plus its
 * runbooks/*.md): catalog entries, health probes, 2-4 runbooks with risk tags
 * and suggested alerts. Applying one:
 *
 *   - plans first: every file it would write, and whether it creates,
 *     updates (adds to) or replaces it. `--dry-run` stops there, and nothing
 *     is written without a typed yes either way;
 *   - never overwrites: a catalog service, a health probe or a runbook that
 *     already exists is a conflict, and the whole apply is refused unless
 *     --force (which replaces only those entries, never anything else);
 *   - flags what it could not know: a probe URL nobody confirmed is written
 *     with the template's default and listed as "check this";
 *   - suggests alerts, never sets them: they go into a notes file
 *     (.vigyl/templates/<name>.md) with the probes to check.
 *
 * Health probes go into monitor.services of vigyl.config.json, edited as raw
 * JSON (no defaults written), keeping the file's mode. No config file: the
 * probes are only listed, never a new config created (it would hold keys).
 */
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { CatalogServiceSchema, buildCatalog, catalogPath, type CatalogService } from './catalog';
import { formatParseErrors, parseRunbook, runbooksDir, RUNBOOK_ID_PATTERN, type Runbook } from './runbooks';

const NL = String.fromCharCode(10);
const TEMPLATE_NAME = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');

const ProbeSchema = z
  .object({
    name: z.string().min(1).max(64),
    /** The default; the person is asked for the real one (or it is flagged). */
    url: z.string().url().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    host: z.string().min(1).max(253).optional(),
    /** What to ask: "the URL of the WordPress home page". */
    ask: z.string().min(1).max(120),
  })
  .strict()
  .refine((probe) => (probe.url === undefined) !== (probe.port === undefined), { error: 'a probe has a url or a port, not both' });

const AlertSchema = z.object({ title: z.string().min(1).max(120), detail: z.string().min(1).max(400) }).strict();

export const TemplateSchema = z
  .object({
    name: z.string().regex(TEMPLATE_NAME, 'a template name: a-z, 0-9 and -'),
    title: z.string().min(1).max(80),
    description: z.string().min(1).max(300),
    catalog: z.array(CatalogServiceSchema).min(1).max(20),
    health: z.array(ProbeSchema).min(1).max(10),
    runbooks: z.array(z.string().regex(RUNBOOK_ID_PATTERN)).min(2).max(4),
    alerts: z.array(AlertSchema).min(1).max(10),
  })
  .strict();

export type TemplateProbe = z.infer<typeof ProbeSchema>;
export type TemplateData = z.infer<typeof TemplateSchema>;

export interface LoadedTemplate {
  data: TemplateData;
  /** Runbook id -> parsed runbook and its text. */
  runbooks: Map<string, { text: string; runbook: Runbook }>;
  dir: string;
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

function zodProblems(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

/**
 * Read and check one template folder: the JSON validates, every runbook it
 * names exists, parses strictly and has the id of its file name, every
 * catalog runbook reference is one of them, and the catalog has no problems.
 */
export function loadTemplate(dir: string): LoadedTemplate {
  const file = path.join(dir, 'template.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new TemplateError(`${file} cannot be read as JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = TemplateSchema.safeParse(raw);
  if (!parsed.success) throw new TemplateError(`${file} is not a valid template: ${zodProblems(parsed.error)}`);
  const data = parsed.data;
  if (path.basename(dir) !== data.name) throw new TemplateError(`${file}: the name "${data.name}" is not its folder's name`);

  const runbooks = new Map<string, { text: string; runbook: Runbook }>();
  for (const id of data.runbooks) {
    const runbookFile = path.join(dir, 'runbooks', id + '.md');
    let text: string;
    try {
      text = fs.readFileSync(runbookFile, 'utf-8');
    } catch {
      throw new TemplateError(`${data.name}: runbook ${id} has no file at ${runbookFile}`);
    }
    const result = parseRunbook(text, runbookFile);
    if (!result.ok) throw new TemplateError(`${data.name}: ${runbookFile} is not a valid runbook: ${formatParseErrors(result.errors)}`);
    if (result.runbook.id !== id) throw new TemplateError(`${data.name}: ${runbookFile} has id "${result.runbook.id}"`);
    runbooks.set(id, { text, runbook: result.runbook });
  }
  const catalog = buildCatalog({ services: data.catalog }, new Set(data.runbooks));
  if (!catalog.ok) throw new TemplateError(`${data.name}: the catalog is not valid: ${catalog.reason}`);
  if (catalog.problems.length > 0) throw new TemplateError(`${data.name}: ${catalog.problems.map((p) => p.message).join('; ')}`);
  return { data, runbooks, dir };
}

/** Every template folder under `root`, by name. A broken one throws: they ship with the CLI and are tested. */
export function loadTemplates(root: string): Map<string, LoadedTemplate> {
  const out = new Map<string, LoadedTemplate>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(root).filter((name) => TEMPLATE_NAME.test(name)).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (!fs.existsSync(path.join(root, name, 'template.json'))) continue;
    out.set(name, loadTemplate(path.join(root, name)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export type WriteAction = 'create' | 'update' | 'replace';

export interface PlannedWrite {
  path: string;
  action: WriteAction;
  /** One line per thing it adds or replaces. */
  details: string[];
  content: string;
  /** File mode for a new file. */
  mode: number;
}

export interface TemplatePlan {
  template: string;
  writes: PlannedWrite[];
  /** Things that exist already; the apply is refused unless --force. */
  conflicts: string[];
  /** Things a person should check (unconfirmed URLs, no config file). */
  flagged: string[];
}

export interface PlanOptions {
  workspaceRoot: string;
  /** vigyl.config.json; probes are skipped (and flagged) when it does not exist. */
  configFile: string;
  /** Probe name -> confirmed URL. Probes not here keep the default and are flagged. */
  urls?: Readonly<Record<string, string>>;
  force?: boolean;
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TemplateError(`${file} must contain a JSON object`);
  return raw as Record<string, unknown>;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Work out every write. Reads files; writes nothing. */
export function planTemplate(template: LoadedTemplate, options: PlanOptions): TemplatePlan {
  const { data } = template;
  const writes: PlannedWrite[] = [];
  const conflicts: string[] = [];
  const flagged: string[] = [];
  const force = options.force === true;

  // Catalog: add services; one of the same name is a conflict.
  const catalogFile = catalogPath(options.workspaceRoot);
  const existingCatalog = readJsonObject(catalogFile);
  const existingServices = Array.isArray(existingCatalog?.['services']) ? (existingCatalog?.['services'] as Array<Record<string, unknown>>) : [];
  const catalogDetails: string[] = [];
  let services = [...existingServices];
  for (const service of data.catalog) {
    const at = services.findIndex((candidate) => candidate['name'] === service.name);
    if (at !== -1) {
      conflicts.push(`catalog service "${service.name}" already exists in ${catalogFile}`);
      if (force) {
        services = services.map((candidate, index) => (index === at ? (service as unknown as Record<string, unknown>) : candidate));
        catalogDetails.push(`replace service ${service.name}`);
      }
      continue;
    }
    services.push(service as unknown as Record<string, unknown>);
    catalogDetails.push(`add service ${service.name} (tier ${service.tier})`);
  }
  if (catalogDetails.length > 0) {
    const merged = { ...(existingCatalog ?? {}), services };
    const check = buildCatalog(merged);
    if (!check.ok) throw new TemplateError(`the merged catalog would not be valid: ${check.reason}`);
    writes.push({
      path: catalogFile,
      action: existingCatalog === undefined ? 'create' : catalogDetails.some((d) => d.startsWith('replace')) ? 'replace' : 'update',
      details: catalogDetails,
      content: JSON.stringify(merged, null, 2) + NL,
      mode: 0o600,
    });
  }

  // Runbooks: one file each; an existing file is a conflict.
  for (const id of data.runbooks) {
    const entry = template.runbooks.get(id);
    if (entry === undefined) continue;
    const target = path.join(runbooksDir(options.workspaceRoot), id + '.md');
    const exists = fs.existsSync(target);
    if (exists) conflicts.push(`runbook ${target} already exists`);
    if (exists && !force) continue;
    const tags = entry.runbook.steps.map((step) => step.tag);
    writes.push({
      path: target,
      action: exists ? 'replace' : 'create',
      details: [`${entry.runbook.title}: ${entry.runbook.steps.length} steps (${['read', 'write', 'destructive'].map((t) => tags.filter((x) => x === t).length + ' ' + t).join(', ')})`],
      content: entry.text,
      mode: 0o600,
    });
  }

  // Health probes: monitor.services in the config, by name.
  const config = readJsonObject(options.configFile);
  const probeLines: string[] = [];
  for (const probe of data.health) {
    const confirmed = options.urls?.[probe.name];
    if (confirmed !== undefined && !isHttpUrl(confirmed)) throw new TemplateError(`the URL for ${probe.name} is not an http(s) URL`);
    if (probe.url !== undefined && confirmed === undefined) flagged.push(`probe ${probe.name}: ${probe.url} is the template's default; check it is ${probe.ask}`);
    if (probe.port !== undefined) flagged.push(`probe ${probe.name}: port ${probe.port} on ${probe.host ?? '127.0.0.1'} is the template's default; check it is ${probe.ask}`);
    probeLines.push(probe.name + ': ' + (confirmed ?? probe.url ?? `${probe.host ?? '127.0.0.1'}:${String(probe.port)}`));
  }
  if (config === undefined) {
    flagged.push(`no ${options.configFile}: add these probes to monitor.services yourself (vigyl init first): ${probeLines.join('; ')}`);
  } else {
    const monitor = typeof config['monitor'] === 'object' && config['monitor'] !== null && !Array.isArray(config['monitor'])
      ? (config['monitor'] as Record<string, unknown>)
      : {};
    let list = Array.isArray(monitor['services']) ? [...(monitor['services'] as Array<Record<string, unknown>>)] : [];
    const details: string[] = [];
    for (const probe of data.health) {
      const url = options.urls?.[probe.name] ?? probe.url;
      const service: Record<string, unknown> = url !== undefined
        ? { name: probe.name, url }
        : { name: probe.name, port: probe.port, ...(probe.host === undefined ? {} : { host: probe.host }) };
      const at = list.findIndex((candidate) => candidate['name'] === probe.name);
      if (at !== -1) {
        conflicts.push(`health probe "${probe.name}" already exists in monitor.services`);
        if (!force) continue;
        list = list.map((candidate, index) => (index === at ? service : candidate));
        details.push(`replace probe ${probe.name} -> ${url ?? String(probe.port)}`);
        continue;
      }
      list.push(service);
      details.push(`add probe ${probe.name} -> ${url ?? `${probe.host ?? '127.0.0.1'}:${String(probe.port)}`}`);
    }
    if (details.length > 0) {
      const next = { ...config, monitor: { ...monitor, services: list } };
      writes.push({
        path: options.configFile,
        action: details.some((d) => d.startsWith('replace')) ? 'replace' : 'update',
        details,
        content: JSON.stringify(next, null, 2) + NL,
        mode: 0o600,
      });
    }
  }

  // The notes: suggested alerts and what to check.
  const notes = path.join(options.workspaceRoot, '.vigyl', 'templates', data.name + '.md');
  const notesExists = fs.existsSync(notes);
  if (notesExists) conflicts.push(`notes ${notes} already exist`);
  if (!notesExists || force) {
    writes.push({
      path: notes,
      action: notesExists ? 'replace' : 'create',
      details: [`${data.alerts.length} suggested alerts and what to check (nothing in it is applied)`],
      content: renderNotes(data, probeLines, flagged),
      mode: 0o600,
    });
  }

  return { template: data.name, writes, conflicts, flagged };
}

function renderNotes(data: TemplateData, probes: readonly string[], flagged: readonly string[]): string {
  return [
    `# ${data.title}: applied by vigyl template apply ${data.name}`,
    '',
    data.description,
    '',
    '## Health probes',
    '',
    ...probes.map((line) => '- ' + line),
    '',
    '## Check these',
    '',
    ...(flagged.length === 0 ? ['- nothing flagged'] : flagged.map((line) => '- ' + line)),
    '',
    '## Suggested alerts (not set up: add the ones you want)',
    '',
    ...data.alerts.map((alert) => `- **${alert.title}**: ${alert.detail}`),
    '',
    '## Runbooks',
    '',
    ...data.runbooks.map((id) => `- ${id} (vigyl runbook run ${id} --dry-run)`),
    '',
  ].join(NL);
}

export function formatTemplatePlan(plan: TemplatePlan): string {
  const lines = [`Template ${plan.template}: ${plan.writes.length} file${plan.writes.length === 1 ? '' : 's'} to write`];
  for (const write of plan.writes) {
    lines.push(`  ${write.action.padEnd(7)} ${write.path}`);
    for (const detail of write.details) lines.push('            ' + detail);
  }
  if (plan.conflicts.length > 0) {
    lines.push('', 'Already there (nothing is overwritten without --force):');
    for (const conflict of plan.conflicts) lines.push('  ! ' + conflict);
  }
  if (plan.flagged.length > 0) {
    lines.push('', 'Check these:');
    for (const flag of plan.flagged) lines.push('  ? ' + flag);
  }
  return lines.join(NL);
}

/** Write every planned file, atomically. Refuses a plan with conflicts unless it was made with --force. */
export function applyPlan(plan: TemplatePlan, options: { force?: boolean } = {}): string[] {
  if (plan.conflicts.length > 0 && options.force !== true) {
    throw new TemplateError('Some of this template is already set up; nothing was written. Use --force to replace those entries.');
  }
  const written: string[] = [];
  for (const write of plan.writes) {
    const dir = path.dirname(write.path);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mode = fs.existsSync(write.path) ? fs.statSync(write.path).mode & 0o777 : write.mode;
    const temp = write.path + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, write.content, { encoding: 'utf-8', mode });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, write.path);
    written.push(write.path);
  }
  return written;
}

export type { CatalogService };
