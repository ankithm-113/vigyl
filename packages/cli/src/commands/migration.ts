/**
 * `vigyl migration check <file.sql>` (part 2, feature 81): the migration guard.
 *
 * The guard itself lives in the database MCP server (@vigylx/mcp-servers),
 * so the CLI and the migration_check tool can never disagree. This runs that
 * server's `migration-check` mode as a child (execFile, no shell): the copy
 * next to the CLI when it is installed, otherwise vigyl-mcp-database on the
 * PATH. Table sizes come from the database named by --database-url-env
 * (default DATABASE_URL) when it is set. Exit 0 clean, 2 when something is high
 * risk or would block a big table, 1 on an error.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface MigrationOptions {
  json?: boolean;
  databaseUrlEnv?: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: where the database server's entry point is, or undefined for none. */
  resolveServer?: () => string | undefined;
  run?: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
}

const ENV_NAME = new RegExp('^[A-Z_][A-Z0-9_]{0,63}$');

/** dist/database/index.js of an installed @vigylx/mcp-servers, if there is one. */
export function installedServer(): string | undefined {
  try {
    const entry = path.join(path.dirname(require.resolve('@vigylx/mcp-servers/package.json')), 'dist', 'database', 'index.js');
    return fs.existsSync(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function runChild(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { stdio: 'inherit', env, shell: false, windowsHide: true });
    child.on('error', (error: NodeJS.ErrnoException) => {
      console.error(error.code === 'ENOENT'
        ? '✗ The migration guard needs @vigylx/mcp-servers (npm install -g @vigylx/mcp-servers).'
        : '✗ Could not run the migration guard.');
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function migrationCheck(file: string, options: MigrationOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const name = options.databaseUrlEnv ?? 'DATABASE_URL';
  if (!ENV_NAME.test(name)) {
    console.error('✗ --database-url-env must be an environment variable name, e.g. DATABASE_URL.');
    return 1;
  }
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.DATABASE_URL;
  if (env[name]?.trim()) childEnv.DATABASE_URL = env[name];
  const args = ['migration-check', path.resolve(file), ...(options.json === true ? ['--json'] : [])];
  const server = (options.resolveServer ?? installedServer)();
  const run = options.run ?? runChild;
  return server !== undefined ? run(process.execPath, [server, ...args], childEnv) : run('vigyl-mcp-database', args, childEnv);
}
