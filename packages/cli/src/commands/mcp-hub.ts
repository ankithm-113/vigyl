/**
 * `vigyl mcp login|logout|search|add|gateway` (part 3, features 124, 127, 128).
 *
 *   login <name>     sign in to a remote server in the browser (OAuth 2.1, PKCE)
 *   logout <name>    forget its tokens
 *   search <query>   the official MCP Registry: versions, publisher, verification, permissions
 *   add <id>         a registry entry into vigyl.config.json, disabled, through the plugin path
 *   gateway          turn on the local MCP gateway (mcp_gateway) and say how to connect
 *
 * Nothing here approves anything, and no token is ever printed.
 */
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  ConfigError,
  DEFAULT_MCP_GATEWAY_PORT,
  MCP_GATEWAY_PATH,
  addPluginServer,
  getRegistryServer,
  installPlugin,
  loadConfig,
  loginRemoteServer,
  logoutRemoteServer,
  npmPackageOf,
  npmVersionInfo,
  pluginEntryFor,
  pluginNameFor,
  remoteEntryFor,
  removePluginDir,
  requestedPermissions,
  resolveConfigPath,
  searchMcpRegistry,
  verify,
  type NpmRunner,
  type RegistryServer,
  type VigylConfig,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface McpHubCommandOptions {
  configPath?: string;
  loadConfig?: () => VigylConfig;
  fetch?: FetchLike;
  npm?: NpmRunner;
  prompt?: (message: string) => Promise<string>;
  yes?: boolean;
  /** Opens or prints the sign-in URL (tests capture it). */
  open?: (url: string) => void;
  registry?: string;
}

function fail(err: unknown): number {
  console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
  return 1;
}

function rawConfig(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) throw new ConfigError(file + " does not exist. Run 'vigyl init' first.");
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(file + ' must contain a JSON object.');
  return raw as Record<string, unknown>;
}

/** Atomically, keeping the file's mode (it can hold keys). */
function writeConfig(file: string, raw: Record<string, unknown>): void {
  const mode = fs.statSync(file).mode & 0o777;
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(raw, null, 2) + NL, { encoding: 'utf-8', mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

async function confirmed(options: McpHubCommandOptions, question: string): Promise<boolean> {
  if (options.yes === true) return true;
  const ask = options.prompt ?? (async (message: string) => (await inquirer.prompt<{ value: string }>([{ type: 'input', name: 'value', message }])).value);
  return (await ask(question)).trim().toLowerCase() === 'yes';
}

// ---- login / logout ----------------------------------------------------------

export async function mcpLogin(name: string, options: McpHubCommandOptions & { scope?: string } = {}): Promise<number> {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    const server = (config.mcp_servers ?? []).find((entry) => entry.name === name);
    if (server === undefined) throw new Error('No MCP server called "' + name + '" in vigyl.config.json.');
    if (server.url === undefined) throw new Error(name + ' is a local server; only a remote one (url) signs in.');
    const scopes = (options.scope ?? '').split(' ').filter((s) => s !== '');
    const outcome = await loginRemoteServer(server, {
      stateDir: path.join(config.workspace_root, '.vigyl'),
      open: options.open ?? ((url) => console.log('Open this in a browser on this machine to sign in:' + NL + '  ' + url + NL)),
      ...(scopes.length > 0 ? { scopes } : {}),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    if (!outcome.ok) throw new Error('Sign-in to ' + name + ' failed: ' + outcome.error);
    console.log(chalk.green('✓ Signed in to ' + name + '.') + (outcome.scopes.length > 0 ? ' Granted: ' + outcome.scopes.join(' ') : ''));
    console.log('  Restart the daemon to connect: vigyl stop && vigyl start');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function mcpLogout(name: string, options: McpHubCommandOptions = {}): number {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    const removed = logoutRemoteServer(path.join(config.workspace_root, '.vigyl'), name);
    console.log(removed ? chalk.green('✓ Forgot the sign-in for ' + name + '.') : 'There was no sign-in stored for ' + name + '.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- search / add -----------------------------------------------------------

export function describeRegistryServer(server: RegistryServer): string[] {
  const check = verify(server);
  const how = [
    ...server.packages.map((p) => p.registryType + ' ' + p.identifier + (p.version === undefined ? '' : '@' + p.version)),
    ...server.remotes.map((r) => 'remote ' + r.type),
  ];
  const permissions = requestedPermissions(server);
  return [
    chalk.bold(server.name) + ' ' + server.version + (server.status === undefined ? '' : '  [' + server.status + ']'),
    '  ' + (server.description || '(no description)'),
    '  Publisher: ' + (check.verified ? chalk.green(check.label) : chalk.yellow(check.label)),
    '  Install:   ' + (how.length > 0 ? how.join(', ') : 'nothing installable listed'),
    '  Asks for:  ' + (permissions.length > 0 ? permissions.join('; ') : 'no settings or secrets'),
    ...(server.repository === undefined ? [] : ['  Source:    ' + server.repository]),
  ];
}

export async function mcpSearch(query: string, options: McpHubCommandOptions & { json?: boolean } = {}): Promise<number> {
  try {
    const results = await searchMcpRegistry(query, {
      ...(options.registry === undefined ? {} : { registry: options.registry }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    if (options.json === true) {
      console.log(JSON.stringify(results.map((server) => ({ ...server, verification: verify(server) })), null, 2));
      return 0;
    }
    if (results.length === 0) {
      console.log('Nothing in the registry matches "' + query + '".');
      return 0;
    }
    console.log(chalk.gray('The MCP Registry is in preview. "Verified" means only that the registry checked who owns the name.' + NL));
    for (const server of results) {
      for (const line of describeRegistryServer(server)) console.log(line);
      console.log('');
    }
    console.log(chalk.gray('Add one (disabled): vigyl mcp add <name>'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function mcpAdd(id: string, options: McpHubCommandOptions & { name?: string; version?: string } = {}): Promise<number> {
  try {
    const file = resolveConfigPath(options.configPath);
    const config = (options.loadConfig ?? (() => loadConfig(file)))();
    const raw = rawConfig(file);
    const server = await getRegistryServer(id, {
      ...(options.registry === undefined ? {} : { registry: options.registry }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.version === undefined ? {} : { version: options.version }),
    });
    const check = verify(server);
    if (check.refused !== undefined) throw new Error(check.refused);
    for (const line of describeRegistryServer(server)) console.log(line);
    console.log('');
    for (const warning of check.warnings) console.log(chalk.yellow('⚠ ' + warning));
    if (!check.verified) console.log(chalk.yellow('⚠ UNVERIFIED: add it only if you trust where it came from.'));
    const name = options.name ?? pluginNameFor(server.name);
    const pkg = npmPackageOf(server);

    if (pkg !== undefined) {
      const npm = await npmVersionInfo(pkg.identifier, pkg.version ?? server.version, options.fetch === undefined ? {} : { fetch: options.fetch });
      const entry = pluginEntryFor(server, pkg, npm, name);
      console.log('  Package:   ' + entry.package + '@' + entry.version + ' (exact; npm --ignore-scripts; checked against ' + entry.integrity.slice(0, 20) + '...)');
      console.log(chalk.yellow('  It is added disabled, as a plugin: every tool needs your approval until you trust it.'));
      if (!(await confirmed(options, 'Type yes to install ' + entry.name))) {
        console.log('Not added.');
        return 1;
      }
      const installed = await installPlugin(entry, { workspaceRoot: config.workspace_root, ...(options.npm === undefined ? {} : { npm: options.npm }) });
      try {
        writeConfig(file, addPluginServer(raw, installed.server));
      } catch (err) {
        removePluginDir(config.workspace_root, entry.name);
        throw err;
      }
      console.log(chalk.green('✓ ' + entry.name + ' installed and verified (disabled).'));
      if (entry.env.length > 0) console.log('  Put these in .env before enabling: ' + entry.env.join(', '));
      console.log('  Next: vigyl plugin enable ' + entry.name + ', then restart the daemon.');
      return 0;
    }

    const remote = remoteEntryFor(server, name);
    console.log('  Remote:    ' + String(remote['url']));
    console.log(chalk.yellow('  It is added disabled; its tools need your approval until you list them in trust_tools.'));
    if (!(await confirmed(options, 'Type yes to add ' + name))) {
      console.log('Not added.');
      return 1;
    }
    const servers = Array.isArray(raw['mcp_servers']) ? (raw['mcp_servers'] as Array<Record<string, unknown>>) : [];
    if (servers.some((entry) => entry['name'] === name)) throw new Error('mcp_servers already has a server called "' + name + '". Pass --name.');
    writeConfig(file, { ...raw, mcp_servers: [...servers, remote] });
    console.log(chalk.green('✓ ' + name + ' added (disabled).'));
    console.log('  Next: set "enabled": true for it in vigyl.config.json, then vigyl mcp login ' + name + ' if it asks you to sign in.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- gateway ---------------------------------------------------------------

export function gatewayClientSnippet(port: number): string {
  return JSON.stringify(
    { mcpServers: { vigyl: { type: 'http', url: 'http://127.0.0.1:' + port + MCP_GATEWAY_PATH, headers: { Authorization: 'Bearer ${VIGYL_GATEWAY_KEY}' } } } },
    null,
    2,
  );
}

export function mcpGateway(options: McpHubCommandOptions & { port?: string; disable?: boolean } = {}): number {
  try {
    const file = resolveConfigPath(options.configPath);
    const raw = rawConfig(file);
    const port = options.port === undefined ? DEFAULT_MCP_GATEWAY_PORT : Number(options.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port is a port number, 1 to 65535.');
    const previous = raw['mcp_gateway'] !== null && typeof raw['mcp_gateway'] === 'object' ? (raw['mcp_gateway'] as Record<string, unknown>) : {};
    if (options.disable === true) {
      writeConfig(file, { ...raw, mcp_gateway: { ...previous, enabled: false } });
      console.log(chalk.green('✓ MCP gateway turned off.') + ' Restart the daemon to apply.');
      return 0;
    }
    writeConfig(file, { ...raw, mcp_gateway: { ...previous, enabled: true, host: '127.0.0.1', port } });
    console.log(chalk.green('✓ MCP gateway on at http://127.0.0.1:' + port + MCP_GATEWAY_PATH) + ' (loopback only). Restart the daemon to apply.');
    console.log('');
    console.log('1. A key for each client (it can call tools, never approve them):');
    console.log('     vigyl api-key create --name cursor --scope mcp:gateway');
    console.log('2. In the client (Cursor, Claude Code, VS Code) add an HTTP MCP server, for example:');
    for (const line of gatewayClientSnippet(port).split(NL)) console.log('     ' + line);
    console.log('3. Calls that need approval wait for you in the Vigyl app or Telegram. docs/MCP-GATEWAY.md has the rest.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}
