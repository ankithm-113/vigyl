/**
 * The service map (part 2, feature 77): what runs on this server and how it
 * hangs together, discovered rather than declared.
 *
 *   systemd     systemctl list-units --type=service --state=running --no-pager --plain
 *               (and --state=failed, which marks a unit unhealthy)
 *   containers  the Docker Engine API, GET /containers/json over the local
 *               socket (DOCKER_HOST unix://..., /var/run/docker.sock, or the
 *               Windows named pipe). One read-only GET, no client library.
 *   listeners   ports.ts (lsof / ss / Get-NetTCPConnection)
 *   catalog     .vigyl/catalog.json: its depends_on edges
 *
 * Links: a container's published port to the listener on it; a systemd unit
 * to the listener whose process has the unit's name; a catalog service to the
 * unit or container of the same name, and to what it depends on. A node is
 * unhealthy when systemd says the unit failed, Docker says the container is
 * not running or "(unhealthy)", or the health monitor's last probe of a
 * service of that name was down.
 *
 * Output: an ASCII map for the CLI and chats, a JSON graph, and an SVG of the
 * graph for the dashboard (drawn here, no library).
 */
import * as fs from 'node:fs';
import * as http from 'node:http';

import type { Catalog } from './catalog';
import { splitLines, COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS, type Section } from './host-stats';
import { defaultRunner, type CommandRunner } from './log-analyzer';
import { listListeners, type Listener } from './ports';

const NL = String.fromCharCode(10);
const WS = new RegExp('[ ' + String.fromCharCode(9) + ']+');
const DOCKER_TIMEOUT_MS = 5_000;
const MAX_DOCKER_BYTES = 4 * 1024 * 1024;
const MAX_NODES = 300;

export interface SystemdUnit {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

export interface ContainerPort {
  privatePort: number;
  publicPort?: number;
  type: string;
}

export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: ContainerPort[];
}

export type NodeKind = 'catalog' | 'systemd' | 'container' | 'port';

export interface MapNode {
  id: string;
  kind: NodeKind;
  label: string;
  healthy: boolean;
  detail: string;
}

export interface MapEdge {
  from: string;
  to: string;
  kind: 'listens' | 'publishes' | 'runs_as' | 'depends_on';
}

export interface ServiceGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  /** Why a source is missing ("Docker socket not found"), shown under the map. */
  notes: string[];
}

// ---------------------------------------------------------------------------
// systemd
// ---------------------------------------------------------------------------

export const SYSTEMCTL_RUNNING = ['list-units', '--type=service', '--state=running', '--no-pager', '--plain'];
export const SYSTEMCTL_FAILED = ['list-units', '--type=service', '--state=failed', '--no-pager', '--plain'];

/** `systemctl list-units --plain`: UNIT LOAD ACTIVE SUB DESCRIPTION, then a legend that is skipped. */
export function parseSystemctlUnits(stdout: string): SystemdUnit[] {
  const out: SystemdUnit[] = [];
  for (const line of splitLines(stdout)) {
    const parts = line.trim().split(WS);
    if (parts.length < 4 || !(parts[0] ?? '').endsWith('.service')) continue;
    out.push({ unit: parts[0]!, load: parts[1]!, active: parts[2]!, sub: parts[3]!, description: parts.slice(4).join(' ') });
  }
  return out;
}

export function unitBase(unit: string): string {
  return unit.endsWith('.service') ? unit.slice(0, -'.service'.length) : unit;
}

export async function listSystemdUnits(deps: { platform?: NodeJS.Platform; runner?: CommandRunner } = {}): Promise<Section<SystemdUnit[]>> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return { ok: false, reason: 'systemd: not available on this OS' };
  const runner = deps.runner ?? defaultRunner;
  const limits = { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES };
  const running = await runner('systemctl', SYSTEMCTL_RUNNING, limits);
  if (running.kind === 'missing') return { ok: false, reason: 'systemd: systemctl is not installed' };
  const failed = await runner('systemctl', SYSTEMCTL_FAILED, limits);
  const units = parseSystemctlUnits(running.stdout);
  if (failed.kind !== 'missing') units.push(...parseSystemctlUnits(failed.stdout));
  return { ok: true, value: units };
}

// ---------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/** The Engine API's /containers/json body. Anything unexpected is skipped, not trusted. */
export function parseDockerContainers(body: unknown): Container[] {
  if (!Array.isArray(body)) return [];
  const out: Container[] = [];
  for (const item of body.slice(0, MAX_NODES)) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const names = Array.isArray(record.Names) ? record.Names.filter((n): n is string => typeof n === 'string') : [];
    const name = (names[0] ?? String(record.Id ?? '').slice(0, 12)).replace(new RegExp('^/'), '');
    const ports: ContainerPort[] = [];
    if (Array.isArray(record.Ports)) {
      for (const port of record.Ports) {
        if (typeof port !== 'object' || port === null) continue;
        const p = port as Record<string, unknown>;
        const privatePort = asNumber(p.PrivatePort);
        if (privatePort === undefined) continue;
        const publicPort = asNumber(p.PublicPort);
        ports.push({ privatePort, ...(publicPort === undefined ? {} : { publicPort }), type: typeof p.Type === 'string' ? p.Type : 'tcp' });
      }
    }
    out.push({
      id: String(record.Id ?? '').slice(0, 12),
      name: name.slice(0, 128),
      image: typeof record.Image === 'string' ? record.Image.slice(0, 200) : '',
      state: typeof record.State === 'string' ? record.State : 'unknown',
      status: typeof record.Status === 'string' ? record.Status.slice(0, 120) : '',
      ports,
    });
  }
  return out;
}

/** Where the Docker Engine listens on this machine, or undefined. */
export function dockerSocket(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const host = env.DOCKER_HOST;
  if (host !== undefined && host.startsWith('unix://')) {
    const file = host.slice('unix://'.length);
    return exists(file) ? file : undefined;
  }
  if (host !== undefined && host.startsWith('npipe://')) return host.slice('npipe:'.length).split('/').join(String.fromCharCode(92));
  if (host !== undefined && host !== '') return undefined; // tcp:// is a remote engine: not this machine's map
  if (platform === 'win32') return [String.fromCharCode(92), String.fromCharCode(92), '.', String.fromCharCode(92), 'pipe', String.fromCharCode(92), 'docker_engine'].join('');
  for (const candidate of ['/var/run/docker.sock', (env.HOME ?? '') + '/.docker/run/docker.sock']) {
    if (candidate !== '/.docker/run/docker.sock' && exists(candidate)) return candidate;
  }
  return undefined;
}

export type DockerFetcher = (socketPath: string) => Promise<unknown>;

/** GET /containers/json over the socket: the only Docker call made. */
export const fetchDockerContainers: DockerFetcher = (socketPath) =>
  new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/containers/json', method: 'GET', headers: { Host: 'docker' } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_DOCKER_BYTES) {
          req.destroy(new Error('the Docker answer was too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(timer);
        if ((res.statusCode ?? 0) !== 200) {
          reject(new Error('Docker answered HTTP ' + String(res.statusCode)));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Docker sent something that is not JSON'));
        }
      });
    });
    // Not unref'd: this promise waits on it.
    const timer = setTimeout(() => req.destroy(new Error('Docker did not answer in time')), DOCKER_TIMEOUT_MS);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });

export async function listContainers(deps: { socket?: string | undefined; fetch?: DockerFetcher; findSocket?: () => string | undefined } = {}): Promise<Section<Container[]>> {
  const socket = 'socket' in deps ? deps.socket : (deps.findSocket ?? dockerSocket)();
  if (socket === undefined) return { ok: false, reason: 'containers: no Docker socket found' };
  try {
    return { ok: true, value: parseDockerContainers(await (deps.fetch ?? fetchDockerContainers)(socket)) };
  } catch (err) {
    return { ok: false, reason: 'containers: ' + (err instanceof Error ? err.message.slice(0, 120) : 'Docker did not answer') };
  }
}

// ---------------------------------------------------------------------------
// The graph
// ---------------------------------------------------------------------------

export interface GraphInput {
  units: Section<SystemdUnit[]>;
  containers: Section<Container[]>;
  listeners: Section<Listener[]>;
  catalog?: Catalog;
  /** The monitor's last probe per service name: false means it was down. */
  probes?: ReadonlyMap<string, boolean>;
}

function sameName(process: string, base: string): boolean {
  const a = process.toLowerCase();
  const b = base.toLowerCase();
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  // "sshd" for ssh.service, "nginx: master" truncations, "postgres" for postgresql.service.
  return a.startsWith(b) || b.startsWith(a);
}

export function buildServiceGraph(input: GraphInput): ServiceGraph {
  const nodes: MapNode[] = [];
  const edges: MapEdge[] = [];
  const notes: string[] = [];
  const add = (node: MapNode): void => {
    if (nodes.length < MAX_NODES && !nodes.some((n) => n.id === node.id)) nodes.push(node);
  };
  const probeDown = (name: string): boolean => input.probes?.get(name) === false;

  const listeners = input.listeners.ok ? input.listeners.value : [];
  if (!input.listeners.ok) notes.push('ports: ' + input.listeners.reason);
  const portId = (port: number): string => 'port:' + port;
  const ports = new Map<number, Listener[]>();
  for (const listener of listeners) ports.set(listener.port, [...(ports.get(listener.port) ?? []), listener]);
  for (const [port, owners] of ports) {
    const names = [...new Set(owners.map((o) => o.process ?? '?'))].join(', ');
    add({ id: portId(port), kind: 'port', label: ':' + port, healthy: true, detail: names });
  }

  const units = input.units.ok ? input.units.value : [];
  if (!input.units.ok) notes.push(input.units.reason);
  for (const unit of units) {
    const base = unitBase(unit.unit);
    const failed = unit.active === 'failed' || unit.sub === 'failed';
    add({ id: 'systemd:' + unit.unit, kind: 'systemd', label: unit.unit, healthy: !failed && !probeDown(base), detail: unit.active + '/' + unit.sub });
    for (const listener of listeners) {
      if (listener.process !== undefined && sameName(listener.process, base)) edges.push({ from: 'systemd:' + unit.unit, to: portId(listener.port), kind: 'listens' });
    }
  }

  const containers = input.containers.ok ? input.containers.value : [];
  if (!input.containers.ok) notes.push(input.containers.reason);
  for (const container of containers) {
    const unhealthy = container.state !== 'running' || container.status.includes('(unhealthy)');
    add({
      id: 'container:' + container.name,
      kind: 'container',
      label: container.name,
      healthy: !unhealthy && !probeDown(container.name),
      detail: (container.image + ' ' + container.status).trim(),
    });
    for (const port of container.ports) {
      if (port.publicPort !== undefined && ports.has(port.publicPort)) {
        edges.push({ from: 'container:' + container.name, to: portId(port.publicPort), kind: 'publishes' });
      }
    }
  }

  if (input.catalog !== undefined) {
    for (const service of input.catalog.services.values()) {
      add({ id: 'catalog:' + service.name, kind: 'catalog', label: service.name, healthy: !probeDown(service.name), detail: 'tier ' + service.tier + (service.owner === undefined ? '' : ', ' + service.owner) });
    }
    for (const service of input.catalog.services.values()) {
      const from = 'catalog:' + service.name;
      for (const unit of units) if (unitBase(unit.unit) === service.name) edges.push({ from, to: 'systemd:' + unit.unit, kind: 'runs_as' });
      for (const container of containers) if (container.name === service.name) edges.push({ from, to: 'container:' + container.name, kind: 'runs_as' });
      for (const dependency of service.depends_on) {
        if (input.catalog.services.has(dependency)) edges.push({ from, to: 'catalog:' + dependency, kind: 'depends_on' });
      }
    }
  }

  // An unhealthy dependency makes nothing healthy, but it is worth seeing: kept as is, drawn red.
  const seen = new Set<string>();
  const unique = edges.filter((edge) => {
    const key = edge.from + '>' + edge.to + '>' + edge.kind;
    if (seen.has(key)) return false;
    seen.add(key);
    return nodes.some((n) => n.id === edge.from) && nodes.some((n) => n.id === edge.to);
  });
  return { nodes, edges: unique, notes };
}

export interface DiscoverDeps {
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  listeners?: () => Promise<Section<Listener[]>>;
  containers?: () => Promise<Section<Container[]>>;
  catalog?: Catalog;
  probes?: ReadonlyMap<string, boolean>;
}

export async function discoverServiceGraph(deps: DiscoverDeps): Promise<ServiceGraph> {
  const [units, containers, listeners] = await Promise.all([
    listSystemdUnits({ ...(deps.platform === undefined ? {} : { platform: deps.platform }), ...(deps.runner === undefined ? {} : { runner: deps.runner }) }),
    (deps.containers ?? (() => listContainers()))(),
    (deps.listeners ??
      (async (): Promise<Section<Listener[]>> => {
        const result = await listListeners({ ...(deps.platform === undefined ? {} : { platform: deps.platform }), ...(deps.runner === undefined ? {} : { runner: deps.runner }) });
        return result.ok ? { ok: true, value: result.listeners } : { ok: false, reason: result.reason };
      }))(),
  ]);
  return buildServiceGraph({
    units,
    containers,
    listeners,
    ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }),
    ...(deps.probes === undefined ? {} : { probes: deps.probes }),
  });
}

// ---------------------------------------------------------------------------
// Drawing it
// ---------------------------------------------------------------------------

const KIND_ORDER: NodeKind[] = ['catalog', 'systemd', 'container', 'port'];
const EDGE_WORDS: Record<MapEdge['kind'], string> = { listens: 'listens on', publishes: 'publishes', runs_as: 'runs as', depends_on: 'depends on' };

function nodeName(graph: ServiceGraph, id: string): string {
  const node = graph.nodes.find((n) => n.id === id);
  return node === undefined ? id : node.kind === 'port' ? node.label : node.kind + ' ' + node.label;
}

/** The map as text: each service with what it links to, then the ports nothing claimed. */
export function renderAsciiMap(graph: ServiceGraph): string {
  const count = (kind: NodeKind): number => graph.nodes.filter((n) => n.kind === kind).length;
  const unhealthy = graph.nodes.filter((n) => !n.healthy).length;
  const lines = [
    'Service map: ' + count('catalog') + ' catalog, ' + count('systemd') + ' systemd, ' + count('container') + ' containers, ' + count('port') + ' ports' + (unhealthy > 0 ? ', ' + unhealthy + ' UNHEALTHY' : ''),
  ];
  for (const kind of KIND_ORDER.slice(0, 3)) {
    for (const node of graph.nodes.filter((n) => n.kind === kind)) {
      lines.push('[' + kind + '] ' + node.label + '  ' + (node.healthy ? 'ok' : 'UNHEALTHY') + (node.detail === '' ? '' : '  (' + node.detail.slice(0, 60) + ')'));
      const out = graph.edges.filter((e) => e.from === node.id);
      out.forEach((edge, index) => {
        const branch = index === out.length - 1 ? '  └─ ' : '  ├─ ';
        lines.push(branch + EDGE_WORDS[edge.kind] + ' ' + nodeName(graph, edge.to));
      });
    }
  }
  const claimed = new Set(graph.edges.map((e) => e.to));
  const loose = graph.nodes.filter((n) => n.kind === 'port' && !claimed.has(n.id));
  if (loose.length > 0) lines.push('Other listeners: ' + loose.map((n) => n.label + (n.detail === '' ? '' : ' (' + n.detail + ')')).join(', '));
  for (const note of graph.notes) lines.push('Note: ' + note);
  return lines.join(NL);
}

function xml(text: string): string {
  return text.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');
}

/** A plain SVG: one column per kind, a box per node (red when unhealthy), a line per edge. */
export function renderSvgMap(graph: ServiceGraph): string {
  const columnWidth = 230;
  const rowHeight = 34;
  const boxWidth = 200;
  const boxHeight = 24;
  const positions = new Map<string, { x: number; y: number }>();
  let rows = 1;
  KIND_ORDER.forEach((kind, column) => {
    const inColumn = graph.nodes.filter((n) => n.kind === kind);
    rows = Math.max(rows, inColumn.length + 1);
    inColumn.forEach((node, row) => positions.set(node.id, { x: 10 + column * columnWidth, y: 34 + row * rowHeight }));
  });
  const width = 10 + KIND_ORDER.length * columnWidth;
  const height = 20 + rows * rowHeight;
  const parts: string[] = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="Service map">',
  ];
  KIND_ORDER.forEach((kind, column) => {
    parts.push('<text x="' + (10 + column * columnWidth) + '" y="18" fill="#aaa" font-size="12" font-family="monospace">' + kind + '</text>');
  });
  for (const edge of graph.edges) {
    const a = positions.get(edge.from);
    const b = positions.get(edge.to);
    if (a === undefined || b === undefined) continue;
    const forward = b.x >= a.x;
    const x1 = forward ? a.x + boxWidth : a.x;
    const x2 = forward ? b.x : b.x + boxWidth;
    parts.push('<line x1="' + x1 + '" y1="' + (a.y + boxHeight / 2) + '" x2="' + x2 + '" y2="' + (b.y + boxHeight / 2) + '" stroke="#666" stroke-width="1"' + (edge.kind === 'depends_on' ? ' stroke-dasharray="4 3"' : '') + '/>');
  }
  for (const node of graph.nodes) {
    const at = positions.get(node.id);
    if (at === undefined) continue;
    const colour = node.healthy ? '#fff' : '#f55';
    parts.push(
      '<g><title>' + xml(node.label + ' ' + node.detail) + '</title><rect x="' + at.x + '" y="' + at.y + '" width="' + boxWidth + '" height="' + boxHeight + '" fill="#000" stroke="' + colour + '"/>' +
        '<text x="' + (at.x + 6) + '" y="' + (at.y + 16) + '" fill="' + colour + '" font-size="12" font-family="monospace">' + xml(node.label.slice(0, 26) + (node.healthy ? '' : ' !')) + '</text></g>',
    );
  }
  parts.push('</svg>');
  return parts.join('');
}
