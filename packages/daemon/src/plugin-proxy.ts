/**
 * The network guard for plugins (part 2, feature 103).
 *
 * Each plugin process is started with HTTP_PROXY and HTTPS_PROXY (and the
 * lower-case spellings, and NODE_USE_ENV_PROXY=1 for Node's own fetch) set to
 * a proxy of its own on 127.0.0.1. The proxy lets a request through only to a
 * host the plugin's approved manifest lists:
 *
 *   - CONNECT host:port (HTTPS, and anything else tunnelled) is answered 403
 *     unless hostAllowed(); allowed tunnels are piped both ways, untouched.
 *   - A plain-HTTP request with an absolute URI (GET http://host/...) is
 *     forwarded the same way; anything else is 400.
 *
 * WHAT THIS IS NOT: a sandbox. It only stops HTTP clients that honour the
 * proxy variables (most do: curl, Python requests, Go's net/http, axios with
 * the defaults, Node's fetch with NODE_USE_ENV_PROXY). Code that opens its
 * own sockets, resolves its own DNS or unsets the variables is not stopped.
 * Real isolation needs the OS (a network namespace, a firewall rule, a
 * container). docs/PLUGIN-PERMISSIONS.md says so too.
 */
import * as http from 'http';
import * as net from 'net';
import { logger } from './logger';
import { hostAllowed, type NetworkPermission } from './plugin-permissions';

const CRLF = String.fromCharCode(13, 10);

/** The environment that points a process at a proxy. */
export function proxyEnv(url: string): Record<string, string> {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    // Node 24+ honours the variables for fetch and http only with this on.
    NODE_USE_ENV_PROXY: '1',
    // Nothing bypasses it.
    NO_PROXY: '',
    no_proxy: '',
  };
}

/** Split "host:port" or "[v6]:port" from a CONNECT line. */
export function parseConnectTarget(target: string): { host: string; port: number } | undefined {
  const value = target.trim();
  let host: string;
  let portText: string;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1 || value[close + 1] !== ':') return undefined;
    host = value.slice(1, close);
    portText = value.slice(close + 2);
  } else {
    const colon = value.lastIndexOf(':');
    if (colon <= 0) return undefined;
    host = value.slice(0, colon);
    portText = value.slice(colon + 1);
  }
  if (!new RegExp('^[0-9]{1,5}$').test(portText)) return undefined;
  const port = Number(portText);
  if (port < 1 || port > 65535 || host === '') return undefined;
  return { host, port };
}

export type ProxyConnector = (port: number, host: string) => net.Socket;

export interface PluginProxyOptions {
  /** Opens the upstream connection; tests point it at a local server. */
  connect?: ProxyConnector;
  /** Called on every refusal, for tests and the log. */
  onRefused?: (host: string, port: number) => void;
}

function refusal(status: number, text: string): string {
  return `HTTP/1.1 ${status} ${text}` + CRLF + 'Content-Length: 0' + CRLF + 'Connection: close' + CRLF + CRLF;
}

export class PluginNetworkProxy {
  private server: http.Server | undefined;
  private port = 0;
  private readonly sockets = new Set<net.Socket>();
  private readonly connect: ProxyConnector;

  constructor(
    readonly plugin: string,
    private readonly network: NetworkPermission,
    private readonly options: PluginProxyOptions = {},
  ) {
    this.connect = options.connect ?? ((port, host) => net.connect(port, host));
  }

  /** http://127.0.0.1:<port>, once started. */
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  allows(host: string, port: number): boolean {
    return hostAllowed(host, port, this.network);
  }

  private refused(host: string, port: number): void {
    logger.warn('Plugin network request refused: host not in its manifest', { plugin: this.plugin, host, port });
    try {
      this.options.onRefused?.(host, port);
    } catch {
      // A test hook must not break the proxy.
    }
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = http.createServer((req, res) => this.forward(req, res));
    server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => this.tunnel(req, client, head));
    server.on('connection', (socket: net.Socket) => this.track(socket));
    server.on('clientError', (_err, socket) => socket.destroy());
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => logger.warn('Plugin proxy error', { plugin: this.plugin, reason: err.message }));
    this.server = server;
    this.port = (server.address() as net.AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    this.track(client);
    client.on('error', () => client.destroy());
    const target = parseConnectTarget(req.url ?? '');
    if (target === undefined) {
      client.end(refusal(400, 'Bad Request'));
      return;
    }
    if (!this.allows(target.host, target.port)) {
      this.refused(target.host, target.port);
      client.end(refusal(403, 'Forbidden'));
      return;
    }
    const upstream = this.connect(target.port, target.host);
    this.track(upstream);
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established' + CRLF + CRLF);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => {
      if (client.writable && !upstream.readable) client.end(refusal(502, 'Bad Gateway'));
      else client.destroy();
    });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }
    const port = url.port === '' ? 80 : Number(url.port);
    const host = url.hostname;
    if (!this.allows(host, port)) {
      this.refused(host, port);
      res.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (name.startsWith('proxy-') || value === undefined) continue;
      headers[name] = value;
    }
    const upstream = http.request(
      {
        host,
        port,
        method: req.method,
        path: url.pathname + url.search,
        headers,
        createConnection: () => this.connect(port, host),
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0', Connection: 'close' });
      res.end();
    });
    req.pipe(upstream);
  }
}
