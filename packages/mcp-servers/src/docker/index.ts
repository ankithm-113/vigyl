#!/usr/bin/env node
/**
 * Docker MCP server: containers, logs, stats and inspect over the local Docker
 * Engine API; approved start, stop and restart; approved prune and compose.
 *
 * The Engine API is spoken over the local socket (DOCKER_HOST unix:// or the
 * default /var/run/docker.sock; the docker_engine named pipe on Windows). A
 * tcp:// DOCKER_HOST is refused unless TLS is configured: the Docker socket is
 * root on the host, and plain tcp gives that to anyone on the network.
 * Compose runs the operator's `docker compose` with execFile (no shell) in a
 * directory inside VIGYL_WORKSPACE.
 */
import { SERVER_VERSION } from '../shared/version';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { asUntrustedData, capSize, dataResult, errorResult } from '../shared/untrusted';
import {
  CLI_CHANGE_TIMEOUT_MS,
  CliError,
  childEnv,
  cliFailure,
  confinePath,
  isSafeName,
  redactByKey,
  resolveWorkspace,
  runCli,
  secretName,
  shown,
  tail,
} from '../shared/workspace-cli';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-docker';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_LOG_LINES = 1000;
const LOG_RETURN_BYTES = 20_000;
export const DEFAULT_UNIX_SOCKET = '/var/run/docker.sock';
export const DEFAULT_WINDOWS_PIPE = BS + BS + '.' + BS + 'pipe' + BS + 'docker_engine';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  docker_ps: 'read',
  docker_logs: 'read',
  docker_stats: 'read',
  docker_inspect: 'read',
  docker_restart: 'write',
  docker_stop: 'write',
  docker_start: 'write',
  docker_compose_up: 'write',
  docker_prune: 'destructive',
  docker_compose_down: 'destructive',
};

class DockerError extends Error {}

export type DockerEndpoint =
  | { kind: 'socket'; socketPath: string }
  | { kind: 'tls'; host: string; port: number; ca: Buffer; cert: Buffer; key: Buffer };

function truthy(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v !== undefined && v !== '' && v !== '0' && v !== 'false' && v !== 'no';
}

/** Where the Engine API is. Throws (the server refuses to start) for anything not local or not TLS. */
export function resolveDockerEndpoint(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  readFile: (file: string) => Buffer = (file) => fs.readFileSync(file),
): DockerEndpoint {
  const raw = env.DOCKER_HOST?.trim() ?? '';
  if (raw === '') return { kind: 'socket', socketPath: platform === 'win32' ? DEFAULT_WINDOWS_PIPE : DEFAULT_UNIX_SOCKET };
  if (raw.startsWith('unix://')) {
    const socketPath = raw.slice('unix://'.length);
    if (!socketPath.startsWith('/')) throw new Error('DOCKER_HOST unix:// needs an absolute socket path.');
    return { kind: 'socket', socketPath };
  }
  if (raw.startsWith('npipe://')) {
    const pipe = raw.slice('npipe://'.length).split('/').join(BS);
    if (!pipe.startsWith(BS + BS + '.' + BS + 'pipe' + BS)) throw new Error('DOCKER_HOST npipe:// must name a local pipe (//./pipe/...).');
    return { kind: 'socket', socketPath: pipe };
  }
  if (raw.startsWith('tcp://') || raw.startsWith('https://')) {
    const certPath = env.DOCKER_CERT_PATH?.trim();
    if (!truthy(env.DOCKER_TLS_VERIFY) || !certPath) {
      throw new Error('DOCKER_HOST is tcp:// without TLS; refused. Set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH, or use the local socket.');
    }
    let url: URL;
    try {
      url = new URL('https://' + raw.slice(raw.indexOf('://') + 3));
    } catch {
      throw new Error('DOCKER_HOST is not a valid address.');
    }
    const port = url.port ? Number(url.port) : 2376;
    try {
      return {
        kind: 'tls',
        host: url.hostname,
        port,
        ca: readFile(path.join(certPath, 'ca.pem')),
        cert: readFile(path.join(certPath, 'cert.pem')),
        key: readFile(path.join(certPath, 'key.pem')),
      };
    } catch {
      throw new Error('DOCKER_CERT_PATH must hold ca.pem, cert.pem and key.pem.');
    }
  }
  throw new Error('DOCKER_HOST must be unix://, npipe:// or tcp:// with TLS.');
}

export interface DockerReply {
  status: number;
  body: Buffer;
}

export type DockerApi = (method: 'GET' | 'POST', apiPath: string, timeoutMs?: number) => Promise<DockerReply>;

export function createDockerApi(endpoint: DockerEndpoint, defaultTimeoutMs = REQUEST_TIMEOUT_MS): DockerApi {
  return (method, apiPath, timeoutMs = defaultTimeoutMs) => new Promise<DockerReply>((resolve, reject) => {
    const base = { method, path: apiPath, headers: { Host: 'docker', Accept: 'application/json' } };
    const options: https.RequestOptions = endpoint.kind === 'socket'
      ? { ...base, socketPath: endpoint.socketPath }
      : { ...base, host: endpoint.host, port: endpoint.port, ca: endpoint.ca, cert: endpoint.cert, key: endpoint.key, rejectUnauthorized: true };
    let settled = false;
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      reject(new DockerError(message));
    };
    const onResponse = (res: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          res.destroy();
          fail('Docker response was too large.');
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
      });
      res.on('error', () => fail('Could not read the Docker response.'));
    };
    const req = endpoint.kind === 'socket' ? http.request(options, onResponse) : https.request(options, onResponse);
    const timer = setTimeout(() => fail('Docker did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.'), timeoutMs);
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') fail('Docker is not running, or its socket is not where DOCKER_HOST says.');
      else if (error.code === 'EACCES') fail('No permission to use the Docker socket (add the user to the docker group).');
      else fail('Could not reach Docker.');
    });
    req.end();
  });
}

function dockerMessage(body: Buffer): string {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { message?: unknown };
    if (typeof parsed.message === 'string') return parsed.message;
  } catch { /* not JSON */ }
  return '';
}

/** A non-2xx reply as one message, with Docker's own words fenced. */
function replyError(reply: DockerReply, what: string): DockerError {
  const said = dockerMessage(reply.body);
  let head: string;
  if (reply.status === 404) head = 'Docker found no such ' + what + ' (HTTP 404).';
  else if (reply.status === 409) head = 'Docker refused: conflict (HTTP 409).';
  else if (reply.status >= 500) head = 'Docker had an error (HTTP ' + reply.status + ').';
  else head = 'Docker rejected the request (HTTP ' + reply.status + ').';
  return new DockerError(said ? head + NL + asUntrustedData('docker error', capSize(said, 1000)) : head);
}

function json(reply: DockerReply): unknown {
  try {
    return JSON.parse(reply.body.toString('utf8') || 'null');
  } catch {
    throw new DockerError('Docker returned a response that is not JSON.');
  }
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Container logs without a TTY come as frames: 1 byte stream (1 stdout, 2
 * stderr), 3 zero bytes, a 4-byte big-endian length, then the payload. With a
 * TTY they are raw text. A body that does not parse as frames is raw.
 */
export function demuxLogs(body: Buffer): string {
  const parts: string[] = [];
  let offset = 0;
  while (offset + 8 <= body.length) {
    const stream = body[offset]!;
    if (stream > 2 || body[offset + 1] !== 0 || body[offset + 2] !== 0 || body[offset + 3] !== 0) return body.toString('utf8');
    const size = body.readUInt32BE(offset + 4);
    if (offset + 8 + size > body.length) return body.toString('utf8');
    const text = body.subarray(offset + 8, offset + 8 + size).toString('utf8');
    parts.push(stream === 2 ? text.split(NL).map((line) => (line === '' ? line : '[stderr] ' + line)).join(NL) : text);
    offset += 8 + size;
  }
  if (offset !== body.length) return body.toString('utf8');
  return parts.join('');
}

/** Values of NAME=value arguments named like secrets are hidden, e.g. --db-password=... */
function maskArg(arg: string): string {
  const eq = arg.indexOf('=');
  if (eq > 0 && secretName(arg.slice(0, eq))) return arg.slice(0, eq + 1) + '[redacted]';
  return arg.slice(0, 300);
}

const containerSchema = z.string().refine((v) => isSafeName(v, '_.-', 128));
const psSchema = z.object({ all: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(50) });
const logsSchema = z.object({ container: containerSchema, tail: z.number().int().min(1).max(MAX_LOG_LINES).default(100) });
const oneSchema = z.object({ container: containerSchema });
const stopSchema = z.object({ container: containerSchema, timeout_seconds: z.number().int().min(0).max(300).default(10) });
const pruneSchema = z.object({
  target: z.enum(['containers', 'images', 'volumes']),
  all_images: z.boolean().default(false),
});
const serviceSchema = z.string().refine((v) => isSafeName(v, '_.-', 64));
const composeUpSchema = z.object({
  project_dir: z.string().min(1).max(1024),
  services: z.array(serviceSchema).max(20).optional(),
  build: z.boolean().default(false),
});
const composeDownSchema = z.object({
  project_dir: z.string().min(1).max(1024),
  remove_volumes: z.boolean().default(false),
});

export interface DockerOptions {
  env?: NodeJS.ProcessEnv;
  composeTimeoutMs?: number;
}

export function registerDockerTools(server: McpServer, api: DockerApi, options: DockerOptions = {}): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const env = options.env ?? process.env;
  const composeTimeoutMs = options.composeTimeoutMs ?? CLI_CHANGE_TIMEOUT_MS;

  const tool = (
    name: string,
    title: string,
    description: string,
    schema: z.ZodObject<z.ZodRawShape>,
    invalid: string,
    handler: (args: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(
      name,
      { title, description: riskLabel(risk) + description, inputSchema: schema.shape, annotations: { ...riskAnnotations(risk) } },
      async (raw: never): Promise<ToolResult> => {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) return errorResult(invalid);
        try {
          return await handler(parsed.data as never);
        } catch (error) {
          if (error instanceof DockerError || error instanceof CliError) return errorResult(error.message);
          return errorResult('The Docker request failed.');
        }
      },
    );
  };

  const get = async (apiPath: string, what: string): Promise<unknown> => {
    const reply = await api('GET', apiPath);
    if (reply.status < 200 || reply.status >= 300) throw replyError(reply, what);
    return json(reply);
  };

  const c = (container: string): string => '/containers/' + encodeURIComponent(container);

  tool('docker_ps', 'List Docker containers',
    'List containers (running only unless all=true; default 50, max 200) with image, state, ports and compose project.',
    psSchema, 'Invalid filter: all is true or false, limit 1-200.',
    async (args: z.infer<typeof psSchema>) => {
      const list = await get('/containers/json?all=' + (args.all ? '1' : '0'), 'container');
      const all = Array.isArray(list) ? list : [];
      return dataResult('docker containers', {
        count: all.length,
        containers: all.slice(0, args.limit).map((entry) => {
          const ct = obj(entry);
          const labels = obj(ct.Labels);
          return {
            id: str(ct.Id, 12),
            names: (Array.isArray(ct.Names) ? ct.Names : []).map((n) => str(n, 200)?.replace(/^[/]/, '')),
            image: str(ct.Image, 200),
            state: str(ct.State, 30),
            status: str(ct.Status, 100),
            created: num(ct.Created) !== undefined ? new Date(num(ct.Created)! * 1000).toISOString() : undefined,
            ports: (Array.isArray(ct.Ports) ? ct.Ports : []).slice(0, 20).map((p) => {
              const port = obj(p);
              return { private: num(port.PrivatePort), public: num(port.PublicPort), type: str(port.Type, 10), ip: str(port.IP, 60) };
            }),
            compose_project: str(labels['com.docker.compose.project'], 100),
            compose_service: str(labels['com.docker.compose.service'], 100),
          };
        }),
      });
    });

  tool('docker_logs', 'Show Docker container logs',
    'The last lines of a container log, stdout and stderr (default 100, max ' + MAX_LOG_LINES + ').',
    logsSchema, 'Invalid request: container is a container name or id, tail 1-' + MAX_LOG_LINES + '.',
    async (args: z.infer<typeof logsSchema>) => {
      const reply = await api('GET', c(args.container) + '/logs?stdout=1&stderr=1&tail=' + args.tail);
      if (reply.status < 200 || reply.status >= 300) throw replyError(reply, 'container');
      const text = demuxLogs(reply.body);
      return dataResult('docker logs of ' + args.container, tail(text.trimEnd(), LOG_RETURN_BYTES));
    });

  tool('docker_stats', 'Show Docker container stats',
    'One sample of a running container: CPU %, memory, network and block I/O, process count.',
    oneSchema, 'Invalid request: container is a container name or id.',
    async (args: z.infer<typeof oneSchema>) => {
      // stream=false returns one sample that already includes the previous one, so CPU % can be computed.
      const s = obj(await get(c(args.container) + '/stats?stream=false', 'container'));
      const cpu = obj(s.cpu_stats);
      const pre = obj(s.precpu_stats);
      const cpuTotal = num(obj(cpu.cpu_usage).total_usage) ?? 0;
      const preTotal = num(obj(pre.cpu_usage).total_usage) ?? 0;
      const sys = (num(cpu.system_cpu_usage) ?? 0) - (num(pre.system_cpu_usage) ?? 0);
      const cpus = num(cpu.online_cpus) ?? 1;
      const cpuPercent = sys > 0 && cpuTotal >= preTotal ? Math.round(((cpuTotal - preTotal) / sys) * cpus * 10000) / 100 : undefined;
      const mem = obj(s.memory_stats);
      const memStats = obj(mem.stats);
      const cache = num(memStats.inactive_file) ?? num(memStats.cache) ?? 0;
      const usage = num(mem.usage) !== undefined ? Math.max(0, num(mem.usage)! - cache) : undefined;
      let rx = 0;
      let txBytes = 0;
      for (const net of Object.values(obj(s.networks))) {
        rx += num(obj(net).rx_bytes) ?? 0;
        txBytes += num(obj(net).tx_bytes) ?? 0;
      }
      let readBytes = 0;
      let writeBytes = 0;
      const blk = obj(s.blkio_stats).io_service_bytes_recursive;
      for (const entry of Array.isArray(blk) ? blk : []) {
        const e = obj(entry);
        const op = str(e.op, 10)?.toLowerCase();
        if (op === 'read') readBytes += num(e.value) ?? 0;
        if (op === 'write') writeBytes += num(e.value) ?? 0;
      }
      return dataResult('docker stats of ' + args.container, {
        cpu_percent: cpuPercent,
        memory_bytes: usage,
        memory_limit_bytes: num(mem.limit),
        memory_percent: usage !== undefined && num(mem.limit) ? Math.round((usage / num(mem.limit)!) * 10000) / 100 : undefined,
        network_rx_bytes: rx,
        network_tx_bytes: txBytes,
        block_read_bytes: readBytes,
        block_write_bytes: writeBytes,
        pids: num(obj(s.pids_stats).current),
      });
    });

  tool('docker_inspect', 'Inspect a Docker container',
    'State, restart policy, health, image, command, mounts, ports and networks of a container. Environment values are never returned, only their names.',
    oneSchema, 'Invalid request: container is a container name or id.',
    async (args: z.infer<typeof oneSchema>) => {
      const i = obj(await get(c(args.container) + '/json', 'container'));
      const state = obj(i.State);
      const config = obj(i.Config);
      const host = obj(i.HostConfig);
      const cmd = [
        ...(Array.isArray(config.Entrypoint) ? config.Entrypoint : []),
        ...(Array.isArray(config.Cmd) ? config.Cmd : []),
      ].filter((a): a is string => typeof a === 'string').slice(0, 50).map(maskArg);
      return dataResult('docker inspect of ' + args.container, {
        id: str(i.Id, 12),
        name: str(i.Name, 200)?.replace(/^[/]/, ''),
        image: str(config.Image, 200),
        created: str(i.Created, 60),
        state: {
          status: str(state.Status, 30),
          running: state.Running === true,
          exit_code: num(state.ExitCode),
          error: str(state.Error, 500),
          oom_killed: state.OOMKilled === true,
          started_at: str(state.StartedAt, 60),
          finished_at: str(state.FinishedAt, 60),
          health: str(obj(state.Health).Status, 30),
        },
        restart_count: num(i.RestartCount),
        restart_policy: str(obj(host.RestartPolicy).Name, 30),
        command: cmd,
        env_names: (Array.isArray(config.Env) ? config.Env : [])
          .filter((e): e is string => typeof e === 'string')
          .map((e) => e.split('=')[0]!.slice(0, 100))
          .slice(0, 200),
        labels: redactByKey(obj(config.Labels)),
        mounts: (Array.isArray(i.Mounts) ? i.Mounts : []).slice(0, 50).map((m) => {
          const mount = obj(m);
          return { type: str(mount.Type, 20), source: str(mount.Source, 300), destination: str(mount.Destination, 300), rw: mount.RW === true };
        }),
        ports: redactByKey(obj(obj(i.NetworkSettings).Ports)),
        networks: Object.keys(obj(obj(i.NetworkSettings).Networks)).slice(0, 20),
      });
    });

  const lifecycle = (
    name: 'docker_restart' | 'docker_stop' | 'docker_start',
    verb: 'restart' | 'stop' | 'start',
    title: string,
    description: string,
  ): void => {
    const schema = verb === 'start' ? oneSchema : stopSchema;
    tool(name, title, description, schema, 'Invalid request: container is a container name or id' +
      (verb === 'start' ? '.' : ', timeout_seconds 0-300.'),
    async (args: { container: string; timeout_seconds?: number }) => {
      const wait = args.timeout_seconds ?? 0;
      const query = verb === 'start' ? '' : '?t=' + wait;
      // Docker waits up to t seconds before killing, so the request may take that long.
      const reply = await api('POST', c(args.container) + '/' + verb + query, REQUEST_TIMEOUT_MS + wait * 1000);
      if (reply.status === 304) return dataResult('docker ' + verb, { container: args.container, result: 'already ' + (verb === 'start' ? 'running' : 'stopped') });
      if (reply.status < 200 || reply.status >= 300) throw replyError(reply, 'container');
      return dataResult('docker ' + verb, { container: args.container, result: verb === 'stop' ? 'stopped' : verb === 'start' ? 'started' : 'restarted' });
    });
  };

  lifecycle('docker_restart', 'restart', 'Restart a Docker container',
    'Restart a container, giving it timeout_seconds (default 10) to stop. Requires approval.');
  lifecycle('docker_stop', 'stop', 'Stop a Docker container',
    'Stop a container, giving it timeout_seconds (default 10) before it is killed. Requires approval.');
  lifecycle('docker_start', 'start', 'Start a Docker container', 'Start a stopped container. Requires approval.');

  tool('docker_prune', 'Prune Docker objects',
    'Delete unused objects of ONE kind, chosen explicitly: stopped containers, dangling images (all unused images with all_images=true), or unused volumes, whose data is lost. Requires approval.',
    pruneSchema, 'Invalid prune: target is containers, images or volumes.',
    async (args: z.infer<typeof pruneSchema>) => {
      let apiPath = '/' + args.target + '/prune';
      if (args.target === 'images') apiPath += '?filters=' + encodeURIComponent(JSON.stringify({ dangling: [args.all_images ? 'false' : 'true'] }));
      const reply = await api('POST', apiPath, 120_000);
      if (reply.status < 200 || reply.status >= 300) throw replyError(reply, args.target);
      const r = obj(json(reply));
      const deleted = r.ContainersDeleted ?? r.ImagesDeleted ?? r.VolumesDeleted;
      const list = (Array.isArray(deleted) ? deleted : []).map((d) =>
        typeof d === 'string' ? d.slice(0, 80) : str(obj(d).Deleted, 80) ?? str(obj(d).Untagged, 200));
      return dataResult('docker prune ' + args.target, {
        target: args.target,
        deleted_count: list.length,
        deleted: list.slice(0, 50),
        space_reclaimed_bytes: num(r.SpaceReclaimed),
      });
    });

  const compose = async (projectDir: string, args: string[]): Promise<ToolResult> => {
    const workspace = resolveWorkspace(env);
    const dir = confinePath(workspace, projectDir, 'dir', 'project_dir');
    const run = await runCli('docker', ['compose', ...args], { cwd: dir, env: childEnv(env), timeoutMs: composeTimeoutMs });
    if (run.code !== 0) return errorResult(cliFailure('docker compose', run));
    // compose reports progress on stderr.
    return dataResult('docker compose ' + args[0], {
      project_dir: shown(workspace, dir),
      output: tail((run.stderr + NL + run.stdout).trim(), 4000),
    });
  };

  tool('docker_compose_up', 'Start a Compose project',
    'docker compose up -d in a directory of the workspace, optionally only some services or with --build. Requires approval.',
    composeUpSchema, 'Invalid request: project_dir is a directory in the workspace, services are service names.',
    async (args: z.infer<typeof composeUpSchema>) =>
      compose(args.project_dir, ['up', '-d', ...(args.build ? ['--build'] : []), ...(args.services ?? [])]));

  tool('docker_compose_down', 'Stop and remove a Compose project',
    'docker compose down in a directory of the workspace: stops and removes its containers and networks, and with remove_volumes its volumes and their data. Requires approval.',
    composeDownSchema, 'Invalid request: project_dir is a directory in the workspace.',
    async (args: z.infer<typeof composeDownSchema>) =>
      compose(args.project_dir, ['down', ...(args.remove_volumes ? ['--volumes'] : [])]));
}

async function main(): Promise<void> {
  const endpoint = resolveDockerEndpoint(process.env);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerDockerTools(server, createDockerApi(endpoint));
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('DOCKER_') ? error.message : 'Docker startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
