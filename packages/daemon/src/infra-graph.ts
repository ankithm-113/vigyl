/**
 * Infrastructure knowledge graph (part 3, feature 153).
 *
 * Nodes and edges from what Vigyl already knows:
 *   - the service catalog: services, owners, depends_on, and the catalog's
 *     MCP hints (k8s_deployment + k8s_namespace, host, database / db / redis /
 *     postgres / mysql / mongo, queue / topic / kafka / rabbitmq / sqs, dns /
 *     domain), each becoming a node the service depends on;
 *   - the built-in service map (systemd units, containers, listening ports);
 *   - configured read tools, on demand and cached by the caller: Cloudflare
 *     DNS records (cf_list_dns, for zones named by a dns_zone hint).
 * Every edge carries its evidence: where Vigyl learned it.
 *
 * Direction: an edge from A to B means A needs B. "What breaks if X goes
 * down?" is then everything that reaches X, found by walking the edges
 * backwards, each answer with the path that links it to X.
 */
import type { Catalog } from './catalog';
import type { ServiceGraph } from './service-map';

const NL = String.fromCharCode(10);

export type InfraKind = 'service' | 'host' | 'unit' | 'container' | 'port' | 'database' | 'queue' | 'dns' | 'k8s';

export interface InfraNode {
  id: string;
  kind: InfraKind;
  label: string;
  owner?: string;
  tier?: number;
  healthy?: boolean;
}

export interface InfraEdge {
  /** `from` needs `to`. */
  from: string;
  to: string;
  relation: 'depends_on' | 'runs_as' | 'runs_on' | 'uses' | 'resolves_to' | 'served_by';
  /** Where this came from: "catalog: api.depends_on", "service map", "cloudflare dns". */
  evidence: string;
}

export interface InfraGraph {
  nodes: InfraNode[];
  edges: InfraEdge[];
  notes: string[];
  builtAt: string;
}

export class InfraGraphBuilder {
  private readonly nodes = new Map<string, InfraNode>();
  private readonly edges = new Map<string, InfraEdge>();
  readonly notes: string[] = [];

  node(node: InfraNode): string {
    const existing = this.nodes.get(node.id);
    this.nodes.set(node.id, existing === undefined ? node : { ...existing, ...dropUndefined(node), healthy: combineHealth(existing.healthy, node.healthy) });
    return node.id;
  }

  edge(edge: InfraEdge): void {
    if (edge.from === edge.to) return;
    const key = edge.from + '>' + edge.to + '>' + edge.relation;
    if (!this.edges.has(key)) this.edges.set(key, edge);
  }

  build(now = new Date()): InfraGraph {
    // An edge to a node nobody declared still makes the node, so impact finds it.
    for (const edge of this.edges.values()) {
      for (const id of [edge.from, edge.to]) if (!this.nodes.has(id)) this.nodes.set(id, { id, kind: kindOf(id), label: labelOf(id) });
    }
    return {
      nodes: [...this.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...this.edges.values()].sort((a, b) => (a.from + a.to).localeCompare(b.from + b.to)),
      notes: [...this.notes],
      builtAt: now.toISOString(),
    };
  }
}

function dropUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

function combineHealth(a: boolean | undefined, b: boolean | undefined): boolean | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a && b;
}

const KIND_PREFIXES: InfraKind[] = ['service', 'host', 'unit', 'container', 'port', 'database', 'queue', 'dns', 'k8s'];

export function kindOf(id: string): InfraKind {
  const prefix = id.split(':')[0] as InfraKind;
  return KIND_PREFIXES.includes(prefix) ? prefix : 'service';
}

function labelOf(id: string): string {
  const at = id.indexOf(':');
  return at < 0 ? id : id.slice(at + 1);
}

const HINT_KINDS: Array<{ kind: InfraKind; pattern: RegExp; relation: InfraEdge['relation'] }> = [
  { kind: 'database', pattern: new RegExp('(?:^|_)(?:database|db|postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|clickhouse|elasticsearch)(?:_|$)'), relation: 'uses' },
  { kind: 'queue', pattern: new RegExp('(?:^|_)(?:queue|topic|kafka|rabbitmq|rabbit|sqs|nats|pubsub)(?:_|$)'), relation: 'uses' },
  { kind: 'dns', pattern: new RegExp('(?:^|_)(?:dns|domain|hostname_public|fqdn)(?:_|$)'), relation: 'served_by' },
  { kind: 'host', pattern: new RegExp('^(?:host|server|vm|instance)$'), relation: 'runs_on' },
];

/** Catalog services, their dependencies, owners and hint-named resources. */
export function addCatalog(builder: InfraGraphBuilder, catalog: Catalog): void {
  for (const service of catalog.services.values()) {
    const id = builder.node({ id: 'service:' + service.name, kind: 'service', label: service.name, tier: service.tier, ...(service.owner === undefined ? {} : { owner: service.owner }) });
    for (const dependency of service.depends_on) {
      builder.edge({ from: id, to: 'service:' + dependency, relation: 'depends_on', evidence: 'catalog: ' + service.name + '.depends_on' });
    }
    const hints = service.mcp ?? {};
    const deployment = hints['k8s_deployment'];
    if (deployment !== undefined) {
      const namespace = hints['k8s_namespace'] ?? 'default';
      const k8s = builder.node({ id: 'k8s:' + namespace + '/' + deployment, kind: 'k8s', label: namespace + '/' + deployment });
      builder.edge({ from: id, to: k8s, relation: 'runs_on', evidence: 'catalog: ' + service.name + '.mcp.k8s_deployment' });
    }
    for (const [key, value] of Object.entries(hints)) {
      if (key === 'k8s_deployment' || key === 'k8s_namespace' || key === 'dns_zone') continue;
      const match = HINT_KINDS.find((entry) => entry.pattern.test(key));
      if (match === undefined) continue;
      const target = builder.node({ id: match.kind + ':' + value, kind: match.kind, label: value });
      builder.edge({ from: id, to: target, relation: match.relation, evidence: 'catalog: ' + service.name + '.mcp.' + key });
    }
  }
}

/** The built-in service map: units, containers and ports, with their health. */
export function addServiceMap(builder: InfraGraphBuilder, map: ServiceGraph): void {
  const idFor = (mapId: string): string => {
    const node = map.nodes.find((candidate) => candidate.id === mapId);
    if (node === undefined) return mapId;
    if (node.kind === 'catalog') return 'service:' + node.label;
    if (node.kind === 'systemd') return 'unit:' + node.label;
    if (node.kind === 'container') return 'container:' + node.label;
    return 'port:' + node.label;
  };
  for (const node of map.nodes) {
    const id = idFor(node.id);
    builder.node({ id, kind: kindOf(id), label: node.label, healthy: node.healthy });
  }
  for (const edge of map.edges) {
    const from = idFor(edge.from);
    const to = idFor(edge.to);
    if (edge.kind === 'depends_on') builder.edge({ from, to, relation: 'depends_on', evidence: 'service map' });
    // A service runs as a unit or container: it needs it.
    else if (edge.kind === 'runs_as') builder.edge({ from, to, relation: 'runs_as', evidence: 'service map: runs as' });
    // A port exists because a unit or container listens on it: the port needs its owner.
    else builder.edge({ from: to, to: from, relation: 'served_by', evidence: 'service map: ' + (edge.kind === 'listens' ? 'listens on' : 'publishes') });
  }
  for (const note of map.notes) builder.notes.push('service map: ' + note);
}

export interface DnsRecord {
  name: string;
  type: string;
  content: string;
}

/** DNS records: a name needs what it points at (an address, or another name). */
export function addDnsRecords(builder: InfraGraphBuilder, records: readonly DnsRecord[], evidence = 'cloudflare dns'): void {
  for (const record of records) {
    const type = record.type.toUpperCase();
    if (type !== 'A' && type !== 'AAAA' && type !== 'CNAME') continue;
    const name = record.name.toLowerCase().replace(new RegExp('[.]$'), '');
    const from = builder.node({ id: 'dns:' + name, kind: 'dns', label: name });
    const target = type === 'CNAME' ? 'dns:' + record.content.toLowerCase().replace(new RegExp('[.]$'), '') : 'host:' + record.content;
    builder.edge({ from, to: target, relation: 'resolves_to', evidence: evidence + ' ' + type });
  }
}

// ---------------------------------------------------------------------------
// Impact
// ---------------------------------------------------------------------------

export interface ImpactEntry {
  node: InfraNode;
  /** Hops from the failed node. */
  depth: number;
  /** From this node down to the failed one, with the edge evidence of each hop. */
  path: Array<{ from: string; to: string; relation: InfraEdge['relation']; evidence: string }>;
}

export interface ImpactResult {
  target: InfraNode;
  affected: ImpactEntry[];
}

/** Find a node by id ("database:orders"), or by label when that is unambiguous. */
export function findNode(graph: InfraGraph, query: string): InfraNode | { ambiguous: InfraNode[] } | undefined {
  const exact = graph.nodes.find((node) => node.id === query);
  if (exact !== undefined) return exact;
  const lower = query.toLowerCase();
  const byLabel = graph.nodes.filter((node) => node.label.toLowerCase() === lower);
  if (byLabel.length === 1) return byLabel[0];
  if (byLabel.length > 1) {
    // A service of that name is what people usually mean.
    const service = byLabel.find((node) => node.kind === 'service');
    return service ?? { ambiguous: byLabel };
  }
  return undefined;
}

/** Everything that reaches `targetId`, breadth first, with the shortest evidence path for each. */
export function impactOf(graph: InfraGraph, targetId: string, maxDepth = 25): ImpactResult | undefined {
  const target = graph.nodes.find((node) => node.id === targetId);
  if (target === undefined) return undefined;
  const incoming = new Map<string, InfraEdge[]>();
  for (const edge of graph.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push(edge);
    incoming.set(edge.to, list);
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const seen = new Map<string, ImpactEntry>();
  let frontier: Array<{ id: string; path: ImpactEntry['path'] }> = [{ id: targetId, path: [] }];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: typeof frontier = [];
    for (const { id, path } of frontier) {
      for (const edge of incoming.get(id) ?? []) {
        if (edge.from === targetId || seen.has(edge.from)) continue;
        const node = nodes.get(edge.from);
        if (node === undefined) continue;
        const hopPath = [{ from: edge.from, to: edge.to, relation: edge.relation, evidence: edge.evidence }, ...path];
        seen.set(edge.from, { node, depth, path: hopPath });
        next.push({ id: edge.from, path: hopPath });
      }
    }
    frontier = next;
  }
  const affected = [...seen.values()].sort((a, b) => a.depth - b.depth || (a.node.tier ?? 9) - (b.node.tier ?? 9) || a.node.id.localeCompare(b.node.id));
  return { target, affected };
}

const RELATION_WORDS: Record<InfraEdge['relation'], string> = {
  depends_on: 'depends on',
  runs_as: 'runs as',
  runs_on: 'runs on',
  uses: 'uses',
  resolves_to: 'resolves to',
  served_by: 'is served by',
};

export function formatImpact(result: ImpactResult): string {
  const lines = ['If ' + result.target.id + ' goes down:'];
  if (result.affected.length === 0) {
    lines.push('  nothing Vigyl knows of depends on it.');
    return lines.join(NL);
  }
  const services = result.affected.filter((entry) => entry.node.kind === 'service');
  lines.push('  ' + result.affected.length + ' node(s) affected' + (services.length === 0 ? '' : ', ' + services.length + ' service(s)') + ':');
  for (const entry of result.affected) {
    const owner = entry.node.owner === undefined ? '' : '  owner ' + entry.node.owner;
    const tier = entry.node.tier === undefined ? '' : '  tier ' + entry.node.tier;
    lines.push('  - ' + entry.node.id + tier + owner);
    lines.push('    because ' + entry.path.map((hop) => hop.from + ' ' + RELATION_WORDS[hop.relation] + ' ' + hop.to + ' [' + hop.evidence + ']').join(', and '));
  }
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Export: JSON for the dashboard, and a simple SVG
// ---------------------------------------------------------------------------

export function toJson(graph: InfraGraph): string {
  return JSON.stringify({ version: 1, ...graph }, null, 2);
}

function escapeXml(text: string): string {
  return text.replace(new RegExp('[&<>"' + "']", 'g'), (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}

const COLUMN_ORDER: InfraKind[] = ['dns', 'service', 'k8s', 'unit', 'container', 'host', 'database', 'queue', 'port'];
const COLORS: Record<InfraKind, string> = {
  dns: '#6b7280', service: '#2563eb', k8s: '#7c3aed', unit: '#0891b2', container: '#0d9488', host: '#4b5563', database: '#b45309', queue: '#be185d', port: '#9ca3af',
};

/** Columns by kind, needs drawn as lines; an unhealthy node is outlined in red. Self-contained, no script. */
export function renderInfraSvg(graph: InfraGraph, highlight?: ImpactResult): string {
  const columns = COLUMN_ORDER.filter((kind) => graph.nodes.some((node) => node.kind === kind));
  const width = 190;
  const rowHeight = 34;
  const positions = new Map<string, { x: number; y: number }>();
  let rows = 0;
  columns.forEach((kind, column) => {
    graph.nodes.filter((node) => node.kind === kind).forEach((node, row) => {
      positions.set(node.id, { x: 20 + column * width, y: 40 + row * rowHeight });
      rows = Math.max(rows, row + 1);
    });
  });
  const affected = new Set(highlight?.affected.map((entry) => entry.node.id) ?? []);
  const svgWidth = Math.max(300, 40 + columns.length * width);
  const svgHeight = Math.max(120, 60 + rows * rowHeight);
  const parts: string[] = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + svgWidth + '" height="' + svgHeight + '" viewBox="0 0 ' + svgWidth + ' ' + svgHeight + '" font-family="sans-serif" font-size="11">',
  ];
  columns.forEach((kind, column) => parts.push('<text x="' + (20 + column * width) + '" y="20" font-weight="bold">' + escapeXml(kind) + '</text>'));
  for (const edge of graph.edges) {
    const a = positions.get(edge.from);
    const b = positions.get(edge.to);
    if (a === undefined || b === undefined) continue;
    parts.push('<line x1="' + (a.x + 150) + '" y1="' + (a.y + 10) + '" x2="' + b.x + '" y2="' + (b.y + 10) + '" stroke="#9ca3af" stroke-width="1"><title>' + escapeXml(edge.from + ' ' + RELATION_WORDS[edge.relation] + ' ' + edge.to + ' (' + edge.evidence + ')') + '</title></line>');
  }
  for (const node of graph.nodes) {
    const at = positions.get(node.id);
    if (at === undefined) continue;
    const stroke = node.healthy === false ? '#dc2626' : node.id === highlight?.target.id ? '#111827' : affected.has(node.id) ? '#f59e0b' : COLORS[node.kind];
    parts.push('<g><rect x="' + at.x + '" y="' + at.y + '" width="150" height="22" rx="4" fill="#ffffff" stroke="' + stroke + '" stroke-width="2"/>' +
      '<text x="' + (at.x + 6) + '" y="' + (at.y + 15) + '" fill="#111827">' + escapeXml(node.label.slice(0, 24)) + '</text><title>' + escapeXml(node.id + (node.owner === undefined ? '' : ' (owner ' + node.owner + ')')) + '</title></g>');
  }
  parts.push('</svg>');
  return parts.join(NL);
}

// ---------------------------------------------------------------------------
// Building it, with on-demand sources
// ---------------------------------------------------------------------------

export interface InfraSources {
  catalog?: Catalog;
  serviceMap?: () => Promise<ServiceGraph>;
  /** Read-only DNS record listing for a zone; undefined when Cloudflare is not configured. */
  dnsRecords?: (zone: string) => Promise<DnsRecord[]>;
  now?: Date;
}

export async function buildInfraGraph(sources: InfraSources): Promise<InfraGraph> {
  const builder = new InfraGraphBuilder();
  if (sources.catalog !== undefined) addCatalog(builder, sources.catalog);
  else builder.notes.push('no service catalog (.vigyl/catalog.json): services and dependencies are missing');
  if (sources.serviceMap !== undefined) {
    try {
      addServiceMap(builder, await sources.serviceMap());
    } catch (err) {
      builder.notes.push('service map unavailable: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  const zones = new Set<string>();
  for (const service of sources.catalog?.services.values() ?? []) {
    const zone = service.mcp?.['dns_zone'];
    if (zone !== undefined) zones.add(zone);
  }
  if (zones.size > 0) {
    if (sources.dnsRecords === undefined) {
      builder.notes.push('dns_zone hints are set but no Cloudflare server is configured');
    } else {
      for (const zone of zones) {
        try {
          addDnsRecords(builder, await sources.dnsRecords(zone));
        } catch (err) {
          builder.notes.push('dns zone ' + zone + ' unavailable: ' + (err instanceof Error ? err.message : String(err)));
        }
      }
    }
  }
  return builder.build(sources.now);
}

/**
 * The JSON payload of a fenced MCP data result (mcp-servers/shared/untrusted.ts):
 * the fence line, a notice line, the JSON, the closing fence. Undefined when it
 * is not that shape (an error, or a body cut by the size cap).
 */
export function payloadOf(text: string): unknown {
  const lines = text.split(NL);
  if (lines.length < 4) return undefined;
  try {
    return JSON.parse(lines.slice(2, -1).join(NL));
  } catch {
    return undefined;
  }
}

/** DNS records from a cf_list_dns result payload. */
export function dnsRecordsFrom(payload: unknown): DnsRecord[] {
  const root = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const list = Array.isArray(payload) ? payload : Array.isArray(root['records']) ? root['records'] : Array.isArray(root['result']) ? root['result'] : [];
  return (list as unknown[]).flatMap((entry) => {
    const record = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const { name, type, content } = record;
    return typeof name === 'string' && typeof type === 'string' && typeof content === 'string' ? [{ name, type, content }] : [];
  });
}

export function formatInfraSummary(graph: InfraGraph): string {
  const counts = new Map<InfraKind, number>();
  for (const node of graph.nodes) counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
  return [
    'Infrastructure graph: ' + graph.nodes.length + ' node(s), ' + graph.edges.length + ' edge(s)',
    '  ' + [...counts].map(([kind, count]) => kind + ' ' + count).join(', '),
    ...graph.notes.map((note) => '  note: ' + note),
  ].join(NL);
}

// ---------------------------------------------------------------------------
// Chat: /impact-of <node> (also /impact_of, since Telegram commands cannot hold "-")
// ---------------------------------------------------------------------------

const IMPACT_OF = new RegExp('^/impact[-_]of(@[A-Za-z0-9_]+)?(?: (.*))?$', 'is');

export function parseImpactOfCommand(text: string): { node: string } | { usage: string } | undefined {
  const match = IMPACT_OF.exec(text.trim());
  if (match === null) return undefined;
  const node = (match[2] ?? '').trim();
  return node === '' ? { usage: 'Use /impact-of <node>, for example /impact-of database:orders or /impact-of api.' } : { node };
}
