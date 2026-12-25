/**
 * Part 3: `vigyl mcp gateway` and `vigyl mcp add` edit vigyl.config.json the
 * safe way: the gateway on loopback, a registry entry disabled and trusting nothing.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { VigylConfig } from '@vigylx/daemon';
import { gatewayClientSnippet, mcpAdd, mcpGateway } from './mcp-hub';
import { closedTerminal, setPromptTerminal } from '../prompt';

let dir: string;
let file: string;
const quiet = { log: console.log, error: console.error };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p3-cli-'));
  file = path.join(dir, 'vigyl.config.json');
  fs.writeFileSync(file, JSON.stringify({ workspace_root: dir, mcp_servers: [] }), { mode: 0o600 });
  console.log = () => undefined;
  console.error = () => undefined;
});
afterEach(() => {
  console.log = quiet.log;
  console.error = quiet.error;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('vigyl mcp gateway / add (part 3)', () => {
  it('turns the gateway on at 127.0.0.1, keeps the file mode, and turns it off', () => {
    assert.equal(mcpGateway({ configPath: file, port: '9001' }), 0);
    assert.deepEqual(read()['mcp_gateway'], { enabled: true, host: '127.0.0.1', port: 9001 });
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(mcpGateway({ configPath: file, disable: true }), 0);
    assert.equal((read()['mcp_gateway'] as Record<string, unknown>)['enabled'], false);
    assert.equal(mcpGateway({ configPath: file, port: '99999' }), 1);
    assert.ok(gatewayClientSnippet(8476).includes('http://127.0.0.1:8476/mcp'));
    assert.ok(gatewayClientSnippet(8476).includes('${VIGYL_GATEWAY_KEY}'), 'the snippet names a variable, never a key');
  });

  it('adds a registry remote disabled, trusting nothing, and refuses a deleted one', async () => {
    const answer = (status: string) => async () =>
      new Response(JSON.stringify({
        server: { name: 'com.acme/tools', description: 'Acme', version: '2.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] },
        _meta: { 'io.modelcontextprotocol.registry/official': { status } },
      }), { status: 200 });
    const loadConfig = () => ({ workspace_root: dir, mcp_servers: [] }) as unknown as VigylConfig;
    assert.equal(await mcpAdd('com.acme/tools', { configPath: file, loadConfig, fetch: answer('active'), yes: true }), 0);
    assert.deepEqual(read()['mcp_servers'], [{ name: 'tools', url: 'https://mcp.acme.example/mcp', oauth: {}, enabled: false, trust_tools: [] }]);
    assert.equal(await mcpAdd('com.acme/tools', { configPath: file, loadConfig, fetch: answer('active'), yes: true }), 1, 'a name already taken');
    assert.equal(await mcpAdd('com.acme/tools', { configPath: file, loadConfig, fetch: answer('deleted'), yes: true, name: 'other' }), 1);
    assert.equal((read()['mcp_servers'] as unknown[]).length, 1);
  });

  it('with a closed stdin and no --yes, adds nothing', async () => {
    const answer = async () =>
      new Response(JSON.stringify({
        server: { name: 'com.acme/tools', description: 'Acme', version: '2.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
      }), { status: 200 });
    const loadConfig = () => ({ workspace_root: dir, mcp_servers: [] }) as unknown as VigylConfig;
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await mcpAdd('com.acme/tools', { configPath: file, loadConfig, fetch: answer }), 1);
    } finally {
      setPromptTerminal();
    }
    assert.deepEqual(read()['mcp_servers'], []);
  });
});
