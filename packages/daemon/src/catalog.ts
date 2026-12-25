/**
 * Service catalog (Month 13, feature 25): what runs, who owns it, how much it
 * matters and what depends on what, in <workspace>/.vigyl/catalog.json.
 *
 * JSON rather than YAML for the same reason as agents: no YAML parser is a
 * dependency of the daemon. The file is validated with zod; a dependency on a
 * service the catalog does not list, and a dependency cycle, are reported as
 * problems rather than refusing the whole file, because the rest of it is
 * still right and triage needs it. Every walk of the graph keeps a visited
 * set, so a cycle can never loop.
 */
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod/v4';
import { ServiceTestSchema } from './safe-config';

const NL = String.fromCharCode(10);

export const CATALOG_FILE = 'catalog.json';
export const CATALOG_LIMITS = { fileBytes: 256 * 1024, services: 500, depends: 50, depth: 25 } as const;

export const CATALOG_SERVICE_NAME_PATTERN = new RegExp('^[a-z0-9][a-z0-9._-]{0,63}$');
const RUNBOOK_ID = new RegExp('^[a-z0-9][a-z0-9-]{0,47}$');
const HINT_KEY = new RegExp('^[a-z][a-z0-9_]{0,39}$');

export const CatalogServiceSchema = z
  .object({
    name: z.string().regex(CATALOG_SERVICE_NAME_PATTERN, 'name must be 1 to 64 of a-z, 0-9, ., _ and -'),
    owner: z.string().min(1).max(100).optional(),
    /** 1 is the most important (customer-facing, revenue), 4 the least. */
    tier: z.number().int().min(1).max(4),
    description: z.string().max(300).optional(),
    depends_on: z.array(z.string().regex(CATALOG_SERVICE_NAME_PATTERN)).max(CATALOG_LIMITS.depends).default([]),
    runbooks: z.array(z.string().regex(RUNBOOK_ID, 'a runbook id')).max(50).default([]),
    dashboards: z.array(z.string().url().max(500)).max(20).default([]),
    /** Part 3 feature 152: where the service's code lives in the repo, as CODEOWNERS-style globs ("services/api/", "src/billing/**"). */
    paths: z.array(z.string().min(1).max(200)).max(50).optional(),
    /** Hints for MCP tools, for example {"k8s_deployment": "api", "k8s_namespace": "prod"}. */
    mcp: z
      .record(z.string().regex(HINT_KEY, 'hint names are a-z, 0-9 and _'), z.string().min(1).max(200))
      .default({}),
    /** Part 3 feature 156: how to test a fix in a copy (clone-test.ts). */
    test: ServiceTestSchema.optional(),
  })
  .strict();

export const CatalogFileSchema = z
  .object({
    services: z.array(CatalogServiceSchema).max(CATALOG_LIMITS.services),
  })
  .strict();

export type CatalogService = z.infer<typeof CatalogServiceSchema>;

export interface Catalog {
  services: Map<string, CatalogService>;
}

export interface CatalogProblem {
  kind: 'unknown_dependency' | 'cycle' | 'self_dependency' | 'unknown_runbook';
  service: string;
  message: string;
}

export type CatalogLoadResult =
  | { ok: true; catalog: Catalog; problems: CatalogProblem[] }
  | { ok: false; reason: string; missing?: boolean };

export function catalogPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', CATALOG_FILE);
}

function zodReason(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join('.') : 'file';
      if (issue.code === 'unrecognized_keys') return where + ': unknown key ' + issue.keys.map((k) => '"' + k + '"').join(', ');
      return where + ': ' + issue.message;
    })
    .join('; ');
}

/** Validate a parsed catalog. Pure; `knownRunbooks` adds a check of runbook ids when given. */
export function buildCatalog(raw: unknown, knownRunbooks?: ReadonlySet<string>): CatalogLoadResult {
  const parsed = CatalogFileSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: zodReason(parsed.error) };
  const services = new Map<string, CatalogService>();
  for (const service of parsed.data.services) {
    if (services.has(service.name)) return { ok: false, reason: 'service "' + service.name + '" is listed twice' };
    services.set(service.name, service);
  }
  const catalog: Catalog = { services };
  const problems: CatalogProblem[] = [];
  for (const service of services.values()) {
    for (const dep of service.depends_on) {
      if (dep === service.name) {
        problems.push({ kind: 'self_dependency', service: service.name, message: service.name + ' depends on itself' });
      } else if (!services.has(dep)) {
        problems.push({ kind: 'unknown_dependency', service: service.name, message: service.name + ' depends on "' + dep + '", which is not in the catalog' });
      }
    }
    if (knownRunbooks !== undefined) {
      for (const id of service.runbooks) {
        if (!knownRunbooks.has(id)) {
          problems.push({ kind: 'unknown_runbook', service: service.name, message: service.name + ' lists runbook "' + id + '", which does not exist' });
        }
      }
    }
  }
  for (const cycle of findCycles(catalog)) {
    problems.push({ kind: 'cycle', service: cycle[0] ?? '', message: 'dependency cycle: ' + cycle.join(' -> ') });
  }
  return { ok: true, catalog, problems };
}

/** Read <workspace>/.vigyl/catalog.json. A missing file is `missing: true`, not an error to shout about. */
export function loadCatalog(workspaceRoot: string, knownRunbooks?: ReadonlySet<string>): CatalogLoadResult {
  const file = catalogPath(workspaceRoot);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { ok: false, reason: 'no catalog: create ' + file + ' (docs/CATALOG.md)', missing: true };
  }
  if (!stat.isFile()) return { ok: false, reason: file + ' is not a regular file' };
  if (stat.size > CATALOG_LIMITS.fileBytes) return { ok: false, reason: file + ' is larger than ' + CATALOG_LIMITS.fileBytes + ' bytes' };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    return { ok: false, reason: file + ' is not valid JSON: ' + (err instanceof Error ? err.message : String(err)) };
  }
  return buildCatalog(raw, knownRunbooks);
}

/**
 * Every distinct cycle, each as the path that closes it (a -> b -> a).
 * Iterative colouring DFS: white, on the current path, finished.
 */
export function findCycles(catalog: Catalog): string[][] {
  const state = new Map<string, 1 | 2>();
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const names = [...catalog.services.keys()].sort();
  for (const root of names) {
    if (state.has(root)) continue;
    const stack: Array<{ name: string; next: number }> = [{ name: root, next: 0 }];
    const onPath: string[] = [root];
    state.set(root, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { name: string; next: number };
      const deps = catalog.services.get(top.name)?.depends_on ?? [];
      if (top.next >= deps.length) {
        state.set(top.name, 2);
        stack.pop();
        onPath.pop();
        continue;
      }
      const dep = deps[top.next] as string;
      top.next += 1;
      if (!catalog.services.has(dep) || dep === top.name) continue;
      const mark = state.get(dep);
      if (mark === 1) {
        const from = onPath.indexOf(dep);
        const cycle = [...onPath.slice(from), dep];
        const key = [...cycle.slice(0, -1)].sort().join(',');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (mark === undefined) {
        state.set(dep, 1);
        stack.push({ name: dep, next: 0 });
        onPath.push(dep);
      }
    }
  }
  return cycles;
}

export interface ImpactEntry {
  name: string;
  /** 1 means it depends on the service directly. */
  depth: number;
  /** The service it reaches this one through. */
  via: string;
  tier: number;
}

/** What depends on `name`, directly or through others, nearest first. */
export function impact(catalog: Catalog, name: string): ImpactEntry[] {
  const dependents = new Map<string, string[]>();
  for (const service of catalog.services.values()) {
    for (const dep of service.depends_on) {
      const list = dependents.get(dep) ?? [];
      list.push(service.name);
      dependents.set(dep, list);
    }
  }
  const out: ImpactEntry[] = [];
  const visited = new Set<string>([name]);
  let frontier = [name];
  for (let depth = 1; frontier.length > 0 && depth <= CATALOG_LIMITS.depth; depth += 1) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const dependent of (dependents.get(current) ?? []).slice().sort()) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        next.push(dependent);
        out.push({ name: dependent, depth, via: current, tier: catalog.services.get(dependent)?.tier ?? 4 });
      }
    }
    frontier = next;
  }
  return out;
}

function label(service: CatalogService | undefined, name: string): string {
  if (service === undefined) return name + ' (not in the catalog)';
  return name + ' (tier ' + service.tier + (service.owner === undefined ? '' : ', ' + service.owner) + ')';
}

/**
 * The dependency tree in plain ASCII, from every service nothing depends on.
 * A service already drawn is not expanded again, and a cycle is marked.
 */
export function renderGraph(catalog: Catalog): string {
  const dependedOn = new Set<string>();
  for (const service of catalog.services.values()) for (const dep of service.depends_on) if (dep !== service.name) dependedOn.add(dep);
  const names = [...catalog.services.keys()].sort();
  const roots = names.filter((name) => !dependedOn.has(name));
  const drawn = new Set<string>();
  const lines: string[] = [];

  const walk = (name: string, prefix: string, isLast: boolean, pathSoFar: string[], top: boolean): void => {
    const service = catalog.services.get(name);
    const branch = top ? '' : isLast ? '`-- ' : '|-- ';
    if (pathSoFar.includes(name)) {
      lines.push(prefix + branch + name + '  (cycle)');
      return;
    }
    if (drawn.has(name) && (service?.depends_on.length ?? 0) > 0) {
      lines.push(prefix + branch + label(service, name) + '  (see above)');
      return;
    }
    lines.push(prefix + branch + label(service, name));
    drawn.add(name);
    if (service === undefined || pathSoFar.length >= CATALOG_LIMITS.depth) return;
    const deps = service.depends_on.filter((dep) => dep !== name);
    const childPrefix = top ? '' : prefix + (isLast ? '    ' : '|   ');
    deps.forEach((dep, i) => walk(dep, childPrefix, i === deps.length - 1, [...pathSoFar, name], false));
  };

  for (const root of roots) walk(root, '', true, [], true);
  // Services only reachable inside a cycle have no root; draw them too.
  for (const name of names) if (!drawn.has(name)) walk(name, '', true, [], true);
  return lines.join(NL);
}

/** The catalog entry, or undefined. */
export function findService(catalog: Catalog, name: string): CatalogService | undefined {
  return catalog.services.get(name);
}
