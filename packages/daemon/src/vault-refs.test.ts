import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import * as winston from 'winston';

import { CONFIG_FILENAME, VigylConfigSchema, loadConfig, resetConfig } from './config';
import { createIntegrationHealthStore, probeMcpServer } from './integrations';
import { logger, redactSecrets } from './logger';
import {
  VaultRefError,
  VaultResolveError,
  parseVaultRef,
  resolveVaultEnv,
  resolveVaultRef,
  scrubResolvedSecrets,
  signV4,
  vaultDoctorOutcome,
  vaultRefError,
} from './vault-refs';

const NL = String.fromCharCode(10);
const isWindows = process.platform === 'win32';

/** A secret-like value built at run time, so no token-shaped literal is in the source. */
function fakeSecret(label: string): string {
  return ['vault', label, randomBytes(8).toString('hex')].join('-');
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-vault-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

async function fakeServer(reply: (req: Seen) => { status?: number; body: unknown }): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(entry);
      const out = reply(entry);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** A fake CLI: a node script that checks its arguments and prints a value. */
function fakeCli(name: string, expectArgs: string[], output: string, exitCode = 0): string {
  const file = path.join(scratch, name + '-' + randomBytes(4).toString('hex'));
  const script = [
    '#!' + process.execPath,
    'const want = ' + JSON.stringify(expectArgs) + ';',
    'const got = process.argv.slice(2);',
    'if (JSON.stringify(want) !== JSON.stringify(got)) { process.stderr.write("bad args"); process.exit(9); }',
    'process.stdout.write(' + JSON.stringify(output) + ');',
    'process.exit(' + exitCode + ');',
  ].join(NL);
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

describe('vault references: parsing', () => {
  it('accepts the four providers', () => {
    assert.deepEqual(parseVaultRef('${vault:op:op://Prod/Stripe/api key}'), { provider: 'op', ref: 'op://Prod/Stripe/api key' });
    assert.deepEqual(parseVaultRef('${vault:vault:secret/payments/stripe#api_key}'), { provider: 'vault', mount: 'secret', path: 'payments/stripe', key: 'api_key' });
    assert.deepEqual(parseVaultRef('${vault:doppler:STRIPE_KEY}'), { provider: 'doppler', name: 'STRIPE_KEY' });
    assert.deepEqual(parseVaultRef('${vault:aws-sm:prod/stripe#key}'), { provider: 'aws-sm', secretId: 'prod/stripe', key: 'key' });
    assert.deepEqual(parseVaultRef('${vault:aws-sm:arn:aws:secretsmanager:eu-west-1:111122223333:secret:prod-AbCd}'), {
      provider: 'aws-sm', secretId: 'arn:aws:secretsmanager:eu-west-1:111122223333:secret:prod-AbCd', region: 'eu-west-1',
    });
  });

  it('rejects an unknown provider and malformed references with a clear message', () => {
    assert.throws(() => parseVaultRef('${vault:keychain:x}'), (e: Error) => e instanceof VaultRefError && /unknown vault provider "keychain"/.test(e.message));
    for (const bad of [
      'prefix ${vault:doppler:X}', '${vault:doppler:X} suffix', '${vault:op:vault/item/field}', '${vault:op:op://a/../b}',
      '${vault:vault:secret/../x#k}', '${vault:vault:secret/x}', '${vault:doppler:A-B}', '${vault:aws-sm:a b}', '${vault:doppler:}',
    ]) {
      assert.ok(vaultRefError(bad), bad);
    }
    assert.equal(vaultRefError('${OPENAI_API_KEY}'), undefined);
    assert.equal(vaultRefError('plain'), undefined);
  });

  it('the config rejects an unknown provider, so startup stops', () => {
    const servers = VigylConfigSchema.shape.mcp_servers;
    assert.equal(servers.safeParse([{ name: 'a', command: 'x', env: { K: '${vault:doppler:K}' } }]).success, true);
    const bad = servers.safeParse([{ name: 'a', command: 'x', env: { K: '${vault:keychain:K}' } }]);
    assert.equal(bad.success, false);
    assert.match(JSON.stringify(bad.error?.issues), /unknown vault provider/);

    const dir = fs.mkdtempSync(path.join(scratch, 'cfg-'));
    const file = path.join(dir, CONFIG_FILENAME);
    fs.writeFileSync(file, JSON.stringify({
      workspace_root: dir,
      telegram: { bot_token: '123456789:' + 'A'.repeat(35), allowed_chat_ids: [42] },
      anthropic: { api_key: ['sk', 'ant', 'test', 'value'].join('-') },
      mcp_servers: [{ name: 'stripe', command: 'x', env: { STRIPE_KEY: '${vault:onepass:op://a/b/c}' } }],
    }));
    resetConfig();
    assert.throws(() => loadConfig(file), /unknown vault provider "onepass"/);
    resetConfig();
  });
});

describe('vault references: resolving', () => {
  it('HashiCorp Vault KV v2: token in the header, value from data.data', async () => {
    const value = fakeSecret('kv');
    const token = fakeSecret('token');
    const server = await fakeServer(() => ({ body: { data: { data: { api_key: value }, metadata: {} } } }));
    try {
      const got = await resolveVaultRef(parseVaultRef('${vault:vault:secret/payments/stripe#api_key}'), {
        env: { VAULT_ADDR: server.url, VAULT_TOKEN: token, VAULT_NAMESPACE: 'team-a' },
      });
      assert.equal(got, value);
      assert.equal(server.seen[0]!.url, '/v1/secret/data/payments/stripe');
      assert.equal(server.seen[0]!.headers['x-vault-token'], token);
      assert.equal(server.seen[0]!.headers['x-vault-namespace'], 'team-a');
    } finally {
      await server.close();
    }
  });

  it('Vault: refuses plain http off loopback and a missing token, naming only variables', async () => {
    const ref = parseVaultRef('${vault:vault:secret/x#k}');
    await assert.rejects(resolveVaultRef(ref, { env: { VAULT_ADDR: 'http://vault.example.com', VAULT_TOKEN: 't0ken-value' } }), /must use https/);
    await assert.rejects(resolveVaultRef(ref, { env: { VAULT_ADDR: 'https://vault.example.com' } }), /VAULT_TOKEN is not set/);
  });

  it('AWS Secrets Manager: a signed GetSecretValue, JSON key picked', async () => {
    const value = fakeSecret('sm');
    const secretKey = fakeSecret('aws');
    const server = await fakeServer(() => ({ body: { SecretString: JSON.stringify({ key: value, other: 'x' }) } }));
    try {
      const got = await resolveVaultRef(parseVaultRef('${vault:aws-sm:prod/stripe#key}'), {
        env: { AWS_REGION: 'eu-west-1', AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: secretKey },
        awsSmEndpoint: server.url + '/',
      });
      assert.equal(got, value);
      const req = server.seen[0]!;
      assert.equal(req.headers['x-amz-target'], 'secretsmanager.GetSecretValue');
      assert.match(String(req.headers.authorization), new RegExp('Credential=AKIDTEST/[0-9]{8}/eu-west-1/secretsmanager/aws4_request'));
      assert.deepEqual(JSON.parse(req.body), { SecretId: 'prod/stripe' });
      assert.ok(!JSON.stringify(req.headers).includes(secretKey));
    } finally {
      await server.close();
    }
  });

  it('AWS: the signer reproduces the AWS documented example signature', () => {
    const headers = signV4({
      method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body: '',
      region: 'us-east-1', service: 'iam', accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG+bPxRfiCYEXAMPLEKEY'].join('/'), now: Date.UTC(2015, 7, 30, 12, 36, 0),
    });
    assert.match(headers.Authorization!, new RegExp('Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$'));
  });

  it('1Password: runs op read through execFile', { skip: isWindows }, async () => {
    const value = fakeSecret('op');
    const op = fakeCli('op', ['read', '--no-newline', 'op://Prod/Stripe/api key'], value);
    assert.equal(await resolveVaultRef(parseVaultRef('${vault:op:op://Prod/Stripe/api key}'), { env: process.env, commands: { op }, timeoutMs: 5000 }), value);
  });

  it('Doppler: runs doppler secrets get --plain and drops the trailing newline', { skip: isWindows }, async () => {
    const value = fakeSecret('doppler');
    const doppler = fakeCli('doppler', ['secrets', 'get', 'STRIPE_KEY', '--plain'], value + NL);
    assert.equal(await resolveVaultRef(parseVaultRef('${vault:doppler:STRIPE_KEY}'), { env: process.env, commands: { doppler }, timeoutMs: 5000 }), value);
  });

  it('a failing CLI is reported by exit code, without its output', { skip: isWindows }, async () => {
    const leaked = fakeSecret('leak');
    const op = fakeCli('op', ['read', '--no-newline', 'op://a/b/c'], leaked, 3);
    await assert.rejects(
      resolveVaultRef(parseVaultRef('${vault:op:op://a/b/c}'), { env: process.env, commands: { op }, timeoutMs: 5000 }),
      (e: Error) => e instanceof VaultResolveError && /exit code 3/.test(e.message) && !e.message.includes(leaked),
    );
    await assert.rejects(
      resolveVaultRef(parseVaultRef('${vault:op:op://a/b/c}'), { env: process.env, commands: { op: path.join(scratch, 'missing-op') }, timeoutMs: 5000 }),
      /not found on PATH/,
    );
  });
});

describe('vault references: never kept, always redacted', () => {
  it('resolveVaultEnv replaces only the references and redacts every resolved value', async () => {
    const value = fakeSecret('env');
    const server = await fakeServer(() => ({ body: { data: { data: { k: value } } } }));
    try {
      const env = await resolveVaultEnv('stripe', { PLAIN: 'kept', KEY: '${vault:vault:secret/x#k}' }, { env: { VAULT_ADDR: server.url, VAULT_TOKEN: 'tok-value' } });
      assert.deepEqual(env, { PLAIN: 'kept', KEY: value });
    } finally {
      await server.close();
    }

    // A log line containing the value is redacted, through the real logger format.
    const sink = new PassThrough();
    const lines: string[] = [];
    sink.on('data', (chunk: Buffer) => lines.push(chunk.toString('utf8')));
    const transport = new winston.transports.Stream({ stream: sink });
    logger.add(transport);
    try {
      logger.warn('server said ' + value, { detail: 'echo ' + value, nested: { inner: [value] } });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      logger.remove(transport);
    }
    const written = lines.join('');
    assert.ok(written.includes('[REDACTED]'), written);
    assert.ok(!written.includes(value), 'resolved value reached a log line');
    assert.ok(!JSON.stringify(redactSecrets({ msg: value })).includes(value));
    const scrubbed = scrubResolvedSecrets({ content: [{ type: 'text', text: 'token is ' + value }] });
    assert.equal(scrubbed.content[0]!.text, 'token is [REDACTED]');
  });

  it('a resolution failure leaves that server not configured, naming no value', async () => {
    await assert.rejects(
      resolveVaultEnv('payments', { STRIPE_KEY: '${vault:vault:secret/x#k}' }, { env: {} }),
      (e: Error) => e instanceof VaultResolveError &&
        e.message === 'payments is not configured: the vault vault reference in STRIPE_KEY could not be resolved: VAULT_ADDR is not set',
    );
  });

  it('end to end: the server process gets the value; nothing in the workspace ever holds it', { skip: isWindows }, async () => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'ws-'));
    const proof = fs.mkdtempSync(path.join(scratch, 'proof-'));
    const value = fakeSecret('e2e');
    const vault = await fakeServer(() => ({ body: { data: { data: { k: value } } } }));
    const saved = { addr: process.env.VAULT_ADDR, token: process.env.VAULT_TOKEN };
    process.env.VAULT_ADDR = vault.url;
    process.env.VAULT_TOKEN = 'tok-' + randomBytes(6).toString('hex');
    const logFile = path.join(workspace, '.vigyl', 'logs', 'daemon.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stream = fs.createWriteStream(logFile);
    const transport = new winston.transports.Stream({ stream });
    logger.add(transport);
    try {
      // A "server" that records a hash of what it was given, then exits: the
      // daemon's MCP client then fails to connect, which is the point.
      const fakeServerScript = path.join(proof, 'server.js');
      fs.writeFileSync(fakeServerScript, [
        'const crypto = require("crypto");',
        'require("fs").writeFileSync(' + JSON.stringify(path.join(proof, 'hash')) + ', crypto.createHash("sha256").update(process.env.STRIPE_KEY || "").digest("hex"));',
        'process.stderr.write("echo " + process.env.STRIPE_KEY);',
        'process.exit(1);',
      ].join(NL));
      const config = { name: 'stripe', command: process.execPath, args: [fakeServerScript], env: { STRIPE_KEY: '${vault:vault:secret/x#k}' } };
      const servers = [config, { name: 'broken', command: process.execPath, args: [fakeServerScript], env: { STRIPE_KEY: '${vault:doppler:NOPE}' } }];
      const health = createIntegrationHealthStore(workspace, servers);

      const probe = await probeMcpServer(config, { timeoutMs: 8000 });
      assert.equal(probe.ok, false);
      if (!probe.ok) {
        health.record('stripe', { ok: false, error: probe.error + ' ' + value });
        logger.warn('MCP server failed to connect', { server: 'stripe', error: probe.error, echoed: value });
      }
      assert.equal(fs.readFileSync(path.join(proof, 'hash'), 'utf8'), createHash('sha256').update(value).digest('hex'));

      // The doppler CLI is not on this PATH: that server is not configured, and says why.
      const savedPath = process.env.PATH;
      process.env.PATH = scratch;
      let broken: Awaited<ReturnType<typeof probeMcpServer>>;
      try {
        broken = await probeMcpServer(servers[1]!, { timeoutMs: 8000 });
      } finally {
        process.env.PATH = savedPath;
      }
      assert.equal(broken.ok, false);
      if (!broken.ok) assert.match(broken.error, /broken is not configured: the doppler vault reference in STRIPE_KEY/);
    } finally {
      logger.remove(transport);
      await new Promise<void>((resolve) => stream.end(() => resolve()));
      await vault.close();
      if (saved.addr === undefined) delete process.env.VAULT_ADDR; else process.env.VAULT_ADDR = saved.addr;
      if (saved.token === undefined) delete process.env.VAULT_TOKEN; else process.env.VAULT_TOKEN = saved.token;
    }
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(workspace);
    assert.ok(files.length >= 2, 'expected the log and integrations.json in the workspace: ' + files.join(', '));
    for (const file of files) assert.ok(!fs.readFileSync(file, 'utf8').includes(value), file + ' holds the resolved value');
  });
});

describe('vigyl doctor: vault providers', () => {
  const servers: Array<{ name: string; enabled?: boolean; env: Record<string, string> }> = [
    { name: 'a', env: { K: '${vault:op:op://a/b/c}', L: '${vault:vault:secret/x#k}' } },
    { name: 'b', env: { M: '${vault:aws-sm:prod/x}', N: '${vault:doppler:N}' } },
    { name: 'off', enabled: false, env: { K: '${vault:doppler:Z}' } },
  ];

  it('passes with no references', () => {
    assert.equal(vaultDoctorOutcome([{ name: 'x', env: { A: '${A}' } }], {}).status, 'pass');
  });

  it('names what is missing, never a value', () => {
    const token = fakeSecret('doctor');
    const outcome = vaultDoctorOutcome(servers, { VAULT_ADDR: 'https://v', VAULT_TOKEN: token }, (c) => c === 'op');
    assert.equal(outcome.status, 'warn');
    assert.deepEqual(outcome.fix, ['doppler: the Doppler CLI is not on PATH', 'aws-sm: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION not set']);
    assert.ok(!JSON.stringify(outcome).includes(token));
  });

  it('passes when every provider is available', () => {
    const outcome = vaultDoctorOutcome(servers, {
      VAULT_ADDR: 'https://v', VAULT_TOKEN: 'x', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', AWS_REGION: 'us-east-1',
    }, () => true);
    assert.equal(outcome.status, 'pass');
    assert.ok(outcome.detail.includes('4 reference(s) via aws-sm, doppler, op, vault'), outcome.detail);
  });
});
