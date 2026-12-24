import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALWAYS_APPROVE, toolGate, type McpTool } from './mcp-guy';
import { FLAG_CHANGE_TOOLS } from './dev-workflow';

// Part 2, features 85, 87 and 89. Kept in its own file so parallel branches do not collide in tool-gate.test.ts.

function claimsReadOnly(name: string): McpTool {
  return { name, serverId: 'test', description: name, inputSchema: {}, readOnly: true, destructive: false };
}

const WRITES = [
  'vercel_delete_deployment', 'github_delete_environment', 'gitlab_stop_environment',
  'ld_toggle_flag', 'ld_toggle_flag_production', 'ld_rollback_flag',
  'unleash_toggle_flag', 'unleash_toggle_flag_production', 'unleash_rollback_flag',
  'gb_toggle_flag', 'gb_toggle_flag_production', 'gb_rollback_flag',
  'flagsmith_toggle_flag', 'flagsmith_toggle_flag_production', 'flagsmith_rollback_flag',
  'k8s_argo_promote', 'k8s_argo_abort', 'k8s_argo_promote_full',
];

const READS = [
  'vercel_list_previews', 'github_list_environments', 'gitlab_list_environments',
  'ld_list_flags', 'ld_flag_state', 'unleash_list_flags', 'unleash_flag_state',
  'gb_list_flags', 'gb_flag_state', 'flagsmith_list_flags', 'flagsmith_flag_state',
  'k8s_get_deployment', 'k8s_argo_rollouts_available', 'k8s_argo_rollout_status',
];

describe('toolGate: developer workflow tools', () => {
  it('always asks before every preview teardown, flag change and canary step, even one that claims to be read-only', () => {
    for (const name of WRITES) {
      assert.ok(ALWAYS_APPROVE.has(name), name);
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, true, name);
    }
  });

  it('lets the reads run without asking when declared read-only', () => {
    for (const name of READS) {
      assert.equal(ALWAYS_APPROVE.has(name), false, name);
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, false, name + ': ' + verdict.reasons.join('; '));
    }
  });

  it('every flag change tool is recorded on the incident timeline', () => {
    for (const name of WRITES.filter((n) => n.includes('flag'))) assert.ok(FLAG_CHANGE_TOOLS.has(name), name);
    assert.equal(FLAG_CHANGE_TOOLS.size, 12);
  });
});
