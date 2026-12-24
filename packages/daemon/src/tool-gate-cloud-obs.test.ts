import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALWAYS_APPROVE, toolGate, type McpTool } from './mcp-guy';

// Month 12 servers 17-20 (Cloudflare, DigitalOcean, Hetzner, Sentry, New Relic, Better Stack).
// Kept in its own file so parallel server branches do not collide in tool-gate.test.ts.

function claimsReadOnly(name: string): McpTool {
  return { name, serverId: 'test', description: name, inputSchema: {}, readOnly: true, destructive: false };
}

const WRITES = [
  'cf_create_dns', 'cf_update_dns', 'cf_purge_cache', 'cf_delete_dns', 'cf_purge_everything',
  'do_snapshot', 'do_reboot', 'do_power_on', 'do_power_off', 'do_resize',
  'hz_create_snapshot', 'hz_reboot', 'hz_poweron', 'hz_poweroff', 'hz_rebuild',
  'sentry_resolve_issue', 'sentry_ignore_issue',
];

const READS = [
  'cf_list_zones', 'cf_list_dns', 'cf_workers_deployments', 'cf_firewall_events',
  'do_list_droplets', 'do_droplet', 'do_list_snapshots',
  'hz_list_servers', 'hz_server', 'hz_list_images',
  'sentry_list_issues', 'sentry_issue', 'sentry_release_health',
  'nr_nrql', 'nr_alert_incidents', 'bs_monitors', 'bs_incidents',
];

describe('toolGate: cloud and observability servers', () => {
  it('always asks before every write and destructive tool, even one that claims to be read-only', () => {
    for (const name of WRITES) {
      assert.ok(ALWAYS_APPROVE.has(name), name);
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, true, name);
    }
  });

  it('lets the read tools run without asking when declared read-only', () => {
    for (const name of READS) {
      assert.equal(ALWAYS_APPROVE.has(name), false, name);
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, false, name + ': ' + verdict.reasons.join('; '));
    }
  });
});
