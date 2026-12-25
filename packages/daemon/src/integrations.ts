/**
 * Integration health (Month 11 foundation, guide 2.3).
 *
 * One record per MCP server: when a tool call on it last succeeded and when
 * one last failed, with a short reason. The hub writes it after each call
 * (mcp-guy.ts); `vigyl integrations` and `vigyl doctor` read it.
 *
 * The file is <workspace>/.vigyl/integrations.json, owner-only (0600), replaced
 * atomically. A reason is cut to one short line, stripped of control bytes and
 * scrubbed of credential-shaped text and of the server's own configured env
 * values, so a token echoed back in an error cannot end up on disk.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { logger, redactSecrets } from './logger';
import {
  STARTUP_TIMEOUT_MS,
  defaultClientFactory,
  expandEnvValue,
  isEnvName,
  type McpClientFactory,
  type McpClientLike,
  type McpServerConfig,
} from './mcp-guy';
import { explainVersionRefusal, isProtocolVersion, protocolEra, type McpTransportKind, type ProtocolEra, type ProtocolInfo } from './mcp-compat';

export const INTEGRATIONS_FILENAME = 'integrations.json';

/** The longest reason kept for a failure. */
export const MAX_ERROR_CHARS = 200;

export interface IntegrationRecord {
  /** ISO time of the last tool call that came back without an error. */
  lastSuccess?: string;
  /** The last failure: when, and one short line saying why. */
  lastError?: { at: string; message: string };
  /** Part 3 feature 121: the MCP revision the server negotiated when it last connected. */
  protocol?: { version: string; era: ProtocolEra; transport: McpTransportKind; at: string };
}

export type IntegrationRecords = Record<string, IntegrationRecord>;

export type IntegrationOutcome = { ok: true } | { ok: false; error: string };

export function integrationsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', INTEGRATIONS_FILENAME);
}

/**
 * The environment variable names a server entry references: every env value
 * written as `${NAME}`. Names only; values are never returned.
 */
export function referencedEnvNames(config: Pick<McpServerConfig, 'env'>): string[] {
  const names: string[] = [];
  for (const raw of Object.values(config.env ?? {})) {
    if (typeof raw !== 'string' || !raw.startsWith('${') || !raw.endsWith('}')) continue;
    const name = raw.slice(2, -1);
    if (isEnvName(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The referenced names that are unset or empty in `env`. */
export function missingEnvNames(config: Pick<McpServerConfig, 'env'>, env: NodeJS.ProcessEnv): string[] {
  return referencedEnvNames(config).filter((name) => (env[name] ?? '').trim() === '');
}

/** One printable line, at most MAX_ERROR_CHARS, with known secret values removed. */
export function cleanReason(text: string, secrets: readonly string[] = []): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join('[redacted]');
  out = String(redactSecrets(out)).replace(/ +/g, ' ').trim();
  if (out.length > MAX_ERROR_CHARS) out = out.slice(0, MAX_ERROR_CHARS - 1) + '…';
  return out === '' ? 'failed (no reason given)' : out;
}

/** The configured env values for a server, so a reason can be scrubbed of them. */
export function configuredSecrets(config: Pick<McpServerConfig, 'env'>, env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const raw of Object.values(config.env ?? {})) {
    if (typeof raw !== 'string') continue;
    const value = expandEnvValue(raw, env);
    if (value !== undefined && value.length >= 6) values.push(value);
  }
  return values;
}

export class IntegrationHealthStore {
  /**
   * @param secretsFor the values to scrub from a server's error reasons
   *   (usually configuredSecrets of its config entry).
   */
  constructor(
    readonly file: string,
    private readonly secretsFor: (server: string) => readonly string[] = () => [],
  ) {}

  read(): IntegrationRecords {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: IntegrationRecords = {};
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value === null || typeof value !== 'object') continue;
        const entry = value as {
          lastSuccess?: unknown;
          lastError?: { at?: unknown; message?: unknown };
          protocol?: { version?: unknown; transport?: unknown; at?: unknown };
        };
        const record: IntegrationRecord = {};
        if (typeof entry.lastSuccess === 'string') record.lastSuccess = entry.lastSuccess;
        if (entry.lastError && typeof entry.lastError.at === 'string' && typeof entry.lastError.message === 'string') {
          record.lastError = { at: entry.lastError.at, message: cleanReason(entry.lastError.message) };
        }
        const protocol = entry.protocol;
        if (
          protocol &&
          typeof protocol.version === 'string' &&
          isProtocolVersion(protocol.version) &&
          (protocol.transport === 'stdio' || protocol.transport === 'streamable-http') &&
          typeof protocol.at === 'string'
        ) {
          record.protocol = { version: protocol.version, era: protocolEra(protocol.version), transport: protocol.transport, at: protocol.at };
        }
        out[name] = record;
      }
      return out;
    } catch {
      logger.warn('Ignoring an unreadable ' + INTEGRATIONS_FILENAME);
      return {};
    }
  }

  record(server: string, outcome: IntegrationOutcome, now: Date = new Date()): void {
    const records = this.read();
    const entry: IntegrationRecord = { ...records[server] };
    if (outcome.ok) entry.lastSuccess = now.toISOString();
    else entry.lastError = { at: now.toISOString(), message: cleanReason(outcome.error, this.secretsFor(server)) };
    records[server] = entry;
    this.save(records);
  }

  /** The revision a server negotiated (McpHealthRecorder.protocol). */
  protocol(server: string, info: ProtocolInfo, now: Date = new Date()): void {
    if (!isProtocolVersion(info.version)) return;
    const records = this.read();
    records[server] = { ...records[server], protocol: { version: info.version, era: protocolEra(info.version), transport: info.transport, at: now.toISOString() } };
    this.save(records);
  }

  private save(records: IntegrationRecords): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600 });
      // The mode above is subject to the umask and ignored for an existing path.
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
  }
}

/** The store the daemon writes to: scrubbing each server's reasons of its own env values. */
export function createIntegrationHealthStore(
  workspaceRoot: string,
  servers: readonly McpServerConfig[],
  env: NodeJS.ProcessEnv = process.env,
): IntegrationHealthStore {
  return new IntegrationHealthStore(integrationsPath(workspaceRoot), (server) => {
    const config = servers.find((entry) => entry.name === server);
    return config ? configuredSecrets(config, env) : [];
  });
}

export type ProbeResult =
  | { ok: true; tools: number; ms: number; protocol?: ProtocolInfo }
  | { ok: false; error: string; ms: number };

/**
 * Start a server, list its tools, stop it: "reachable" without the daemon.
 * The server gets the same environment the daemon would give it.
 */
export async function probeMcpServer(
  config: McpServerConfig,
  options: { timeoutMs?: number; factory?: McpClientFactory; env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? config.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const factory = options.factory ?? defaultClientFactory;
  const secrets = configuredSecrets(config, options.env ?? process.env);
  const started = Date.now();
  let client: McpClientLike | undefined;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    // Not unref'd: the finally below always clears it, and an unref'd deadline
    // let Node 22 end the event loop with the probe still pending (CI, v1.1.0).
    timer = setTimeout(() => reject(new Error('no answer within ' + timeoutMs + ' ms')), timeoutMs);
  });
  deadline.catch(() => undefined);
  const pending = factory(config, options.stateDir === undefined ? {} : { stateDir: options.stateDir });
  try {
    client = await Promise.race([pending, deadline]);
    const listed = await Promise.race([client.listTools(), deadline]);
    const protocol = client.negotiatedProtocol?.();
    return { ok: true, tools: listed.tools.length, ms: Date.now() - started, ...(protocol === undefined ? {} : { protocol }) };
  } catch (error) {
    const explained = explainVersionRefusal(error);
    return { ok: false, error: cleanReason(explained ?? (error as Error).message, secrets), ms: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
    if (client) await client.close().catch(() => undefined);
    // A server that connects after the deadline is closed as soon as it does.
    else pending.then((late) => late.close().catch(() => undefined), () => undefined);
  }
}
