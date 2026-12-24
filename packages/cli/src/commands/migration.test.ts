import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { installedServer, migrationCheck } from './migration';

describe('vigyl migration check', () => {
  it('runs the database server in migration-check mode, with the size database from the chosen variable', async () => {
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const code = await migrationCheck('m.sql', {
      json: true,
      databaseUrlEnv: 'PROD_RO_URL',
      env: { PROD_RO_URL: 'postgres://ro@db/app', DATABASE_URL: 'postgres://other/x', PATH: '/bin' },
      resolveServer: () => '/opt/vigyl/mcp/dist/database/index.js',
      run: async (command, args, env) => {
        calls.push({ command, args, env });
        return 2;
      },
    });
    assert.equal(code, 2);
    assert.equal(calls[0]!.command, process.execPath);
    assert.deepEqual(calls[0]!.args.slice(0, 2), ['/opt/vigyl/mcp/dist/database/index.js', 'migration-check']);
    assert.ok(calls[0]!.args.includes('--json'));
    assert.equal(calls[0]!.env.DATABASE_URL, 'postgres://ro@db/app');
  });

  it('falls back to vigyl-mcp-database on the PATH, and leaves DATABASE_URL out when the variable is unset', async () => {
    const calls: Array<{ command: string; env: NodeJS.ProcessEnv }> = [];
    await migrationCheck('m.sql', {
      env: { DATABASE_URL: 'postgres://x/y' },
      databaseUrlEnv: 'UNSET_URL',
      resolveServer: () => undefined,
      run: async (command, _args, env) => {
        calls.push({ command, env });
        return 0;
      },
    });
    assert.equal(calls[0]!.command, 'vigyl-mcp-database');
    assert.equal(calls[0]!.env.DATABASE_URL, undefined);
  });

  it('refuses a bad variable name', async () => {
    assert.equal(await migrationCheck('m.sql', { databaseUrlEnv: 'not a name', run: async () => 0 }), 1);
  });

  it('end to end against the built database server, when it is built', async (t) => {
    const server = installedServer();
    if (server === undefined) {
      t.skip('@vigylx/mcp-servers is not built here');
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-migration-'));
    try {
      const file = path.join(dir, 'm.sql');
      fs.writeFileSync(file, 'CREATE INDEX i ON orders (status);');
      const env = { ...process.env };
      delete env.DATABASE_URL;
      const { execFileSync } = await import('node:child_process');
      let code = 0;
      let out = '';
      try {
        out = execFileSync(process.execPath, [server, 'migration-check', file, '--json'], { env, encoding: 'utf8' });
      } catch (error) {
        code = (error as { status?: number }).status ?? 1;
        out = String((error as { stdout?: string }).stdout ?? '');
      }
      assert.equal(code, 2);
      assert.equal((JSON.parse(out) as { high: number }).high, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
