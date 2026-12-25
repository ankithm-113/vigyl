import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  AGENT_HEADER,
  AgentKeyStore,
  BUILTIN_AGENTS,
  MCP_META_AGENT,
  ON_BEHALF_HEADER,
  agentHeaders,
  agentId,
  agentKeysDir,
  agentMeta,
  approvedForLine,
  customAgentId,
  inferAuditAgent,
  isAgentId,
  verifyEd25519,
} from './agent-identity';
import { AuditLog } from './audit-log';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-agent-id-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('agent ids', () => {
  it('are agent:<name>, and a custom agent cannot take a built-in id', () => {
    assert.equal(agentId('supervisor'), 'agent:supervisor');
    assert.equal(customAgentId('supervisor'), 'agent:custom.supervisor');
    assert.notEqual(customAgentId('supervisor'), agentId('supervisor'));
    assert.ok(isAgentId('agent:mcp-guy'));
    for (const bad of ['agent:', 'agent:UPPER', 'agent:a b', 'agent:../x', 'vigyl:issuer', 'agent:_issuer', 'agent:custom.']) {
      assert.equal(isAgentId(bad), false, bad);
    }
    assert.throws(() => agentId('_issuer'));
  });
});

describe('AgentKeyStore', () => {
  it('gives every built-in agent a stable key pair and lists public keys only', () => {
    const store = new AgentKeyStore(workspace);
    const listed = store.list(['deployer']);
    assert.deepEqual(listed.map((identity) => identity.id), [...BUILTIN_AGENTS.map((name) => 'agent:' + name), 'agent:custom.deployer']);
    // A second store (another process) reads the same keys.
    const again = new AgentKeyStore(workspace).list(['deployer']);
    assert.deepEqual(again.map((identity) => identity.publicKey), listed.map((identity) => identity.publicKey));
    const text = JSON.stringify(listed);
    assert.ok(!text.includes('"d"'));
    // Every private half is on disk; none of it is in what list() returns.
    for (const file of fs.readdirSync(agentKeysDir(workspace))) {
      const d = (JSON.parse(fs.readFileSync(path.join(agentKeysDir(workspace), file), 'utf8')) as { jwk: { d: string } }).jwk.d;
      assert.ok(!text.includes(d));
    }
  });

  it('signs with the agent key and the issuer key separately', () => {
    const store = new AgentKeyStore(workspace);
    const signer = store.signer('executor');
    const data = Buffer.from('hello');
    const signature = signer.sign(data);
    assert.ok(verifyEd25519(signer.publicKey, data, signature));
    const issuer = store.issuer();
    assert.notEqual(issuer.publicKey, signer.publicKey);
    assert.equal(verifyEd25519(issuer.publicKey, data, signature), false);
    assert.equal(verifyEd25519(signer.publicKey, Buffer.from('hellO'), signature), false);
  });

  it('writes the key directory 0700 and each key file 0600', { skip: process.platform === 'win32' }, () => {
    const store = new AgentKeyStore(workspace);
    store.ensure('monitor');
    store.issuer();
    const dir = agentKeysDir(workspace);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const file of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600, file);
  });

  it('refuses a key file other users can read, without replacing it', { skip: process.platform === 'win32' }, () => {
    new AgentKeyStore(workspace).ensure('monitor');
    const file = path.join(agentKeysDir(workspace), 'monitor.json');
    const before = fs.readFileSync(file, 'utf8');
    fs.chmodSync(file, 0o644);
    assert.throws(() => new AgentKeyStore(workspace).ensure('monitor'), /read by other users/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });

  it('refuses a key file whose public key was swapped', () => {
    new AgentKeyStore(workspace).ensure('monitor');
    new AgentKeyStore(workspace).ensure('executor');
    const dir = agentKeysDir(workspace);
    const monitor = JSON.parse(fs.readFileSync(path.join(dir, 'monitor.json'), 'utf8')) as { jwk: { x: string } };
    const executor = JSON.parse(fs.readFileSync(path.join(dir, 'executor.json'), 'utf8')) as { jwk: { x: string } };
    monitor.jwk.x = executor.jwk.x;
    fs.writeFileSync(path.join(dir, 'monitor.json'), JSON.stringify(monitor), { mode: 0o600 });
    // Node refuses the pair when importing; the derived-key check is the second line of defence.
    assert.throws(() => new AgentKeyStore(workspace).ensure('monitor'), /does not match|does not hold a usable key/);
  });

  it('refuses a file that holds the id of another agent', () => {
    new AgentKeyStore(workspace).ensure('monitor');
    const dir = agentKeysDir(workspace);
    fs.copyFileSync(path.join(dir, 'monitor.json'), path.join(dir, 'executor.json'));
    assert.throws(() => new AgentKeyStore(workspace).ensure('executor'), /belongs to agent:monitor/);
  });
});

describe('agents in the audit log', () => {
  it('records the agent beside the human actor, inferred or explicit, and the chain still verifies', () => {
    const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
    log.append({ type: 'approval_granted', actor: '42', target: 'rm -r build', outcome: 'success' });
    const run = log.append({ type: 'command_run', actor: '42', target: 'rm -r build', outcome: 'success', detail: { status: 'completed' } });
    const tool = log.append({ type: 'command_run', actor: '42', target: 'github_list', outcome: 'success', detail: { status: 'tool_result', tool: 'github_list' } });
    const explicit = log.append({ type: 'approval_granted', actor: '42', target: 'deploy', outcome: 'success', agent: 'agent:custom.deployer' });
    const bogus = log.append({ type: 'command_run', actor: '42', target: 'x', outcome: 'success', agent: 'root' });
    assert.equal(log.entries()[0]?.agent, undefined, 'a human-only event has no agent');
    assert.equal(run.agent, 'agent:executor');
    assert.equal(run.actor, '42');
    assert.equal(tool.agent, 'agent:mcp-guy');
    assert.equal(explicit.agent, 'agent:custom.deployer');
    assert.equal(bogus.agent, undefined, 'a value that is not an agent id is never written');
    assert.equal(log.verify().ok, true);
    assert.deepEqual(log.list({ agent: 'agent:executor' }).map((entry) => entry.seq), [run.seq]);
  });

  it('notices an agent changed after the fact', () => {
    const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
    log.append({ type: 'command_run', actor: '42', target: 'ls', outcome: 'success' });
    const file = path.join(log.dir, log.files()[0] as string);
    const text = fs.readFileSync(file, 'utf8').replace('agent:executor', 'agent:monitor');
    fs.writeFileSync(file, text);
    assert.equal(log.verify().ok, false);
  });

  it('infers the agent from the event type', () => {
    assert.equal(inferAuditAgent('ci_heal', {}), 'agent:ci-heal');
    assert.equal(inferAuditAgent('workflow_step', {}), 'agent:workflows');
    assert.equal(inferAuditAgent('schedule', {}), 'agent:schedules');
    assert.equal(inferAuditAgent('runbook_step', {}), 'agent:playbooks');
    assert.equal(inferAuditAgent('investigation_refused', {}), 'agent:investigate');
    assert.equal(inferAuditAgent('device_added', {}), undefined);
  });
});

describe('outbound identity', () => {
  it('sends nothing unless the server opted in', () => {
    const identity = { agent: 'agent:mcp-guy', delegation: 'a.b.c' };
    assert.deepEqual(agentHeaders(identity, false), {});
    assert.equal(agentMeta(identity, false), undefined);
    assert.deepEqual(agentHeaders(identity, true), { [AGENT_HEADER]: 'agent:mcp-guy', [ON_BEHALF_HEADER]: 'a.b.c' });
    assert.equal(agentMeta({ agent: 'agent:mcp-guy' }, true)?.[MCP_META_AGENT], 'agent:mcp-guy');
    assert.deepEqual(agentHeaders({ agent: 'not an agent' }, true), {});
  });

  it('says who approved for which agent', () => {
    assert.equal(approvedForLine('42', 'agent:custom.deployer'), 'approved by 42 for agent:custom.deployer');
    assert.equal(approvedForLine('42', undefined), 'approved by 42');
  });
});
