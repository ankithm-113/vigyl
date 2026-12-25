/**
 * Shared fixtures for the part 3 safe-execution tests (155-160). No tests here.
 */
import { EventEmitter } from 'node:events';
import type { ExecutionResult } from './executor';
import type { UnvalidatedPatch } from './supervisor';
import type { VigylConfig } from './config';
import type { PatchVerifier, SandboxRun, VerifierPatch } from './self-heal';

export const NL = String.fromCharCode(10);

/** Output that classifies as build_error and points at src/app.ts. */
export const BUILD_FAILURE = 'src/app.ts(1,1): error TS2304: Cannot find name foo.' + NL;
export const OTHER_FAILURE = 'src/app.ts(2,1): error TS2322: Type string is not assignable to type number.' + NL;

export class FakeExecutor extends EventEmitter {
  public readonly commands: string[] = [];
  private readonly queue: Array<{ exitCode: number; output: string }> = [];

  constructor(private readonly cwd: string) {
    super();
  }

  enqueue(exitCode: number, output: string): void {
    this.queue.push({ exitCode, output });
  }

  get isRunning(): boolean {
    return false;
  }

  async execute(command: string): Promise<ExecutionResult> {
    this.commands.push(command);
    const next = this.queue.shift() ?? { exitCode: 0, output: '' };
    this.emit('data', next.output);
    return { command, cwd: this.cwd, exitCode: next.exitCode, output: next.output, cleanOutput: next.output, durationMs: 1, timedOut: false, truncated: false };
  }

  kill(): void {
    /* no-op */
  }
}

export class FakeSupervisor {
  public calls = 0;
  public contexts: string[] = [];

  constructor(private readonly responses: Array<UnvalidatedPatch | undefined>) {}

  async generatePatch(_errorContext: string, codeContext: string): Promise<UnvalidatedPatch | undefined> {
    this.calls++;
    this.contexts.push(codeContext);
    return this.responses.shift();
  }
}

/** A verifier that answers from a script and records what it was given. */
export class ScriptedVerifier implements PatchVerifier {
  readonly mode = 'copy' as const;
  public readonly seen: Array<{ patches: VerifierPatch[]; command: string }> = [];

  constructor(private readonly answers: Array<Partial<SandboxRun>>, private readonly onVerify?: () => void) {}

  async verify(patches: readonly VerifierPatch[], command: string): Promise<SandboxRun> {
    this.onVerify?.();
    this.seen.push({ patches: patches.map((patch) => ({ ...patch })), command });
    const answer = this.answers.shift() ?? { passed: true, exitCode: 0 };
    return { mode: 'copy', passed: false, exitCode: 1, output: '', timedOut: false, durationMs: 1, ...answer };
  }
}

export function baseConfig(workspace: string, selfHeal: Partial<VigylConfig['self_heal']> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'sk-ant-test', model: 'test-model' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: true, cache_seconds: 60, queries: [{ name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', lower_is_worse: false }] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: true, max_retries: 3, context_lines: 80, ...selfHeal },
    monitor: {
      enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [],
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    },
    audit: { retention_days: 365 },
    incidents: { default_severity: 'SEV3', timeline_lead_minutes: 30, memory: { embeddings: false }, status_updates: { slack_webhook_url: '', webhook_url: '', next_update_minutes: 30 } },
    status_page: { title: 'Service status', history_days: 90, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as VigylConfig;
}
