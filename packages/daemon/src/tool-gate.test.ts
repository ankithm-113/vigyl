import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALWAYS_APPROVE, TOOL_TIMEOUT_MS, toolGate, type McpTool } from './mcp-guy';

/** A tool that claims to be harmless: the gate must not take its word for writes. */
function claimsReadOnly(name: string): McpTool {
  return { name, serverId: 'test', description: name, inputSchema: {}, readOnly: true, destructive: false };
}

const WRITES = [
  'vercel_redeploy',
  'railway_deploy',
  'trigger_workflow',
  'create_issue',
  'datadog_post_event',
  'datadog_mute_monitor',
  'pd_acknowledge_incident',
  'pd_resolve_incident',
  'pd_create_incident',
  'grafana_create_annotation',
  'grafana_silence_alert',
  // Month 11: Docker, Helm, Terraform and Pulumi change tools.
  'docker_restart',
  'docker_stop',
  'docker_start',
  'docker_compose_up',
  'docker_prune',
  'docker_compose_down',
  'helm_upgrade',
  'helm_rollback',
  'terraform_apply',
  'pulumi_up',
  'argocd_sync',
  'argocd_sync_prune',
  'argocd_rollback',
  'k8s_scale',
  'k8s_restart',
  'k8s_patch_limits',
  'k8s_apply',
  'k8s_delete_pod',
  // Month 12: CI writes.
  'gitlab_retry_pipeline',
  'gitlab_retry_job',
  'gitlab_create_mr_note',
  'jenkins_trigger_build',
  'circleci_rerun_failed',
  'azdo_run_pipeline',
  'azdo_create_work_item',
  'gcp_run_update_traffic',
  'gcp_pubsub_publish',
  'az_vm_start',
  'az_vm_restart',
  'az_webapp_restart',
  'az_vm_deallocate',
  'az_vm_stop',
  // Month 14: tickets and incidents.
  'jira_create_issue', 'jira_add_comment', 'jira_transition',
  'linear_create_issue', 'linear_comment', 'linear_update_state',
  'og_ack_alert', 'og_add_note', 'og_close_alert',
  'iio_create_incident', 'iio_update_status',
  // Part 2 features 79-83: database writes, snapshots, restores and deletes.
  'sql_write', 'db_snapshot', 'db_restore',
  'redis_set', 'redis_expire', 'redis_del', 'redis_flushdb',
  'ch_delete_rows',
  'es_delete_by_query', 'es_delete_index',
  'mysql_write',
  'mongo_delete_many',
  'sn_create_incident', 'sn_add_work_note', 'sn_resolve_incident',
  // Month 12: CI self-heal writes.
  'rerun_failed_jobs',
  'create_pull_request',
  'gitlab_create_mr',
  // Month 15: the reaper's delete.
  'reaper_delete',
  // Part 2 features 115-120: home-lab, game server, website, app store and CDN changes.
  'pve_start', 'pve_shutdown', 'pve_reboot', 'pve_stop', 'pve_delete_snapshot',
  'truenas_scrub_start', 'truenas_snapshot_create',
  'ha_call_service',
  'pihole_disable', 'pihole_enable',
  'mc_say', 'mc_save_all', 'mc_backup', 'mc_kick', 'mc_ban', 'mc_stop',
  'wp_update_plugin', 'wp_backup',
  'play_update_rollout', 'play_halt_rollout', 'asc_pause_phased_release',
  'fastly_purge_url', 'fastly_purge_key', 'fastly_purge_all',
  'cfront_invalidate', 'cfront_invalidate_all',
  'akamai_purge_url',
  // Part 3 features 185, 186, 188.
  'vectordb_create_snapshot', 'vectordb_delete',
  'inference_load_model', 'inference_unload_model', 'inference_restart',
  'aigateway_set_budget', 'aigateway_set_rate_limit', 'aigateway_set_failover', 'aigateway_set_weights', 'aigateway_revoke_key',
];

const READS = [
  'datadog_query_metrics',
  'datadog_list_monitors',
  'datadog_list_incidents',
  'pd_list_incidents',
  'pd_get_incident',
  'pd_get_oncall',
  'pd_list_services',
  'argocd_list_apps',
  'argocd_app_status',
  // Part 2: the database reads, previews included (a preview always rolls back).
  'sql_query', 'sql_explain', 'sql_write_preview', 'sql_slow_queries', 'sql_index_advice', 'migration_check', 'db_snapshots',
  'redis_get', 'redis_scan', 'ch_query', 'es_search', 'mysql_query', 'mysql_write_preview', 'mongo_find', 'mongo_delete_preview',
  'argocd_app_diff',
  'argocd_app_history',
  'k8s_list_pods',
  'k8s_describe',
  'k8s_logs',
  'k8s_events',
  'k8s_rollout_status',
  // Part 2 features 115-120: reads run unasked.
  'pve_nodes', 'truenas_pools', 'ha_states', 'pihole_summary', 'mc_players', 'a2s_info', 'wp_plugins', 'woo_order_counts',
  'shopify_shop', 'play_tracks', 'asc_review_state', 'fastly_stats', 'cfront_distributions', 'akamai_properties',
  // Part 3 features 185, 186, 188: reads run unasked.
  'vectordb_list', 'vectordb_health', 'vectordb_probe', 'vectordb_backups',
  'inference_models', 'inference_metrics', 'inference_errors',
  'aigateway_keys', 'aigateway_budgets', 'aigateway_health', 'aigateway_failover', 'aigateway_models',
];

describe('toolGate', () => {
  for (const name of WRITES) {
    it(`always asks before ${name}, even when the server says it is read-only`, () => {
      assert.ok(ALWAYS_APPROVE.has(name));
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, true);
      assert.ok(verdict.reasons.includes('Vigyl always asks before this tool'));
    });
  }

  for (const name of READS) {
    it(`lets ${name} run without asking when it is declared read-only`, () => {
      assert.equal(ALWAYS_APPROVE.has(name), false);
      const verdict = toolGate(claimsReadOnly(name), { tool: name, serverId: 'test', args: {}, description: name });
      assert.equal(verdict.needsApproval, false, verdict.reasons.join('; '));
    });
  }

  it('asks for a read tool that does not declare itself read-only', () => {
    const tool = { ...claimsReadOnly('pd_list_services'), readOnly: false } as McpTool;
    assert.equal(toolGate(tool, { tool: 'pd_list_services', serverId: 'test', args: {}, description: 'list' }).needsApproval, true);
  });

  it('asks for a tool the daemon does not know', () => {
    assert.equal(toolGate(undefined, { tool: 'pd_delete_everything', serverId: 'test', args: {}, description: 'x' }).needsApproval, true);
  });

  it('asks when the arguments mention an operator keyword', () => {
    const verdict = toolGate(claimsReadOnly('pd_list_services'), { tool: 'pd_list_services', serverId: 'test', args: { query: 'production' }, description: 'list' }, ['production']);
    assert.equal(verdict.needsApproval, true);
  });

  it('waits longer than two 15 s server requests before giving up on a tool', () => {
    assert.ok(TOOL_TIMEOUT_MS > 2 * 15_000);
  });
});
