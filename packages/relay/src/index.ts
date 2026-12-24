/**
 * @vigylx/relay: the hosted relay. See docs/RELAY.md.
 *
 * Settings come from the environment only:
 *   RELAY_SIGNING_KEY       required, 32+ characters, the same value as the billing server's
 *   PORT                    default 8080
 *   HOST                    default 0.0.0.0 (TLS is terminated by the host's proxy)
 *   TRUST_PROXY             1 behind Railway/Fly: per-IP caps use X-Forwarded-For's last hop
 *   MAX_CLIENTS_PER_ROOM    default 16
 *   MAX_CONNECTIONS_PER_IP  default 32
 *   IDLE_TIMEOUT_SECONDS    default 600
 */
import { DEFAULTS, RelayServer, type RelayServerOptions } from './server';

export { RelayServer, DEFAULTS, RELAY_PATH, SUBPROTOCOL, BEARER_PROTOCOL_PREFIX, credentialFrom } from './server';
export type { RelayServerOptions, RelayLog } from './server';
export {
  CLIENT_SIGNING_PREFIX,
  SERVER_SIGNING_PREFIX,
  claimedRole,
  claimedRoom,
  verifyClientCredential,
  verifyServerCredential,
  type ClientClaims,
  type ServerClaims,
} from './credential';

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || [...raw].some((c) => c < '0' || c > '9')) {
    throw new Error('Invalid ' + name + ': expected a positive whole number');
  }
  return value;
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): RelayServerOptions {
  const signingKey = env['RELAY_SIGNING_KEY'] ?? '';
  if (signingKey.trim().length < 32) throw new Error('RELAY_SIGNING_KEY is required (at least 32 characters)');
  const port = positive(env, 'PORT', 8080);
  if (port > 65535) throw new Error('Invalid PORT');
  const proxy = (env['TRUST_PROXY'] ?? '').trim().toLowerCase();
  return {
    signingKey,
    port,
    host: env['HOST']?.trim() || '0.0.0.0',
    trustProxy: proxy === '1' || proxy === 'true',
    maxClientsPerRoom: positive(env, 'MAX_CLIENTS_PER_ROOM', DEFAULTS.maxClientsPerRoom),
    maxConnectionsPerIp: positive(env, 'MAX_CONNECTIONS_PER_IP', DEFAULTS.maxConnectionsPerIp),
    idleMs: positive(env, 'IDLE_TIMEOUT_SECONDS', DEFAULTS.idleMs / 1000) * 1000,
  };
}

export async function main(): Promise<void> {
  let options: RelayServerOptions;
  try {
    options = optionsFromEnv();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const relay = new RelayServer(options);
  await relay.listen();
  const stop = (): void => {
    void relay.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) void main();
