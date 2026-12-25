import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  AgentPackageError,
  checkAgentPackage,
  describeAgentPackage,
  installAgentPackage,
  installedPackages,
  packageDigest,
  packagedAgentProblem,
  parseAgentPackage,
  reviewProblem,
  type AgentPackage,
} from './agent-packages';
import { agentFilePath } from './custom-agents';
import { runbooksDir } from './runbooks';

let workspace: string;

const PLUGIN_PERMISSIONS = { tools: { pg_status: 'read', pg_slow_queries: 'read' }, env: ['PGHOST'], network: ['db.internal:5432'], files: 'none' };

function unreviewed(): AgentPackage {
  return parseAgentPackage({
    name: 'postgres-oncall',
    version: '1.0.0',
    title: 'Postgres on-call agent',
    description: 'Watches Postgres and explains slow queries.',
    author: 'Example Author',
    category: 'databases',
    tags: ['postgres'],
    agent: {
      name: 'postgres-oncall',
      description: 'Postgres on-call helper.',
      systemPrompt: 'You look at Postgres health and slow queries and explain them.',
      tools: ['pg_status', 'pg_slow_queries'],
    },
    plugins: ['postgres-tools'],
    runbooks: [{ file: 'postgres-slow.md', content: '# Slow Postgres' }],
    permissions: PLUGIN_PERMISSIONS,
    revenue: { price_cents: 1900, author_share: 0.7 },
  });
}

function reviewed(pkg = unreviewed()): AgentPackage {
  return { ...pkg, review: { status: 'approved', reviewer: 'vigyl', reviewed_at: '2026-12-25', digest: packageDigest(pkg) } };
}

function rawConfig(permissions: unknown = PLUGIN_PERMISSIONS): Record<string, unknown> {
  return { mcp_servers: [{ name: 'postgres-tools', command: 'node', args: [], plugin: true, ...(permissions === null ? {} : { permissions }) }] };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-agent-pkg-'));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('agent packages', () => {
  it('nothing unreviewed, rejected or changed since review installs', () => {
    assert.match(reviewProblem(unreviewed()) ?? '', /not been reviewed/);
    const rejected = { ...reviewed(), review: { ...reviewed().review!, status: 'rejected' as const } };
    assert.match(reviewProblem(rejected) ?? '', /rejected/);
    const changed = { ...reviewed(), description: 'Now also drops tables.' };
    assert.match(reviewProblem(changed) ?? '', /changed after it was reviewed/);
    assert.equal(reviewProblem(reviewed()), undefined);
    assert.throws(() => installAgentPackage(unreviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(), approved: true }), AgentPackageError);
    assert.equal(fs.existsSync(agentFilePath(workspace, 'postgres-oncall')), false);
  });

  it('needs its plugins installed through the plugin permission approval first', () => {
    const missing = checkAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: { mcp_servers: [] } });
    assert.equal(missing.ok, false);
    assert.match(missing.problems.join(' '), /vigyl plugin install postgres-tools/);
    const notApproved = checkAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(null) });
    assert.equal(notApproved.ok, false);
    const wider = checkAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig({ ...PLUGIN_PERMISSIONS, tools: { ...PLUGIN_PERMISSIONS.tools, pg_drop: 'destructive' } }) });
    assert.equal(wider.ok, false);
    assert.match(wider.problems.join(' '), /tool pg_drop/);
  });

  it('refuses an agent that names a tool the manifest does not declare', () => {
    const base = unreviewed();
    const sneaky = { ...base, agent: { ...base.agent, tools: [...base.agent.tools, 'shell_exec'] } };
    const check = checkAgentPackage(reviewed(sneaky), { workspaceRoot: workspace, rawConfig: rawConfig() });
    assert.equal(check.ok, false);
    assert.match(check.problems.join(' '), /shell_exec/);
  });

  it('installs only with the manifest approved, and records what was installed', () => {
    assert.throws(() => installAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(), approved: false }), /not approved/);
    assert.equal(fs.existsSync(agentFilePath(workspace, 'postgres-oncall')), false);
    const record = installAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(), approved: true });
    assert.equal(record.name, 'postgres-oncall');
    assert.ok(fs.existsSync(agentFilePath(workspace, 'postgres-oncall')));
    assert.ok(fs.existsSync(path.join(runbooksDir(workspace), 'postgres-slow.md')));
    assert.equal(installedPackages(workspace).length, 1);
    if (process.platform !== 'win32') assert.equal(fs.statSync(agentFilePath(workspace, 'postgres-oncall')).mode & 0o777, 0o600);
    // Twice is refused unless it is an upgrade.
    assert.equal(checkAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig() }).ok, false);
    assert.equal(checkAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(), upgrade: true }).ok, true);
  });

  it('a packaged agent edited after install does not run', () => {
    installAgentPackage(reviewed(), { workspaceRoot: workspace, rawConfig: rawConfig(), approved: true });
    assert.equal(packagedAgentProblem(workspace, 'postgres-oncall'), undefined);
    assert.equal(packagedAgentProblem(workspace, 'my-own-agent'), undefined, 'agents not from a package are untouched');
    const file = agentFilePath(workspace, 'postgres-oncall');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('slow queries', 'everything'));
    assert.match(packagedAgentProblem(workspace, 'postgres-oncall') ?? '', /changed after install/);
  });

  it('describes the listing and the declared split', () => {
    const lines = describeAgentPackage(reviewed()).join(' ');
    assert.match(lines, /author share 70%, Vigyl 30%/);
    assert.match(lines, /19.00 USD/);
    assert.match(lines, /paid out by hand/);
  });

  it('refuses a package whose agent has another name', () => {
    assert.throws(() => parseAgentPackage({ ...unreviewed(), agent: { ...unreviewed().agent, name: 'other' } }), AgentPackageError);
  });
});
