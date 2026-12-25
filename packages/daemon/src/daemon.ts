/**
 * The orchestrator. One entry point — handleCommand() — wired to config,
 * executor, supervisor and the self-healing loop.
 *
 * STRUCTURED RESULTS. Every path returns a CommandResult, a discriminated
 * union on `status`. Callers switch on it. This is deliberate and it is the
 * fix for a real defect in the build guide, whose handleCommand returned a
 * human-readable string and whose Telegram bot then did
 *
 *     if (result.includes('requires your approval')) { ...ask for approval... }
 *
 * That is control flow driven by prose. It breaks when the wording changes,
 * when the message is translated, and — worse — when a command's own output
 * happens to contain the phrase, at which point a completed command is
 * presented to the user as a pending approval.
 *
 * APPROVALS. A command needing approval is stored, not re-parsed. The guide
 * re-sent `originalMessage + ' --approved'` through the LLM on approval, which
 * asks the model to parse a string no human wrote and trusts it to notice a
 * magic suffix. Here the parsed command is held in a short-lived store and
 * executed verbatim when approved, so what the user approved is exactly what
 * runs.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'fs';
import * as path from 'path';
import {
  ApprovalStore,
  approvalReasons,
  isApiOwner,
  type ApprovalDelegate,
  type ApprovalOwner,
  type ApprovalVote,
  type ApproverCheck,
  type ClaimFailure,
  type ClaimResult,
  type PendingApproval,
  type StepUpRequirement,
  type TwoPersonRequirement,
} from './hitl';
import { AgentKeyStore, approvedForLine, customAgentId, isAgentId, type OutboundIdentity } from './agent-identity';
import { TokenService } from './agent-tokens';
import { ApiKeyStore } from './api-keys';
import { PassportStore, combineWithPolicy, evaluatePassport, type PassportState } from './passports';
import { matchStepUp, stepUpReason } from './step-up';
import { TotpStore } from './totp';
import { matchTwoPerson, twoPersonReason, type TwoPersonRequest } from './two-person';
import { TeamProcess, type TeamProcessResult } from './team-process';
import type { WarRoomService } from './warroom';
import type { PendingSummary } from './handover';
import { checkMcpAccess } from './mcp-access';
import type { McpAppPage } from './mcp-ui';
import {
  McpHub,
  type McpClientFactory,
  type McpTool,
  describeTools,
  mightNeedTool,
  parseToolChoice,
  resultToText,
  toolGate,
  type McpToolCall,
  type McpCallResult,
} from './mcp-guy';
import { Executor, resolveShell } from './executor';
import { ChannelRegistry } from './channels/registry';
import { commandRisk, toolRisk } from './channels/policy';
import type { ApprovalRisk } from './channels/types';

import { SecurityError, SecurityLayer } from './security';
import { HealthMonitor, type HealthAlert, type HealthMetrics } from './health';
import { BuiltinHealth, BuiltinHealthConfigSchema, parseBuiltinHealthCommand, type BuiltinHealthOptions, type BuiltinHealthRequest } from './builtin-health';
import { HistoryStore, type HistoryEntry } from './history';
import { CommandLogStore, type StoredLog } from './log-store';
import { LOG_DIR, logger } from './logger';
import { SessionStore, type ChatKey, type SessionTurn } from './session';
import { SelfHealingLoop, type AppliedPatch, type HealResult, type PatchVerifier, type ProgressReporter, type SandboxRun, type StopReason } from './self-heal';
import { SafeExecution } from './safe-execution';
import { createSandbox } from './sandbox';
import { RunStore } from './durable-runs';
import { undoLabel, type Checkpoint } from './checkpoints';
import { configureTaskPrices, limitedProvider } from './task-limits';
import type { GuardSubject, GuardVerdict } from './guard';
import { scrubString } from './logger';
import { Supervisor, SupervisorError, isRefusal, type ParsedCommand } from './supervisor';
import { isRunTestsRequest, readRepoGuidance, repoCommandReasons } from './repo-guidance';
import { DelegationStore } from './delegations';
import {
  DEFAULT_HANDOFF_LABELS,
  HANDOFF_SKILL,
  HandoffStore,
  buildBrief,
  issueCall,
  parseHandoffCommand,
  watchHandoff,
  type CiEvidence,
  type HandoffCommand,
} from './handoff';
import { unfence } from './ci-heal';
import type { ErrorType } from './monitor';
import { AgentStateTracker, type AgentStateReporter, type AgentStateSource } from './agent-state';
import { CiHealConfigSchema, DeployWatchConfigSchema, IncidentsConfigSchema, InvestigateConfigSchema, KubernetesConfigSchema, MetricsConfigSchema, StatusPageConfigSchema, resolveLlm, type VigylConfig } from './config';
import { CiHealer, execResult, healKey, outcomeResult, parseCiCommand, parseGithubEvent, parseGitlabEvent, type CiFailureEvent } from './ci-heal';
import { InvestigationError } from './investigate';
import { buildInvestigateDeps, parseInvestigateArgument, runInvestigation, type InvestigationOutcome } from './investigate-command';
import { BillingManager, type Branding } from './billing';
import { loadOrCreateServerId, type DaemonServerFacts } from './server-identity';
import { PagerDutyEscalation, escalationSummary, type EscalationOutcome, type GiveUpEvent } from './pagerduty-escalation';
import { createProvider, type LlmProvider } from './llm';
import {
  LogAnalysisError,
  analyzeLogsCounted,
  formatAnalysis,
  parseAnalyzeTarget,
  realAllowedPaths,
  type LogAnalysisErrorCode,
  type LogAnalysisResult,
} from './log-analyzer';
import { LogWatcher, type LogAlert } from './log-watcher';
import { createIntegrationHealthStore } from './integrations';
import { AlertFeed, escalationAlertInput, healthAlertInput, logAlertInput } from './alerts';
import { MetricsService, type MetricsOutcome } from './metrics';
import { handleAgentRequest, parseAgentCommand, type AgentRequest } from './custom-agents';
import { audit, auditApproval, auditCommandResult, auditDaemonStarted } from './audit-log';
import { PlaybookRunner, parseK8sCommand, type K8sCommand } from './k8s-playbooks';
import {
  DEPLOY_TOOLS,
  DeployWatch,
  isDeployCommand,
  mcpErrorRateSource,
  planRollback,
  type HealthSource,
  type RegressionNotice,
} from './deploy-watch';
import { probeServices } from './health';
import { assessStep, classifyShellCommand, parseRunbookCommand, type RiskContext, type RunbookRequest, type RunbookStep } from './runbooks';
import {
  Scheduler,
  parseScheduleCommand,
  requestRisk,
  systemTimeZone,
  type AutomationNotice,
} from './schedules';
import {
  WorkflowService,
  assessWorkflowStep,
  findWorkflow,
  formatPlan,
  parseWorkflowCommand,
  saveWorkflow,
  validateWorkflowSource,
  type WorkflowApprovalSubject,
} from './workflows';
import type { WorkflowEditorSource } from './dashboard-workflows';
import { SchedulesConfigSchema, WorkflowsConfigSchema } from './config';
import { RecordingsConfigSchema } from './config';
import { resolveBudgetFallback } from './config';
import { configureLlmBudget, localReachable, LlmSpendLedger } from './llm-budget';
import { configureObservability, observeDenial, runObserved } from './agent-observe';
import { createAgentProvider } from './model-routing';
import { LlmUsageLedger } from './llm-usage';
import { PurchaseService, parsePurchaseCommand, type PaymentProvider, type PurchaseCommand, type PurchaseRequestInput, type PurchaseRequestOutcome } from './purchases';
import { defaultPurchasesConfig } from './purchases-config';
import { purchaseProviderFor } from './stripe-purchases';
import { packagedAgentProblem } from './agent-packages';
import { OtlpHttpExporter, type SpanSink } from './telemetry';
import { TraceStore } from './traces';
import type { ClaimCheck } from './claims';
import { RecordingStore, withRecordingContext, type RecordingContext } from './recordings';
import { approvalRef } from './audit-log';
import { RunbookService, alertTriageText, type AlertAssessment, type RunbookSuggestion } from './runbook-service';
import { formatTriage } from './triage';
import { IncidentService, isIncidentCommand, runIncidentCommand } from './incident-service';
import { SECRETS_GATE_TOOLS, SecretsGate, SecretsGateConfigSchema, blockReason, findingsMessage, type GateVerdict } from './secrets-gate';
import { CertWatchConfigSchema, CertWatcher, RENEW_COMMAND, certWatchPath, type ExpiryAlert } from './cert-watch';
import { BackupVerifier, BackupVerifyConfigSchema, backupVerifyPath, formatBackupRun, type BackupRun } from './backup-verify';
import { configureDataMask } from './data-mask';
import { configureGovernance } from './governance';
import { TrailStore, configureReasoningTrail, startTrailPruning } from './reasoning-trail';
import { configureCompaction } from './compactor';
import { configurePromptCache } from './llm';
import {
  EMPTY_POLICY,
  PolicyCache,
  approverCheck,
  commandRequest,
  evaluate,
  invalidPolicyDecision,
  resolveRole,
  roleAtLeast,
  toolRequest,
  type PolicyDecision,
  type PolicyRequest,
  type RequestContext,
  type RequesterRole,
  type TeamRoles,
} from './policy';
import { GrantError, GrantStore, parseGrantCommand, type GrantCommand, type GrantRequest } from './grants';
import { DevWorkflow, FLAG_CHANGE_TOOLS } from './dev-workflow';
import { LlmAppsConfigSchema, ModelRolloutConfigSchema } from './ai-ops-config';
import { LlmAppMonitor, LlmAppReceiver } from './llm-app-monitor';
import { UsageApiPoller } from './llm-usage-apis';
import { DevWorkflowConfigSchema } from './dev-workflow-config';
import { describeExpertRequest, EXPERT_USAGE, expertGrantRequest, isExpertHolder, parseExpertCommand, type ExpertCommand } from './expert-access';
import { TeamManager } from './team';
// Part 2, features 61-66: smarter agents.
import { confidenceReasons, confidenceView, type ConfidenceView } from './confidence';
import { ServerMemory, formatFacts, parseMemoryCommand, type MemoryCommand } from './server-memory';
import { buildRepoGraph, formatSuspects, rankSuspects, type RepoGraph } from './repo-graph';
import { buildInfraGraph, dnsRecordsFrom, findNode, formatImpact, impactOf, parseImpactOfCommand, payloadOf, type InfraGraph } from './infra-graph';
import { ReadOnlyHub } from './read-only';
import { LayeredMemory, SERVER_SCOPE, chatSession, formatMemoryItems, parseNoteCommand, teamScope, type MemoryItem, type MemoryScope, type NoteCommand } from './layered-memory';
import { ApprovalLearner, applySuggestion, commandShape, type Decision, type DecisionSubject, type PolicySuggestion } from './approval-learning';
import { opinionReasons, reviewPlan, type ReviewPlan, type SecondOpinion } from './second-opinion';
import { MAX_EXPLAIN_CHARS, explainWithModel, formatExplanation, parseExplainCommand, rateCommand } from './explain';
import { explainFailure as explainFailureFlow, type FailureExplainRequest, type FailureExplanation } from './failure-explain';
import { buildDryRun, formatDryRun, parseDryRunCommand, type DryRunCommand } from './dry-run';
import { commandRisk as policyCommandRisk } from './policy';
import { findService, loadCatalog } from './catalog';
import { parseAutonomyCommand, serviceOf } from './autonomy';
import { loadRunbooks, matchRunbooks } from './runbooks';
import { McpAccessError } from './mcp-guy';
import { AutonomyService, INVESTIGATOR_ACTOR, noteText } from './autonomy-service';
import { changeRiskReasons, scoreChange } from './change-risk';
import { forecastAll } from './forecast';
import { InjectionScope, addInjectionReasons, checkUntrusted, currentInjectionScope, injectionWarning, withInjectionScope, type InjectionHit } from './injection-shield';
import { SecurityTrust, parseSecurityCommand } from './security-trust';
import type { InboxApprovalInput, InboxSources, InboxSummaryInput } from './inbox';
import type { PendingApproval as InboxPending } from './hitl';
import { safeModeRules, withSafeMode, type SafeModeRules } from './safe-mode';

export const DAEMON_VERSION = '2.0.1';

/** Part 3 feature 186: tools refused while an incident is open, unless the call carries incident_override. */
export const INCIDENT_GUARDED_TOOLS: ReadonlySet<string> = new Set(['inference_restart']);

export type CommandStatus =
  | 'completed'
  | 'failed'
  | 'approval_required'
  | 'rejected'
  | 'limit_reached'
  | 'busy'
  | 'error'
  | 'tool_result';

export interface CompletedResult {
  status: 'completed';
  /** Handle for retrieving the untruncated output, when one was stored. */
  commandId?: string;
  /** Month 16: the session recording of the last run, when recordings are on. */
  recordingId?: string;
  command: string;
  description: string;
  attempts: number;
  exitCode: number;
  output: string;
  patches: AppliedPatch[];
  /** The Supervisor's score for the command it chose (feature 63), when it gave one. */
  confidence?: ConfidenceView;
  /** Part 3 feature 158: "Undo last action", with its honest label. */
  undo?: UndoOffer;
  /** Part 3 feature 155: the sandbox runs of a self-heal. */
  sandbox?: SandboxRun[];
}

/** Part 3 feature 158: what the app and chats show next to a result. */
export interface UndoOffer {
  checkpointId: string;
  /** "can be undone: restores 3 files", "partly: ...", "cannot be undone". */
  label: string;
  level: 'full' | 'partial' | 'none';
}

export interface FailedResult {
  status: 'failed';
  /** Handle for retrieving the untruncated output, when one was stored. */
  commandId?: string;
  /** Month 16: the session recording of the last run, when recordings are on. */
  recordingId?: string;
  command: string;
  description: string;
  attempts: number;
  exitCode: number;
  /** Why the self-healing loop gave up. */
  reason: StopReason;
  errorType?: ErrorType;
  message?: string;
  output: string;
  patches: AppliedPatch[];
  confidence?: ConfidenceView;
  undo?: UndoOffer;
  sandbox?: SandboxRun[];
}

export interface ApprovalRequiredResult {
  status: 'approval_required';
  /** Opaque handle to pass back to approve() or deny(). */
  approvalId: string;
  command: string;
  description: string;
  isDestructive: boolean;
  /** Epoch ms after which the approval is no longer valid. */
  expiresAt: number;
  /** Why approval is needed — shown to the user, and useful in logs. */
  reasons: string[];
  /** Feature 63: the Supervisor's score. Shown; never a reason to skip this approval. */
  confidence?: ConfidenceView;
  /** Feature 66: the reviewer's concerns on a destructive action. It cannot approve. */
  secondOpinion?: SecondOpinion;
  /** Part 3 feature 139: approving needs this second factor as well (the app asks for it). */
  stepUp?: { factor: 'totp' | 'second_approver' | 'either'; rule: string };
}

/** A refusal. The command was never run. */
export interface RejectedResult {
  status: 'rejected';
  command?: string;
  reason: string;
}

export interface LimitReachedResult {
  status: 'limit_reached';
  /** Readable text: Telegram and older apps show only this. */
  message: string;
  /** Structured, for the app's paywall (Days 19-21). */
  billing?: BillingStatus;
}

/** What the app's paywall needs: no key, no licence details. */
export interface BillingStatus {
  plan: 'free' | 'pro' | 'team' | 'enterprise';
  used: number;
  /** Commands allowed this month; null when unlimited. */
  limit: number | null;
  /** Plans page (https, from billing.upgrade_url). */
  upgradeUrl: string;
  /** The billing server's POST /checkout; the app checks it is https. */
  checkoutUrl: string;
  /**
   * Month 16, optional: the MSP client org's branding when this server runs
   * on a client licence. Older apps ignore it; nothing secret is in it.
   */
  branding?: Branding;
  /**
   * Part 2 feature 109, optional: command credits left on a pay-as-you-go
   * key, spent after the free monthly commands. Older apps ignore it.
   */
  credits?: number;
}

export interface BusyResult {
  status: 'busy';
  reason: string;
}

/** Something broke on our side — API failure, bad config, internal error. */
export interface ErrorResult {
  status: 'error';
  reason: string;
}

/** What a tool answered. Not a shell command, so it has no exit code. */
export interface ToolCallResult {
  status: 'tool_result';
  tool: string;
  description: string;
  text: string;
  isError: boolean;
  /** Part 3 feature 158: "Undo last action", with its honest label. */
  undo?: UndoOffer;
}

export type CommandResult = (
  | ToolCallResult
  | CompletedResult
  | FailedResult
  | ApprovalRequiredResult
  | RejectedResult
  | LimitReachedResult
  | BusyResult
  | ErrorResult
) & ObservedFields;

/**
 * Part 3, added by runObserved (agent-observe.ts): the trace record's id
 * (vigyl why, /why/<id>, the app) and, when the final message stated
 * checkable facts, how each one compared with the run's output. Additive.
 */
export interface ObservedFields {
  traceId?: string;
  claims?: ClaimCheck[];
}

/**
 * What the daemon has done since it started.
 *
 * Counted rather than derived from history, because history is per-chat and
 * trimmed, and "how many self-heals has this process done" is a question about
 * the process. Reset when the daemon restarts, which the uptime makes obvious.
 */
export interface DaemonStats {
  commandsRun: number;
  toolCalls: number;
  toolErrors: number;
  /** Per MCP server, so a noisy or broken one is visible. */
  toolsByServer: Record<string, number>;
  selfHealAttempts: number;
  selfHealSucceeded: number;
  approvalsRequested: number;
  approvalsGranted: number;
  approvalsDenied: number;
  uptimeMs: number;
}

export interface DaemonStatus {
  running: boolean;
  busy: boolean;
  version: string;
  workspaceRoot: string;
  model: string;
  pendingApprovals: number;
  mcpServers: string[];
  mcpTools: string[];
  startedAt?: number;
}

/** What a remote /analyze gets back. Never a command result: nothing ran. */
export type AnalysisOutcome =
  | { status: 'analysis'; result: LogAnalysisResult; text: string }
  | { status: 'refused'; code: LogAnalysisErrorCode; message: string; billing?: BillingStatus };

export interface AnalyzeOptions {
  /** The chat, device or Slack user asking; scopes the history entry. */
  owner?: ChatKey;
  onProgress?: (message: string) => void;
}

/**
 * The other passports that bind a request sent as `acting` (feature 135
 * follow-up): the path's default agent, when the request names a different
 * one. A schedule's shell command is checked against agent:schedules AND
 * agent:executor, so giving schedules their own identity can never lift a
 * restriction an operator put on the executor.
 */
/**
 * A policy suggestion's risk for the chat rule and the inbox (feature 167):
 * an added deny rule only restricts, so it is a write; anything else (a rule
 * removed) would loosen the policy and is destructive.
 */
export function suggestionRisk(suggestion: PolicySuggestion): ApprovalRisk {
  return suggestion.kind === 'add_deny' && suggestion.rule.action === 'deny' ? 'write' : 'destructive';
}

export function passportChain(acting: string, fallback: string): readonly string[] {
  return acting === fallback ? [] : [fallback];
}

export interface HandleOptions {
  /** Scopes the approval so one chat cannot approve another chat's command. */
  owner?: ApprovalOwner;
  /**
   * Others who may also approve or deny what this request creates (Month 7:
   * the device on call). Only the WebSocket server sets it, for team devices.
   */
  delegates?: readonly ApprovalDelegate[];
  /**
   * Month 16: a scheduled job or a workflow step, with nobody watching. Only
   * ever makes things stricter: slash commands are refused, anything
   * destructive is refused before or after parsing, and anything that is not
   * read-only asks a person even where a typed request would not.
   */
  unattended?: boolean;
  /**
   * Part 3 feature 135: the agent acting (agent:<name>), for its passport and
   * its audit entries. Defaults to agent:executor for a shell command and
   * agent:mcp-guy for a routed tool call. Schedules send agent:schedules and
   * workflows agent:workflows. Naming an agent never widens anything: the
   * default agent's passport for the path is checked as well
   * (passportChain), so a narrow agent:executor passport still binds a
   * schedule's command.
   */
  agent?: string;
  /** Part 3 feature 139: a TOTP code sent with an approval (the app's step-up). */
  stepUp?: { totp?: string };
}

/**
 * Self-heal stopped without a fix after trying: these page PagerDuty. Not
 * 'disabled' (self-heal never tried) and not 'rate_limited' (the model's
 * limit, a retry later may work); refusals, denials and the billing limit
 * never reach execute() at all.
 */
export const GIVE_UP_REASONS: ReadonlySet<StopReason> = new Set<StopReason>([
  'retries_exhausted',
  'repeated_failure',
  'no_patch_offered',
  'not_auto_fixable',
  'patch_rejected',
  'patch_write_failed',
]);

/** What the daemon needs from an escalation target; tests pass a fake. */
export interface Escalator {
  escalate(event: GiveUpEvent): Promise<EscalationOutcome>;
}

/** Who is asked to approve a heal a CI webhook started (Month 12): the bot's private chats. */
export interface CiApprovalRoute {
  approvers(): readonly ApprovalDelegate[];
  requestApproval(result: ApprovalRequiredResult, requestedBy: string): Promise<unknown>;
}

/**
 * The owner's paired app devices (run.ts: the WebSocket server). A chat may
 * not approve a destructive request (channels/policy.ts), so the app, which
 * checks a biometric first, is where it is approved: these devices are added
 * as delegates to approvals a chat creates, and a prompt a chat could only
 * deny is pushed to them.
 */
export interface AppApprovalRoute {
  /** Each device as a delegate whose stillAllowed is checked again when it acts. */
  approvers(): readonly ApprovalDelegate[];
  /** Show a pending approval on those devices (a hitl_request frame). */
  push(result: ApprovalRequiredResult, requestedBy: string): void;
  /** Part 2 feature 98: the address each paired device last connected from (never banned). */
  deviceAddresses?(): readonly string[];
}

export class DaemonNotStartedError extends Error {
  constructor() {
    super('Daemon has not been started. Call start() first.');
    this.name = 'DaemonNotStartedError';
  }
}

function explainClaimFailure(failure: ClaimFailure): string {
  switch (failure) {
    case 'expired':
      return 'That approval expired. Send the command again if you still want it.';
    case 'wrong_owner':
      return 'That approval belongs to someone else.';
    case 'requester':
      return 'This needs two approvers other than the person who asked: you cannot approve your own request.';
    case 'same_approver':
      return 'You already approved this. It needs a second, different approver.';
    case 'partial':
      return 'Your approval is recorded. It needs a second, different approver.';
    case 'step_up':
      return 'This approval needs step-up: approve it in the Vigyl app with the code from your authenticator (vigyl device totp enroll), or by a second approver where the rule allows it. It is still waiting.';
    default:
      return 'That approval is no longer valid — it expired or was already handled.';
  }
}

/** Feature 93: both approvers of a two-person approval, for its audit entry. */
function votesDetail(votes: readonly ApprovalVote[] | undefined): Record<string, unknown> {
  if (votes === undefined || votes.length === 0) return {};
  return { twoPerson: 'complete', approvers: votes.map((vote) => ({ by: String(vote.by), at: new Date(vote.at).toISOString() })) };
}

/** A command that went through at least one patch-and-retry. */
export interface SelfHealEvent {
  command: string;
  description: string;
  /** Total runs, so 2 means one patch. */
  attempts: number;
  success: boolean;
  /** Workspace-relative paths the patches wrote, in order. */
  patchedFiles: string[];
  /** Part 3 feature 155: each sandbox run (mode, pass or fail, exit code), when self_heal.sandbox is on. */
  sandbox?: Array<Pick<SandboxRun, 'mode' | 'passed' | 'exitCode' | 'timedOut' | 'durationMs'> & { unavailable?: string }>;
}

/**
 * Something the daemon noticed on its own and wants a person to decide
 * (Month 11): a deploy regression with a rollback to approve, or a Kubernetes
 * incident whose playbook may be started. `approval`, when present, is a
 * pending tool approval: the usual approve/deny path decides it.
 */
export interface DaemonProposal {
  title: string;
  text: string;
  approval?: ApprovalRequiredResult;
}

/**
 * Part 3 feature 141: the OTLP exporter when telemetry.otlp is on, else
 * undefined. A bad endpoint is logged and leaves export off; it never stops
 * the daemon.
 */
function createSpanSink(config: VigylConfig): SpanSink | undefined {
  const otlp = config.telemetry?.otlp;
  if (otlp === undefined || !otlp.enabled || otlp.endpoint === undefined) return undefined;
  try {
    return new OtlpHttpExporter({
      endpoint: otlp.endpoint,
      headers: otlp.header_values,
      serviceName: otlp.service_name,
      serviceVersion: DAEMON_VERSION,
      batchSize: otlp.batch_size,
      flushIntervalMs: otlp.flush_interval_ms,
      maxQueue: otlp.max_queue,
      timeoutMs: otlp.timeout_ms,
      maxRetries: otlp.max_retries,
    });
  } catch (err) {
    logger.warn('Telemetry export is off: the endpoint is not usable', { reason: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

export class VigylDaemon {
  private readonly config: VigylConfig;
  private readonly traceStore: TraceStore;
  private readonly spanSink: SpanSink | undefined;
  private readonly billing: Pick<BillingManager, 'init' | 'checkCommandAllowed' | 'recordCommand'> &
    Partial<Pick<BillingManager, 'seatLimit' | 'getUsageSummary' | 'refundCommand' | 'branding' | 'expertRequests' | 'reportHealth' | 'refresh'>>;
  private readonly security: SecurityLayer;
  private readonly executor: Executor;
  private readonly supervisor: Supervisor;
  private readonly selfHeal: SelfHealingLoop;
  /** Part 3 features 155-160 (safe-execution.ts). */
  private readonly safe: SafeExecution;
  private readonly sandbox: PatchVerifier | undefined;
  private readonly approvals: ApprovalStore;
  /**
   * Tool approvals are kept apart from command approvals.
   *
   * Same rules, different subject: approving "deploy to production" must never
   * be claimable as a tool call, or the other way round, and one store holding
   * both invites exactly that mistake.
   */
  private readonly toolApprovals: ApprovalStore<McpToolCall>;
  /** Month 15: policy.json (re-read when it changes), JIT grants and the grant requests awaiting an admin. */
  private readonly policyCache: PolicyCache;
  private readonly grants: GrantStore;
  private readonly grantApprovals: ApprovalStore<GrantRequest>;
  /** Part 3, features 135-139: agent keys, passports, TOTP secrets, delegation tokens. */
  private readonly agentKeys: AgentKeyStore;
  private readonly passports: PassportStore;
  private readonly totp: TotpStore;
  private readonly agentTokens: TokenService;
  /** approval id -> the agent it was asked for, so the approval's recheck and audit name it. */
  private readonly approvalAgents = new Map<string, string>();
  /** The agent a request in flight was sent as (HandleOptions.agent), for its command_run entry. */
  private readonly actingAgent = new AsyncLocalStorage<string>();
  /** Part 2: per-server memory, approval learning and its policy suggestions, the reviewer's model. */
  private readonly memory: ServerMemory;
  private readonly layeredMemory: LayeredMemory;
  private readonly learner: ApprovalLearner;
  private readonly suggestionApprovals: ApprovalStore<PolicySuggestion>;
  /** Part 3 feature 179: agent purchases, approved only from the app (purchases.ts). */
  private readonly purchases: PurchaseService;
  private readonly reviewerLlm: LlmProvider | undefined;
  private readonly teamRoles: TeamRoles;
  /** Part 2 (97-100): login watch, bans, port/firewall/config drift and their approvals. */
  readonly securityTrust: SecurityTrust;
  /** Part 2 feature 101: the junior and contractor policy rules (safe-mode.ts). */
  private readonly safeMode: SafeModeRules;
  private grantTimer: NodeJS.Timeout | undefined;
  /** Part 3 feature 191: the daily reasoning-trail prune. */
  private stopTrailPrune: (() => void) | undefined;
  /** Part 2 feature 114: re-validates an MSP client licence so its counts reach the board. */
  private healthReportTimer: NodeJS.Timeout | undefined;
  /** Part 3 feature 184: the apps that call models (llm-app-monitor.ts), when llm_apps is on. */
  readonly llmApps: LlmAppMonitor | undefined;
  private llmAppReceiver: LlmAppReceiver | undefined;
  private llmAppTimer: NodeJS.Timeout | undefined;
  /** Feature 184 follow-up: the providers' organization cost APIs (llm-usage-apis.ts), when turned on. */
  private llmUsagePoller: UsageApiPoller | undefined;
  /** Month 13: runbooks (their own approval store), catalog and triage. */
  private readonly runbooks: RunbookService;
  private onRunbookSuggestion: ((chatIds: readonly number[], suggestions: readonly RunbookSuggestion[]) => void) | undefined;
  private readonly mcp: McpHub;
  /** CI failure self-heal (Month 12): its approvals are its own, claimed through approve()/deny(). */
  private readonly ciHealer: CiHealer;
  private ciRoute: CiApprovalRoute | undefined;
  private appRoute: AppApprovalRoute | undefined;
  private readonly agents = new AgentStateTracker();
  private readonly counts = {
    commandsRun: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolsByServer: {} as Record<string, number>,
    selfHealAttempts: 0,
    selfHealSucceeded: 0,
    approvalsRequested: 0,
    approvalsGranted: 0,
    approvalsDenied: 0,
  };
  private readonly sessions = new SessionStore();
  private readonly logs: CommandLogStore;
  private readonly commands: HistoryStore;
  private readonly monitor: HealthMonitor;
  /** Part 2 (features 73-78): snapshot, uptime history, log search, ports, service map, forecasts. */
  private readonly builtinHealth: BuiltinHealth;
  /**
   * Alerts for the phone app (log watcher, health, escalation): the last 50,
   * and the WebSocket server's listener. They also keep going to Telegram and
   * Slack as before.
   */
  /** Part 2 (91, 92, 94-96): handovers, war rooms, scorecards, impact and SLOs (team-process.ts). */
  readonly teamProcess: TeamProcess;
  readonly alerts = new AlertFeed((err) => {
    logger.warn('Alert listener failed', { reason: err instanceof Error ? err.message : String(err) });
  });
  private onHealthAlert: ((chatIds: readonly number[], alerts: readonly HealthAlert[]) => void) | undefined;
  private readonly selfHealListeners: Array<(event: SelfHealEvent) => void> = [];
  private readonly logAlertListeners: Array<(alert: LogAlert) => void> = [];
  private readonly escalationListeners: Array<(summary: string) => void> = [];
  /** PagerDuty, when escalation.pagerduty is on and a routing key is set. */
  private readonly escalator: Escalator | undefined;
  /** The model for custom agents: the default provider (llm.agents has no slot for them). */
  private readonly llm: LlmProvider;
  /** llm.agents.analyzer, else the default: /analyze. */
  private readonly analyzerLlm: LlmProvider;
  /** llm.agents.investigate, else the default: /investigate. */
  private readonly investigateLlm: LlmProvider;
  private readonly logWatcher: LogWatcher | undefined;
  /** The app's Datadog metrics widget (Month 7). */
  private readonly metricsService: MetricsService;
  /** Kubernetes playbooks (Month 11): every write goes to toolApprovals. */
  private readonly playbooks: PlaybookRunner;
  /** Deploy watch (Month 11): proposes rollbacks, never runs one. */
  private readonly deployWatch: DeployWatch;
  private k8sTimer: NodeJS.Timeout | undefined;
  /** Month 15: gitleaks before deploys, certificate + domain expiry, backup checks. All off unless configured. */
  private readonly secretsGate: SecretsGate;
  private readonly certWatcher: CertWatcher;
  private readonly backupVerifier: BackupVerifier;
  private readonly proposalListeners: Array<(proposal: DaemonProposal) => void> = [];
  /** Incidents, timelines, postmortems, memory, updates and the status page (Month 13). */
  readonly incidents: IncidentService;
  /** Part 2, features 85-90: /previews, /freeze, /canary, /deps and their approvals (dev-workflow.ts). */
  readonly devWorkflow: DevWorkflow;
  /** Part 3, features 168-172: autonomy levels, earned trust, investigators, predictions (autonomy-service.ts). */
  readonly autonomy: AutonomyService;
  /**
   * Chat channels (Month 14: Discord, Teams): started by start(), stopped
   * first by stop(). Their approvals go through daemon.approve/deny.
   */
  readonly channels: ChannelRegistry;
  /** Month 16: scheduled requests and workflows. Neither ever runs anything destructive. */
  private readonly scheduler: Scheduler;
  private readonly workflows: WorkflowService;
  /** Month 16: session recordings, when recordings.enabled. */
  private readonly recordingStore: RecordingStore | undefined;
  private automationTimer: NodeJS.Timeout | undefined;
  private stopAlertTrigger: (() => void) | undefined;
  private readonly automationListeners: Array<(notice: AutomationNotice) => void> = [];
  /** A workflow's notify.slack step: Slack's notify(), registered by run.ts when Slack is up. */
  private automationSlack: ((text: string) => Promise<boolean>) | undefined;

  private running = false;
  private startedAt: number | undefined;

  /** The workspace's .vigyl: the audit log is <workspace>/.vigyl/audit (Month 10). */
  private get auditState(): string {
    return path.join(this.config.workspace_root, '.vigyl');
  }

  /**
   * @param parts.stateDir where runtime state lives. Defaults to .vigyl beside
   *   the daemon log, which is what production wants — one daemon per project
   *   directory. Injectable because it is process-wide otherwise, so two
   *   daemons in one process (only tests do this) would share history.
   */
  constructor(
    config: VigylConfig,
    parts: {
      supervisor?: Supervisor;
      executor?: Executor;
      stateDir?: string;
      billing?: Pick<BillingManager, 'init' | 'checkCommandAllowed' | 'recordCommand'> &
        Partial<Pick<BillingManager, 'seatLimit' | 'getUsageSummary' | 'refundCommand' | 'branding' | 'expertRequests' | 'reportHealth' | 'refresh'>>;
      /** The model /analyze calls; tests pass a fake. */
      llm?: LlmProvider;
      /** Where give-ups are escalated; tests pass a fake. Default: PagerDuty when configured. */
      escalator?: Escalator;
      /** How MCP servers are reached; tests pass a fake. Default: spawn them over stdio. */
      mcpFactory?: McpClientFactory;
      /** The second-opinion model (feature 66); tests pass a fake. */
      reviewer?: LlmProvider;
      /** Part 2: the built-in health's command runner and platform; tests pass fakes. */
      health?: Pick<BuiltinHealthOptions, 'runner' | 'platform'>;
      /** Part 3 feature 179: what pays an approved purchase; tests pass a fake. Default: purchases.provider. */
      purchaseProvider?: PaymentProvider;
    } = {},
  ) {
    const stateDir = parts.stateDir ?? path.dirname(LOG_DIR);
    this.config = config;
    this.billing = parts.billing ?? new BillingManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
      // Part 2 feature 114: counts only, and sent only on an MSP client licence.
      healthSummary: () => this.healthSummary(),
    });
    this.security = new SecurityLayer(config.workspace_root);
    this.executor = parts.executor ?? new Executor(config);
    // Part 3 feature 148: llm.agents.supervisor may be a list (fallback) and llm.routing may apply.
    this.supervisor = parts.supervisor ?? new Supervisor(resolveLlm(config, 'supervisor'), { provider: createAgentProvider(config, 'supervisor') });
    this.selfHeal = new SelfHealingLoop(this.executor, this.supervisor, config);
    // Part 3 feature 152: a failure the loop could not fix names the likely files and owners.
    this.selfHeal.attachSuspects(async (lines) => {
      const suspects = rankSuspects(await this.repoGraph(), { outputLines: lines, limit: 3 });
      return suspects.length === 0 ? undefined : 'Likely files and owners (repo graph):' + String.fromCharCode(10) + formatSuspects(suspects);
    });
    this.sandbox = createSandbox(this.security.workspaceRoot, config.self_heal.sandbox);
    const runStore = new RunStore(path.join(this.security.workspaceRoot, '.vigyl'));
    // A config built by hand (tests, embedders) may lack the section.
    this.channels = new ChannelRegistry(this, {
      chatDestructiveApproval: config.channels?.chat_destructive_approval === true,
    });
    this.approvals = new ApprovalStore(config.hitl.timeout_seconds);
    // Part 3 feature 179: off by default; the provider is only ever called after the app's yes.
    this.purchases = new PurchaseService({
      config: () => this.config.purchases ?? defaultPurchasesConfig(),
      stateDir: path.join(config.workspace_root, '.vigyl'),
      provider: () => parts.purchaseProvider ?? purchaseProviderFor(this.config.purchases),
      appApprovers: () => this.appApprovers(),
      push: (card, requestedBy) => this.appRoute?.push(card, requestedBy),
      audit: (input) => audit(this.auditState, input),
    });
    this.toolApprovals = new ApprovalStore<McpToolCall>(
      config.hitl.timeout_seconds,
      (call) => `${call.tool} ${JSON.stringify(call.args)}`,
    );
    this.policyCache = new PolicyCache(config.workspace_root);
    this.safeMode = safeModeRules(config.safe_mode);
    for (const error of this.safeMode.errors) logger.warn('safe_mode entry ignored', { error });
    this.agentKeys = new AgentKeyStore(config.workspace_root);
    this.passports = new PassportStore(config.workspace_root, () => this.trustedIssuers());
    this.totp = new TotpStore(config.workspace_root);
    this.agentTokens = new TokenService({
      keys: new ApiKeyStore(config.workspace_root),
      issuer: () => this.agentKeys.issuer(),
      onIssued: (event) => audit(this.auditState, {
        type: 'agent_identity',
        actor: event.sub ?? 'system',
        ...(event.act === undefined ? {} : { agent: event.act }),
        target: event.tokenId,
        outcome: 'success',
        detail: { step: 'token_' + event.step, expiresAt: event.expiresAt },
      }),
    });
    this.grants = new GrantStore({ stateDir: path.join(config.workspace_root, '.vigyl') });
    this.grantApprovals = new ApprovalStore<GrantRequest>(
      config.hitl.timeout_seconds,
      (request) => 'grant ' + request.scope + ' for ' + request.minutes + ' min to ' + request.user,
    );
    // Read-only use of the team file: a device's role for policy matching and approvers.
    const team = new TeamManager({ stateDir: path.join(config.workspace_root, '.vigyl'), seatLimit: () => null });
    this.teamRoles = { roleOf: (deviceId) => team.members().find((member) => member.deviceId === deviceId)?.role };
    this.memory = new ServerMemory({ stateDir: path.join(config.workspace_root, '.vigyl') });
    // Part 3 feature 149: the same server memory, plus team scopes and the short and episodic layers.
    this.layeredMemory = new LayeredMemory({ stateDir: path.join(config.workspace_root, '.vigyl'), teams: config.memory?.teams ?? [] });
    this.learner = new ApprovalLearner({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      threshold: config.approval_learning?.suggest_after ?? 5,
      policyRules: () => {
        const load = this.policyCache.get();
        return load.status === 'invalid' ? [] : load.policy.rules.map((rule) => ({ id: rule.id, action: rule.action }));
      },
    });
    this.suggestionApprovals = new ApprovalStore<PolicySuggestion>(
      config.hitl.timeout_seconds,
      (suggestion) => 'policy suggestion ' + (suggestion.kind === 'add_deny' ? 'add ' + suggestion.rule.id : 'remove ' + suggestion.ruleId),
    );
    // llm.agents.reviewer when set. Otherwise the Supervisor's own model; an
    // injected (test) Supervisor without one leaves the second opinion
    // unavailable, which still asks a person.
    this.reviewerLlm = parts.reviewer ?? (config.llm?.agents?.reviewer === undefined ? undefined : createAgentProvider(config, 'reviewer'));
    // Each tool call's outcome goes to .vigyl/integrations.json for `vigyl integrations` (Month 11).
    const health = createIntegrationHealthStore(config.workspace_root, config.mcp_servers ?? []);
    // Part 3: remote servers keep their sign-ins in .vigyl/mcp-oauth; mcp_access is enforced in the hub too.
    this.mcp = new McpHub(config.mcp_servers ?? [], {
      ...(parts.mcpFactory ? { factory: parts.mcpFactory } : {}),
      health,
      stateDir: path.join(config.workspace_root, '.vigyl'),
      ...(config.mcp_access === undefined ? {} : { access: config.mcp_access }),
    });
    this.ciHealer = new CiHealer({
      config: () => this.config.ci_heal ?? CiHealConfigSchema.parse({}),
      hub: this.mcp,
      patcher: this.supervisor,
      stateDir: path.join(config.workspace_root, '.vigyl'),
      approvalTimeoutSeconds: config.hitl.timeout_seconds,
      onExpired: (plan) => this.reportCi('Nobody approved the CI heal for ' + plan.repo + ' in time; nothing was done.'),
    });
    this.metricsService = new MetricsService({
      // A config built by hand (tests, embedders) may lack the section: use the schema defaults.
      config: config.metrics?.datadog ?? MetricsConfigSchema.parse({}).datadog,
      servers: config.mcp_servers ?? [],
      hub: this.mcp,
    });
    // One tracker for the app's agent pipeline. Parts injected by tests may be
    // fakes without the hook, so it is attached only where it exists.
    for (const part of [this.supervisor, this.executor, this.selfHeal, this.mcp] as unknown[]) {
      (part as { attachAgentState?: (reporter: AgentStateReporter) => void }).attachAgentState?.(this.agents);
    }
    // Month 16: record each run's PTY output, redacted, when recordings are on.
    const recordingSettings = config.recordings ?? RecordingsConfigSchema.parse({});
    this.recordingStore = recordingSettings.enabled
      ? new RecordingStore({ stateDir: path.join(config.workspace_root, '.vigyl'), settings: recordingSettings })
      : undefined;
    if (this.recordingStore !== undefined) {
      (this.executor as { attachRecorder?: (recorder: RecordingStore) => void }).attachRecorder?.(this.recordingStore);
    }
    // Under .vigyl/logs, alongside daemon.log, so one directory holds all output.
    this.logs = new CommandLogStore(path.join(stateDir, 'logs', 'commands'));
    // Sibling of logs/, so all runtime state lives under one directory.
    this.commands = new HistoryStore(path.join(stateDir, 'history.json'));
    this.monitor = new AppAlertingHealthMonitor((due) => this.publishHealthAlerts(due), {
      workspaceRoot: this.security.workspaceRoot,
      intervalSeconds: config.monitor.interval_seconds,
      cooldownSeconds: config.monitor.cooldown_seconds,
      thresholds: {
        cpuPercent: config.monitor.cpu_percent,
        memoryPercent: config.monitor.memory_percent,
        diskPercent: config.monitor.disk_percent,
      },
      services: config.monitor.services,
      ...(config.monitor.anomaly === undefined ? {} : { anomaly: config.monitor.anomaly }),
      stateDir: path.join(config.workspace_root, '.vigyl'),
      // Indirection so the bot can register a sender after construction.
      notify: (chatIds, alerts) => this.onHealthAlert?.(chatIds, alerts.map((alert) => this.withTriage(alert))),
      // Part 2: each tick's readings feed the uptime ring and the forecast history.
      onReading: (metrics, statuses) => this.builtinHealth.onReading(metrics, statuses),
    });
    this.builtinHealth = new BuiltinHealth({
      workspaceRoot: config.workspace_root,
      config: config.builtin_health ?? BuiltinHealthConfigSchema.parse({}),
      services: config.monitor.services,
      analyzePaths: config.analyze?.paths ?? [],
      watchFiles: config.analyze?.watch.files ?? [],
      llm: () => this.analyzerLlm,
      ...(parts.health ?? {}),
      onForecastAlerts: (alerts) => {
        const chatIds = this.monitor.subscribedChatIds;
        for (const alert of alerts) {
          this.alerts.publish({ source: 'health', level: 'warning', title: alert.title, text: alert.text });
          if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'forecast:' + alert.resource, message: alert.title + ': ' + alert.text }]);
        }
      },
    });
    this.runbooks = new RunbookService({
      workspaceRoot: this.security.workspaceRoot,
      timeoutSeconds: config.hitl.timeout_seconds,
      triggers: () => this.config.hitl.require_for,
      security: this.security,
      findTool: (name) => this.mcp.findTool(name),
      callTool: (call) => this.runTool(call),
      // The Executor, not the self-heal loop: a runbook step is never patched and retried.
      runShell: async (command) => {
        const result = await this.executor.execute(command);
        return { exitCode: result.exitCode, output: result.cleanOutput };
      },
      ...(config.runbooks === undefined ? {} : { suggest: config.runbooks.suggest }),
      runStore,
      ...(config.triage === undefined
        ? {}
        : { hours: { start: config.triage.work_hours_start, end: config.triage.work_hours_end, weekendsOff: config.triage.weekends_off } }),
    });
    configureDataMask(config.data_mask);
    // Part 3 features 191-193: residency and the approved-model list (read at call time) and the reasoning trail.
    configureGovernance(config.governance, { workspaceRoot: config.workspace_root });
    configureReasoningTrail(config.governance?.trail);
    // Part 3 features 141, 142, 145: spans (telemetry.otlp, off by default),
    // trace records (.vigyl/traces, on by default) and per-feature usage.
    this.traceStore = new TraceStore({ stateDir: path.join(config.workspace_root, '.vigyl'), settings: config.traces });
    this.spanSink = createSpanSink(config);
    configureObservability({
      sink: this.spanSink,
      captureContent: config.telemetry?.otlp.capture_content === true,
      traces: this.traceStore,
      usage: new LlmUsageLedger({ stateDir: path.join(config.workspace_root, '.vigyl'), prices: config.llm?.budget?.prices }),
      collectTrail: config.governance?.trail?.enabled !== false,
    });
    configureCompaction(config.context?.compaction !== false);
    configurePromptCache(config.llm?.prompt_cache !== false);
    // Part 2 feature 113: every model call is counted (vigyl llm spend), and
    // capped when llm.budget is set. Read at call time by each provider.
    const budgetFallback = resolveBudgetFallback(config);
    configureLlmBudget({
      ledger: new LlmSpendLedger({
        stateDir: path.join(config.workspace_root, '.vigyl'),
        budget: config.llm?.budget,
        alert: (title, text) => {
          this.alerts.publish({ source: 'health', level: 'warning', title, text });
        },
      }),
      ...(budgetFallback === undefined ? {} : {
        fallback: () => createProvider(budgetFallback),
        reachable: localReachable(budgetFallback.base_url ?? ''),
      }),
    });
    configureTaskPrices(config.llm?.budget?.prices);
    this.llm = parts.llm ?? createAgentProvider(config, 'default');
    // Month 13. A config built by hand (tests, embedders) may lack the sections.
    this.incidents = new IncidentService({
      workspaceRoot: config.workspace_root,
      incidents: config.incidents ?? IncidentsConfigSchema.parse({}),
      statusPage: config.status_page ?? StatusPageConfigSchema.parse({}),
      privateSource: { monitor: config.monitor, mcp_servers: config.mcp_servers ?? [] },
      llm: this.llm,
      historyFile: path.join(stateDir, 'history.json'),
      liveAlerts: () => this.alerts.recent(),
      approvalTimeoutSeconds: config.hitl.timeout_seconds,
      onResolved: (incident) => this.layeredMemory.onIncidentResolved(incident).then(() => undefined),
      // Part 3 (169, 171): an incident lowers earned trust for what just ran on its service, and keeps its signals.
      onOpened: (incident) => this.autonomy?.incidentOpened(incident),
    });
    // An alert while an incident is open is kept on its timeline; the feed itself is a ring in memory.
    this.alerts.on((alert) => {
      this.incidents.recordAlert(alert);
    });
    // Part 2 (97-100). Everything it proposes is destructive: approved in the app, by an admin or the owner.
    this.securityTrust = new SecurityTrust({
      stateDir: this.auditState,
      workspaceRoot: config.workspace_root,
      analyzePaths: config.analyze?.paths ?? [],
      config: { login_watch: config.login_watch, auto_ban: config.auto_ban, drift: config.drift },
      timeoutSeconds: config.hitl.timeout_seconds,
      isAdmin: (claimer) => claimer !== undefined && !isApiOwner(claimer) && roleAtLeast(this.roleOf(claimer), 'admin'),
      appApprovers: () => this.appApprovers(),
      deviceAddresses: () => this.appRoute?.deviceAddresses?.() ?? [],
      // Feature 157 follow-up: a config restore records its checkpoint before it writes, or does not write.
      checkpoint: (input) => {
        const point: import('./checkpoints').RestorePoint = input.inWorkspace && input.relative !== undefined && input.copy !== undefined
          ? { kind: 'files', files: [{ path: input.relative, backup: input.copy }] }
          : { kind: 'none', why: input.live + ' is outside the workspace, where /undo does not write. The drifted file is kept at ' + input.backup + ': copy it back by hand if you need it.' };
        const recorded = this.safe.recordPoint(input.actor, 'Restored ' + input.live + ' from git (drift ' + input.id + ')', point);
        if (recorded === undefined) throw new Error('no checkpoint');
        return recorded.id;
      },
      notify: (notice) => {
        this.alerts.publish({ source: notice.source, level: notice.level, title: notice.title, text: notice.text });
        const chatIds = this.monitor.subscribedChatIds;
        if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'security', message: notice.title + ': ' + notice.text }]);
      },
      propose: (title, text, approval) => {
        this.counts.approvalsRequested += 1;
        this.emitProposal({ title, text, approval });
      },
    });
    // Part 2 (91, 92, 94-96). Every callback is read lazily: the hub and the policy come later.
    this.teamProcess = new TeamProcess({
      stateDir,
      settings: {
        slo: config.slo,
        handover: config.handover,
        impact: config.impact,
        services: config.monitor.services,
        triggers: config.hitl.require_for,
      },
      incidents: this.incidents.store,
      hub: {
        findTool: (name) => this.mcp.findTool(name),
        callTool: async (call) => {
          const result = await this.runTool(call);
          return { text: result.text, isError: result.isError };
        },
      },
      alerts: () => this.alerts.recent(),
      pending: () => this.pendingSummaries(),
      isAdmin: (owner) => roleAtLeast(this.roleOf(owner), 'admin'),
      // A short line with no facts in it; the handover itself is read with /handover show.
      notify: (text) => {
        this.alerts.publish({ source: 'health', level: 'info', title: 'Shift handover', text });
      },
      audit: (input) => audit(this.auditState, input),
      llm: this.llm,
    });
    // Part 3 feature 160: these count against the task they run in, like the Supervisor's.
    this.analyzerLlm = limitedProvider(parts.llm ?? createAgentProvider(config, 'analyzer'));
    this.investigateLlm = limitedProvider(parts.llm ?? createAgentProvider(config, 'investigate'));
    // Only the config file and .env turn this on; no remote request reaches it.
    const pagerduty = config.escalation?.pagerduty;
    let serverId: string | undefined;
    this.escalator =
      parts.escalator ??
      (pagerduty?.enabled === true && pagerduty.routing_key !== ''
        ? new PagerDutyEscalation({
            routingKey: pagerduty.routing_key,
            maxPerHour: pagerduty.max_per_hour,
            serverId: () => (serverId ??= loadOrCreateServerId(path.join(config.workspace_root, '.vigyl'))),
          })
        : undefined);
    // Only the config file turns the watcher on; no remote request reaches this.
    const watch = config.analyze?.watch;
    this.logWatcher =
      watch?.enabled === true && watch.files.length > 0
        ? new LogWatcher({
            files: watch.files,
            maxAlertsPerMinute: watch.max_alerts_per_minute,
            notify: (alerts) => this.deliverLogAlerts(alerts),
          })
        : undefined;

    // Month 11. Both read only through the gate and ask through toolApprovals.
    const kube = (config.kubernetes ?? KubernetesConfigSchema.parse({})).playbooks;
    const hubForPlaybooks = {
      findTool: (name: string) => this.mcp.findTool(name),
      callTool: async (call: McpToolCall) => {
        const result = await this.runTool(call);
        return { text: result.text, isError: result.isError };
      },
    };
    this.playbooks = new PlaybookRunner({
      hub: hubForPlaybooks,
      triggers: config.hitl.require_for,
      memoryIncreasePercent: kube.memory_increase_percent,
      requestApproval: (call, reasons, options) => this.requestToolApproval(call, reasons, options.owner, options.delegates, 'agent:playbooks'),
      onStopped: (report) => this.emitProposal({ title: 'Kubernetes playbook stopped', text: report }),
    });
    // Month 16: schedules and workflows. Both run requests through handleCommand
    // unattended, and both ask through approval stores claimed in approve().
    const schedules = config.schedules ?? SchedulesConfigSchema.parse({});
    const workflowSettings = config.workflows ?? WorkflowsConfigSchema.parse({});
    const defaultTz = schedules.timezone !== '' ? schedules.timezone : systemTimeZone();
    const automationState = path.join(config.workspace_root, '.vigyl');
    this.scheduler = new Scheduler({
      stateDir: automationState,
      llm: this.llm,
      defaultTz,
      graceMs: schedules.grace_minutes * 60_000,
      approvalTimeoutSeconds: config.hitl.timeout_seconds,
      security: this.security,
      // Their own identity (feature 135): passports and audit entries name the scheduler, never the executor alone.
      run: (request, owner) => this.handleCommand(request, () => undefined, { ...(owner === undefined ? {} : { owner }), unattended: true, agent: 'agent:schedules' }),
      deny: (approvalId, owner) => void this.deny(approvalId, owner === undefined ? {} : { owner }),
      notify: (notice) => this.notifyAutomation(notice),
      audit: (input) => audit(this.auditState, input),
    });
    this.workflows = new WorkflowService({
      workspaceRoot: this.security.workspaceRoot,
      stateDir: automationState,
      timeoutSeconds: config.hitl.timeout_seconds,
      riskContext: () => ({ findTool: (name) => this.mcp.findTool(name), triggers: this.config.hitl.require_for, security: this.security }),
      callTool: (call) => this.runTool(call),
      // The Executor, not the self-heal loop, as for runbooks.
      runShell: async (command) => {
        const result = await this.executor.execute(command);
        return { exitCode: result.exitCode, output: result.cleanOutput };
      },
      runRequest: (text, owner, delegates) => this.handleCommand(text, () => undefined, { owner, delegates, unattended: true, agent: 'agent:workflows' }),
      deny: (approvalId, owner) => void this.deny(approvalId, { owner }),
      approvers: () => this.ciRoute?.approvers() ?? [],
      notify: (notice) => this.notifyAutomation(notice),
      notifySlack: async (text) => (this.automationSlack === undefined ? false : this.automationSlack(text).catch(() => false)),
      notifyApp: (title, text, level) => {
        this.alerts.publish({ source: 'health', level, title, text });
      },
      audit: (input) => audit(this.auditState, input),
      defaultTz,
      graceMs: schedules.grace_minutes * 60_000,
      alertCooldownMs: workflowSettings.alert_cooldown_seconds * 1000,
      runStore,
      runTask: (name, fn) => this.safe.task('workflow', name, fn),
    });
    this.safe = new SafeExecution({
      config,
      workspaceRoot: this.security.workspaceRoot,
      runs: runStore,
      runbooks: this.runbooks,
      workflows: this.workflows,
      selfHeal: () => this.selfHeal,
      runTool: (call) => this.runTool(call),
      findTool: (name) => this.mcp.findTool(name),
      callToolRaw: async (tool, args) => {
        const raw = await this.mcp.callTool(tool, args);
        return { text: resultToText(raw), isError: raw.isError === true };
      },
      requestCommandApproval: (parsed, reasons, owner) => this.requestApproval(parsed, reasons, owner),
      checkPatch: (contents, original, file) => this.enforceGuard('patch', this.safe.guard.checkPatch(contents, original, file), file, undefined).refusal?.reason,
      alert: (level, title, text) => {
        this.alerts.publish({ source: 'health', level, title, text });
      },
      killRunning: () => this.executor.kill(),
      charge: () => this.billing.recordCommand(),
      timeoutSeconds: config.hitl.timeout_seconds,
    });

    const deployWatch = config.deploy_watch ?? DeployWatchConfigSchema.parse({});
    const sources: HealthSource[] = [];
    if (config.monitor.services.length > 0) {
      sources.push(async () => ({ probes: await probeServices(config.monitor.services) }));
    }
    if (deployWatch.error_rate !== undefined) {
      const setting = deployWatch.error_rate;
      // Resolved per reading: the MCP servers connect after construction.
      sources.push(async () => (await mcpErrorRateSource(hubForPlaybooks, setting, config.hitl.require_for)?.()) ?? {});
    }
    this.deployWatch = new DeployWatch({
      enabled: deployWatch.enabled,
      minutes: deployWatch.minutes,
      ratio: deployWatch.ratio,
      intervalSeconds: deployWatch.interval_seconds,
      sources,
      planRollback: (deploy, lastGood) => planRollback(deploy, lastGood, hubForPlaybooks, config.hitl.require_for),
      notify: (notice) => this.deliverRegression(notice),
    });
    const llmAppsConfig = (): ReturnType<typeof LlmAppsConfigSchema.parse> => this.config.llm_apps ?? LlmAppsConfigSchema.parse({});
    this.llmApps = llmAppsConfig().enabled ? new LlmAppMonitor(llmAppsConfig, LlmAppMonitor.fileFor(config.workspace_root)) : undefined;
    const llmApps = this.llmApps;
    this.devWorkflow = new DevWorkflow({
      workspaceRoot: this.security.workspaceRoot,
      config: () => this.config.dev_workflow ?? DevWorkflowConfigSchema.parse({}),
      timeoutSeconds: config.hitl.timeout_seconds,
      findTool: (name) => this.mcp.findTool(name),
      callTool: async (call) => {
        const result = await this.runTool(call);
        return { text: result.text, isError: result.isError };
      },
      triggers: () => this.config.hitl.require_for,
      isAdmin: (owner) => owner !== undefined && roleAtLeast(this.roleOf(owner), 'admin'),
      isPerson: (owner) => owner !== undefined && !isApiOwner(owner) && this.roleOf(owner) !== 'api' && this.roleOf(owner) !== 'system',
      sources,
      propose: (title, text, approval) => this.emitProposal({ title, text, ...(approval === undefined ? {} : { approval }) }),
      publish: (level, title, text) => this.alerts.publish({ source: 'health', level, title, text }),
      recordTimeline: (text, by) => this.incidents.store.recordChange(text, by),
      audit: (input) => audit(this.auditState, input),
      rolloutConfig: () => this.config.model_rollout ?? ModelRolloutConfigSchema.parse({}),
      ...(llmApps === undefined ? {} : { llmApps }),
    });
    this.autonomy = this.makeAutonomy();
    this.secretsGate = new SecretsGate({
      config: config.secrets_gate ?? SecretsGateConfigSchema.parse({}),
      workspace: this.security.workspaceRoot,
      onMissing: () => {
        logger.warn('secrets_gate is on but gitleaks is not installed; deploys go to their normal approval unscanned');
        this.alerts.publish({ source: 'health', level: 'warning', title: 'Secrets gate: gitleaks not installed', text: 'secrets_gate is on, but gitleaks is not on the PATH, so deploys are not scanned. Install gitleaks (docs/SECURITY-SCANS.md). This is said once.' });
      },
    });
    this.certWatcher = new CertWatcher({
      config: config.cert_watch ?? CertWatchConfigSchema.parse({}),
      stateFile: certWatchPath(config.workspace_root),
      notify: (alerts) => this.deliverExpiry(alerts),
    });
    this.backupVerifier = new BackupVerifier({
      config: config.backup_verify ?? BackupVerifyConfigSchema.parse({}),
      workspace: this.security.workspaceRoot,
      historyFile: backupVerifyPath(config.workspace_root),
      onFail: (run) => this.deliverBackupFailure(run),
    });
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return;

    // Config validated the workspace at load time; it may have moved since.
    if (!fs.existsSync(this.security.workspaceRoot)) {
      throw new Error(`Workspace no longer exists: ${this.security.workspaceRoot}`);
    }

    await this.billing.init();
    this.running = true;
    this.startedAt = Date.now();
    auditDaemonStarted(this.auditState, this.config, DAEMON_VERSION);
    if (this.config.monitor.enabled) this.monitor.start();
    await this.logWatcher?.start();

    // Connecting is best-effort: a missing Firebase key must not stop the
    // daemon, it just means those tools are not offered.
    await this.mcp.init();
    this.deployWatch.start();
    this.startK8sMonitor();
    // Last: a channel may send a command as soon as it is up.
    await this.channels.startAll();
    this.certWatcher.start();
    this.backupVerifier.start();
    this.teamProcess.start();
    this.devWorkflow.start();
    await this.startLlmApps();
    this.autonomy.start();
    this.securityTrust.start();
    // Only logs expiries: GrantStore.active() checks the clock on every use.
    this.grantTimer = setInterval(() => {
      try {
        this.grants.sweep();
      } catch (err) {
        logger.warn('Grant sweep failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }, 60_000);
    this.grantTimer.unref?.();
    this.stopTrailPrune = startTrailPruning(this.auditState);
    // Only an MSP client licence does anything here (BillingManager.reportHealth).
    this.healthReportTimer = setInterval(() => {
      void this.billing.reportHealth?.().catch(() => undefined);
    }, 6 * 60 * 60 * 1000);
    this.healthReportTimer.unref?.();
    this.startAutomation();
    // Part 3 feature 157: runs a previous process left behind.
    await this.safe.recover();
    logger.info('Vigyl daemon started', {
      version: DAEMON_VERSION,
      workspace: this.security.workspaceRoot,
      model: resolveLlm(this.config, 'supervisor').model,
      selfHeal: this.config.self_heal.enabled,
    });
  }

  /**
   * Part 3 feature 184: the OTLP receiver on 127.0.0.1 and a check every
   * minute for cost spikes and provider failure bursts, sent where health
   * alerts go. A receiver that cannot start (no key, port taken) is said
   * once; the daemon runs on.
   */
  private async startLlmApps(): Promise<void> {
    const monitor = this.llmApps;
    if (monitor === undefined) return;
    const config = (): ReturnType<typeof LlmAppsConfigSchema.parse> => this.config.llm_apps ?? LlmAppsConfigSchema.parse({});
    const receiver = new LlmAppReceiver({ config, monitor, onError: (message) => logger.warn(message) });
    try {
      await receiver.start();
      this.llmAppReceiver = receiver;
    } catch (err) {
      const reason = err instanceof Error && err.message.startsWith('llm_apps') ? err.message : 'the llm_apps receiver could not listen on 127.0.0.1:' + config().port + '.';
      logger.warn('LLM app receiver did not start', { reason });
      this.alerts.publish({ source: 'health', level: 'warning', title: 'LLM app monitoring is off', text: reason });
    }
    // The providers' own cost APIs, read-only, into the same daily baseline and alerts.
    const poller = new UsageApiPoller({
      config: () => config().usage_apis,
      ingest: (days) => monitor.ingestDaily(days),
      onError: (message) => logger.warn('LLM cost API poll failed', { reason: message }),
    });
    if (poller.enabled().length > 0) {
      poller.start();
      this.llmUsagePoller = poller;
    }
    // Nothing awaits this timer: each check is self-contained.
    this.llmAppTimer = setInterval(() => {
      try {
        for (const alert of monitor.evaluate()) {
          this.alerts.publish({ source: 'health', level: alert.level, title: alert.title, text: alert.text });
          const chatIds = this.monitor.subscribedChatIds;
          if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'llm_apps', message: alert.title + ': ' + alert.text }]);
        }
        monitor.save();
      } catch (err) {
        logger.warn('LLM app check failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }, 60_000);
    this.llmAppTimer.unref?.();
  }

  private async stopLlmApps(): Promise<void> {
    if (this.llmAppTimer !== undefined) clearInterval(this.llmAppTimer);
    this.llmAppTimer = undefined;
    this.llmUsagePoller?.stop();
    this.llmUsagePoller = undefined;
    await this.llmAppReceiver?.stop().catch(() => undefined);
    this.llmAppReceiver = undefined;
    try {
      this.llmApps?.save();
    } catch {
      // Losing the last minute of buckets is not worth failing a stop over.
    }
  }

  /** What each agent is doing, for the app's pipeline screen. */
  get agentState(): AgentStateSource {
    return this.agents;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    // First: no new commands or approvals may arrive while the rest stops.
    await this.channels.stopAll();
    // Part 3: send the spans still queued (bounded by the exporter's retries).
    await this.spanSink?.close().catch(() => undefined);
    this.executor.kill();
    // Before anything else: an interval that outlives stop() keeps the libuv
    // loop alive and the process never exits.
    this.monitor.stop();
    this.logWatcher?.stop();
    this.deployWatch.stop();
    this.certWatcher.stop();
    this.backupVerifier.stop();
    this.teamProcess.stop();
    this.devWorkflow.stop();
    await this.stopLlmApps();
    this.autonomy.stop();
    this.securityTrust.stop();
    if (this.k8sTimer !== undefined) clearInterval(this.k8sTimer);
    this.k8sTimer = undefined;
    if (this.grantTimer !== undefined) clearInterval(this.grantTimer);
    this.grantTimer = undefined;
    this.stopTrailPrune?.();
    this.stopTrailPrune = undefined;
    if (this.healthReportTimer !== undefined) clearInterval(this.healthReportTimer);
    this.healthReportTimer = undefined;
    if (this.automationTimer !== undefined) clearInterval(this.automationTimer);
    this.automationTimer = undefined;
    this.stopAlertTrigger?.();
    this.stopAlertTrigger = undefined;
    this.playbooks.clear();
    const dropped = this.approvals.clear() + this.toolApprovals.clear() + this.ciHealer.clear() + this.runbooks.clear() + this.grantApprovals.clear() + this.scheduler.clear() + this.workflows.clear() + this.suggestionApprovals.clear() + this.devWorkflow.clear() + this.safe.clear() + this.purchases.clear();
    await this.mcp.close();
    this.sessions.clearAll();
    // Nothing is running any more; the done flash timer must not outlive stop.
    this.agents.reset();
    this.running = false;
    this.startedAt = undefined;
    logger.info('Vigyl daemon stopped', { droppedApprovals: dropped });
    audit(this.auditState, { type: 'daemon_stopped', actor: 'system', outcome: 'success', detail: { droppedApprovals: dropped } });
  }

  get status(): DaemonStatus {
    return {
      running: this.running,
      busy: this.executor.isRunning,
      version: DAEMON_VERSION,
      workspaceRoot: this.security.workspaceRoot,
      model: resolveLlm(this.config, 'supervisor').model,
      pendingApprovals: this.approvals.size + this.toolApprovals.size + this.ciHealer.pendingCount + this.runbooks.approvals.size + this.grantApprovals.size + this.scheduler.drafts.size + this.workflows.approvals.size + this.suggestionApprovals.size + this.devWorkflow.pendingCount,
      mcpServers: this.mcp.connectedServers,
      mcpTools: this.mcp.getToolManifest().map((tool) => tool.name),
      ...(this.startedAt === undefined ? {} : { startedAt: this.startedAt }),
    };
  }

  // -------------------------------------------------------------------------
  // Command pipeline
  // -------------------------------------------------------------------------

  /**
   * parse -> policy check -> (approval gate) -> execute with self-healing.
   *
   * Never throws for an expected condition. Everything a caller needs to react
   * to is encoded in the returned status.
   */
  /** Plan and usage for the app's paywall and /billing. */
  billingStatus(): BillingStatus {
    const summary = this.billing.getUsageSummary?.();
    const branding = this.billing.branding?.();
    return {
      plan: summary?.plan ?? 'free',
      used: summary?.used ?? 0,
      limit: summary === undefined ? this.config.billing.free_command_limit : summary.limit,
      upgradeUrl: this.config.billing.upgrade_url,
      checkoutUrl: new URL('/checkout', this.config.billing.url).toString(),
      ...(branding === undefined ? {} : { branding }),
      ...(summary?.credits === undefined ? {} : { credits: summary.credits }),
    };
  }

  /** Part 2 feature 114: open incidents and failing service probes. Counts only. */
  private healthSummary(): { open_incidents: number; failed_checks: number } | undefined {
    try {
      const open = this.incidents.list().filter((incident) => incident.status !== 'resolved').length;
      let failed = 0;
      for (const up of this.builtinHealth.probes().values()) if (!up) failed += 1;
      return { open_incidents: open, failed_checks: failed };
    } catch {
      return undefined;
    }
  }

  /** Part 3 (168-172): the autonomy service, wired to the daemon's read-only sources. */
  private makeAutonomy(): AutonomyService {
    const stateDir = path.join(this.security.workspaceRoot, '.vigyl');
    return new AutonomyService({
      stateDir,
      config: () => this.config.autonomy,
      findTool: (name) => this.mcp.findTool(name),
      twoPersonMatches: (call) => {
        let detail = '';
        try {
          detail = JSON.stringify(call.args ?? {});
        } catch {
          detail = '';
        }
        return this.twoPersonFor({ kind: 'tool', subject: call.tool, detail, risk: toolRisk(this.mcp.findTool(call.tool), call) }) !== undefined;
      },
      commandCheck: (text) => {
        try {
          this.security.validateCommand(text);
        } catch {
          return 'blocked';
        }
        return classifyShellCommand(text).risk === 'destructive' ? 'destructive' : 'ok';
      },
      isPerson: (owner) => owner !== undefined && !isApiOwner(owner) && this.roleOf(owner) !== 'api' && this.roleOf(owner) !== 'system',
      isAdmin: (owner) => owner !== undefined && roleAtLeast(this.roleOf(owner), 'admin'),
      publish: (level, title, text) => this.alerts.publish({ source: 'health', level, title, text }),
      propose: (title, text) => this.emitProposal({ title, text }),
      audit: (input) => audit(this.auditState, input),
      sources: {
        memory: () => this.builtinHealth.history.all().filter((sample) => typeof sample.memory === 'number').map((sample) => ({ at: sample.at, value: sample.memory as number })),
        latency: () => this.builtinHealth.uptime.names().map((service) => ({ service, hours: this.builtinHealth.uptime.hours(service) })),
        disks: () => forecastAll(this.builtinHealth.history.all()),
      },
      // Feature 170: a LOW-priority note, SEV4 and straight to monitoring. Never a page, never an action.
      openNote: async (finding) => {
        const incident = this.incidents.open({ title: ('Investigator: ' + finding.title).slice(0, 120), owner: INVESTIGATOR_ACTOR, severity: 'SEV4', ...(finding.service === undefined ? {} : { service: finding.service }) });
        await this.incidents.setStatus(incident.id, 'monitoring', INVESTIGATOR_ACTOR, noteText(finding).slice(0, 1000));
        return incident.id;
      },
      findRunbook: (text) => matchRunbooks(text, loadRunbooks(this.security.workspaceRoot).runbooks.values(), 1)[0]?.runbook.id,
    });
  }

  /** Part 3 feature 172: change risk for a deploy tool call. Only ever reasons to add. */
  private changeRiskFor(call: McpToolCall): string[] {
    const settings = this.autonomy.settings().change_risk;
    if (!settings.enabled) return [];
    try {
      const service = serviceOf(call);
      const catalog = loadCatalog(this.config.workspace_root);
      const entry = catalog.ok ? findService(catalog.catalog, service) : undefined;
      const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const incidents = this.incidents.list();
      const pastFailures = incidents.filter((incident) => incident.service === service && Date.parse(incident.startedAt) >= monthAgo && incident.owner !== INVESTIGATOR_ACTOR).length;
      const budget = this.teamProcess.deployBudget();
      const risk = scoreChange({
        components: [{ name: service, ...(entry === undefined ? {} : { tier: entry.tier }), pastFailures }],
        at: new Date(),
        freezeActive: this.devWorkflow.freezeBlock(call.tool) !== undefined,
        ...(budget.reasons.length > 0 ? { errorBudgetRemaining: 0.2 } : {}),
        openIncidents: incidents.filter((incident) => incident.status !== 'resolved' && incident.owner !== INVESTIGATOR_ACTOR).length,
      }, { high: settings.high });
      return changeRiskReasons(risk);
    } catch {
      return [];
    }
  }

  /**
   * For the WebSocket /server reply: version, model, start time and the names
   * of connected MCP servers. Picked field by field; the API key never leaves.
   */
  serverFacts(): DaemonServerFacts {
    const llm = resolveLlm(this.config, 'supervisor');
    return {
      version: DAEMON_VERSION,
      // The app's protocol knows two vendors; the model name says which local one it is.
      provider: llm.provider === 'anthropic' ? 'anthropic' : 'openai',
      model: llm.model,
      ...(this.startedAt === undefined ? {} : { startedAt: this.startedAt }),
      mcpServers: this.mcp.connectedServers,
    };
  }

  /**
   * For the WebSocket /metrics reply (Month 7): a Datadog snapshot shared by
   * every device. Not a command: no model call, no history, not counted.
   */
  metrics(): Promise<MetricsOutcome> {
    return this.metricsService.snapshot();
  }

  /**
   * A remote "/investigate <title or alert id> [--service x]" (Month 13): read
   * tools and allow-listed read commands only (read-only.ts), counted as one
   * command, recorded in this owner's history like an analysis. Nothing it
   * finds is acted on.
   */
  async investigate(argument: string, options: AnalyzeOptions = {}): Promise<InvestigationOutcome> {
    if (!this.running) throw new DaemonNotStartedError();
    const userMessage = ('/investigate ' + argument.trim()).trim();
    const settings = this.config.investigate ?? InvestigateConfigSchema.parse({});
    let outcome: InvestigationOutcome;
    try {
      const incident = parseInvestigateArgument(argument, this.alerts.recent(), Date.now());
      const deps = buildInvestigateDeps({
        workspaceRoot: this.security.workspaceRoot,
        analyzePaths: this.config.analyze?.paths ?? [],
        settings,
        llm: this.investigateLlm,
        mcp: this.mcp,
        actor: options.owner === undefined ? 'system' : String(options.owner),
        alerts: () => this.alerts.recent(),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        suspects: async (incident, outputLines) =>
          rankSuspects(await this.repoGraph(), { outputLines, ...(incident.service === undefined ? {} : { service: incident.service }) }),
      });
      outcome = await this.safe.task('investigation', incident.title ?? userMessage, () => runInvestigation(incident, deps, { enabled: settings.enabled, billing: this.billing }));
    } catch (err) {
      if (!(err instanceof InvestigationError)) throw err;
      outcome = { status: 'refused', code: err.code === 'disabled' ? 'disabled' : err.code, message: err.message };
    }
    if (options.owner !== undefined) {
      this.commands.record(options.owner, {
        userMessage,
        kind: 'analysis',
        status: outcome.status === 'investigation' ? 'completed' : outcome.code === 'limit_reached' ? 'limit_reached' : outcome.code === 'model_failed' ? 'error' : 'rejected',
      });
    }
    return outcome;
  }

  /**
   * Team seats the current licence allows (free 1; null is unlimited, for
   * Enterprise). Team invites read this on every check. Not `?? 1`: that
   * would turn Enterprise's null into one seat.
   */
  seatLimit(): number | null {
    const limit = this.billing.seatLimit?.();
    return limit === undefined ? 1 : limit;
  }

  /**
   * Part 3 feature 142: every request runs observed (agent-observe.ts). Its
   * result carries `traceId` for vigyl why, the dashboard's /why/<id> and the
   * app; nothing else about it changes.
   */
  async handleCommand(
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions = {},
  ): Promise<CommandResult> {
    if (!this.running) throw new DaemonNotStartedError();
    // Feature 102: every fence built for this request records suspicious
    // content here; it can only add an approval reason and a warning.
    const scope = new InjectionScope((hit) => this.auditInjection(hit, options.owner));
    const inScope = (): Promise<CommandResult> => withInjectionScope(scope, () => this.handleCommandInScope(userMessage, onProgress, options));
    const named = options.agent !== undefined && isAgentId(options.agent) ? options.agent : undefined;
    const result = named === undefined ? await inScope() : await this.actingAgent.run(named, inScope);
    return withInjectionNotice(result, scope);
  }

  /** Feature 102: one audit entry per suspicious piece of data given to a model. */
  private auditInjection(hit: InjectionHit, owner: ApprovalOwner | undefined): void {
    audit(this.auditState, {
      type: 'injection_suspected',
      actor: owner === undefined ? 'system' : String(owner),
      target: hit.source.slice(0, 100),
      outcome: 'success',
      detail: { kinds: hit.findings.map((finding) => finding.kind), samples: hit.findings.map((finding) => finding.sample).slice(0, 3) },
    });
  }

  private async handleCommandInScope(
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    if (!this.running) throw new DaemonNotStartedError();
    return runObserved({ kind: 'command', request: userMessage, owner: options.owner === undefined ? undefined : String(options.owner) },
      () => this.handleCommandObserved(userMessage, onProgress, options));
  }

  private async handleCommandObserved(
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    // Part 3 feature 159: every input from a chat, the app or the API meets the guard first.
    const input = this.enforceGuard('input', this.safe.guard.checkInput(userMessage), userMessage, options.owner);
    if (input.refusal !== undefined) return input.refusal;
    // Part 3 features 156-158: "/runs", "/undo", "/clonetest". Their own approvals; not charged (clonetest charges itself).
    if (this.safe.isCommand(userMessage)) {
      if (options.unattended === true) return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
      return this.safe.handle(userMessage, {
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
        onProgress,
      });
    }
    // Part 3 feature 160: the whole request is one task with its caps.
    return this.safe.task('command', userMessage, () => this.handleCommandTask(userMessage, onProgress, { ...options, guardReasons: input.reasons }));
  }

  private async handleCommandTask(
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions & { guardReasons?: readonly string[] },
  ): Promise<CommandResult> {

    // Month 13: incident commands run nothing, call no router and are not billed.
    if (isIncidentCommand(userMessage)) return this.incidentCommand(userMessage, options.owner);
    // Part 2: /handover, /warroom, /scorecard, /impact, /slo. They run nothing and are not billed.
    if (this.teamProcess.isCommand(userMessage)) return this.teamProcessCommand(userMessage, options);

    // Part 2 feature 112: "/expert ...". Not charged and never a model call.
    const expertCommand = parseExpertCommand(userMessage);
    if (expertCommand !== undefined) return this.handleExpertCommand(expertCommand, options);

    // Part 3, feature 133: "/handoff ..." and "/handoffs". Not charged; opening an issue asks first.
    const handoffCommand = parseHandoffCommand(userMessage);
    if (handoffCommand !== undefined) {
      if (options.unattended === true) return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
      return this.handleHandoffCommand(handoffCommand, options);
    }

    // Part 3 feature 179: "/purchase ..." asks (the app approves), "/purchases" lists. Not charged, no model call.
    const purchaseCommand = parsePurchaseCommand(userMessage);
    if (purchaseCommand !== undefined) {
      if (options.unattended === true) return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
      return this.handlePurchaseCommand(purchaseCommand, options);
    }

    // Month 15: "/grant ..." and "/grants". Not charged and never a model call.
    const grantCommand = parseGrantCommand(userMessage);
    if (grantCommand !== undefined) return this.handleGrantCommand(grantCommand, options);

    // Part 3, feature 153: "/impact-of <node>". Read-only, no model, not charged.
    const impactOfCommand = parseImpactOfCommand(userMessage);
    if (impactOfCommand !== undefined) {
      if ('usage' in impactOfCommand) return { status: 'rejected', reason: impactOfCommand.usage };
      return this.impactOfCommand(impactOfCommand.node);
    }

    // Part 3, feature 149: "/note <text>", "/notes", "/note clear". No model, not charged.
    const noteCommand = parseNoteCommand(userMessage);
    if (noteCommand !== undefined) {
      if (options.unattended === true) return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
      return this.handleNoteCommand(noteCommand, options.owner);
    }

    // Part 2, feature 61: "/memory", "/remember <fact>", "/forget <id>". No model, not charged.
    const memoryCommand = parseMemoryCommand(userMessage);
    if (memoryCommand !== undefined) {
      // A schedule or workflow never changes what every later request sees.
      if (options.unattended === true) return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
      return this.handleMemoryCommand(memoryCommand, options.owner);
    }

    // Part 2: /health, /uptime, /logs search, /ports, /servicemap, /forecast. Read-only and
    // free, except /ports stop (files a destructive approval) and the log search (a model
    // call), which check the allowance themselves. Unattended callers fall through to the
    // slash-command refusal below.
    const healthRequest = options.unattended === true ? undefined : parseBuiltinHealthCommand(userMessage);
    if (healthRequest !== undefined) return this.builtinHealthCommand(healthRequest, userMessage, options);

    // Part 2 (97-100): /bans, /ban <ip>, /drift .... Bans, restores and new baselines are
    // only ever proposed (destructive: approved in the app); the rest reads. Not billed.
    const securityRequest = options.unattended === true ? undefined : parseSecurityCommand(userMessage);
    if (securityRequest !== undefined) {
      const result = await this.securityTrust.handle(securityRequest, options.owner, options.delegates);
      if (result.status === 'approval_required') this.counts.approvalsRequested += 1;
      else this.remember(options.owner, userMessage, result);
      return result;
    }

    const allowance = this.billing.checkCommandAllowed();
    if (!allowance.allowed) return { status: 'limit_reached', message: allowance.message, billing: this.billingStatus() };

    if (this.executor.isRunning) {
      return { status: 'busy', reason: 'A command is already running. Wait for it to finish.' };
    }

    // Month 16: a scheduled or workflow request. Refused before any model sees it
    // when it is a slash command or reads as destructive.
    if (options.unattended === true) {
      const refusal = this.unattendedRefusal(userMessage);
      if (refusal !== undefined) return refusal;
    }

    // Part 2, features 64 and 65: "/dryrun <request>" and "/explain <command>". Neither runs anything.
    // Part 3 feature 168: "/autonomy ...". Never a model call; not charged. Raising is an approval itself.
    const autonomyCommand = parseAutonomyCommand(userMessage);
    if (autonomyCommand !== undefined) {
      const reply = this.autonomy.handle(autonomyCommand, options.owner);
      return { status: 'tool_result', tool: 'autonomy', description: 'Autonomy levels', text: reply.text, isError: reply.isError };
    }
    const dryRun = parseDryRunCommand(userMessage);
    if (dryRun !== undefined) return this.handleDryRun(dryRun, userMessage, onProgress, options);
    const explain = parseExplainCommand(userMessage);
    if (explain !== undefined) return this.handleExplain(explain);

    // Part 2: "/previews", "/freeze", "/canary" and "/deps" (dev-workflow.ts). Never a model call; not charged.
    const devResult = await this.devWorkflow.handle(userMessage, {
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
      onProgress,
    });
    if (devResult !== undefined) {
      if (devResult.status === 'approval_required') this.counts.approvalsRequested += 1;
      return devResult;
    }

    // Month 16: "/schedule ..." and "/workflow ..." (schedules.ts, workflows.ts).
    const scheduleRequest = parseScheduleCommand(userMessage);
    if (scheduleRequest !== undefined) {
      const result = await this.scheduler.handle(scheduleRequest, {
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
        charge: () => this.billing.recordCommand(),
      });
      if (result.status === 'approval_required') this.counts.approvalsRequested += 1;
      return result;
    }
    const workflowCommand = parseWorkflowCommand(userMessage);
    if (workflowCommand !== undefined) {
      return this.workflows.handle(workflowCommand, {
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
        charge: () => this.billing.recordCommand(),
      });
    }

    // Month 9: a custom agent runs only when called by name, never on a keyword.
    const agentRequest = parseAgentCommand(userMessage);
    if (agentRequest !== undefined) return this.runCustomAgent(agentRequest, userMessage, onProgress, options);

    // Month 11: "/k8s heal <namespace> [deployment]" runs a playbook; its writes ask.
    const k8s = parseK8sCommand(userMessage);
    if (k8s !== undefined) return this.runK8sCommand(k8s, userMessage, onProgress, options);
    // Month 12: `/ci heal <provider> <id>` reads a failed CI job and asks before acting.
    const ciCommand = parseCiCommand(userMessage);
    if (ciCommand !== undefined) {
      this.billing.recordCommand();
      const ciResult = await this.ciHealer.command(ciCommand, {
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
        onProgress,
      });
      if (ciResult.status === 'approval_required') this.counts.approvalsRequested += 1;
      return ciResult;
    }

    // Month 13: "/runbook run <id>" (runbook-service.ts). Its write steps take an approval each.
    const runbookRequest = parseRunbookCommand(userMessage);
    if (runbookRequest !== undefined) return this.runRunbookCommand(runbookRequest, userMessage, onProgress, options);

    // Charge only accepted new requests, before either the tool router or
    // supervisor can call a model. Approval callbacks do not pass this gate.
    this.billing.recordCommand();
    const routed = await this.tryTool(userMessage, onProgress, options, options.guardReasons ?? []);
    if (routed) return routed;

    let parsed: ParsedCommand;
    // Part 3, feature 131: "run the tests" uses the repo's own test command
    // (AGENTS.md) instead of the model's guess. It then goes through every
    // check below like any command, plus repoCommandReasons' own.
    const repoReasons: string[] = [];
    const repoTest = isRunTestsRequest(userMessage) ? readRepoGuidance(this.security.workspaceRoot) : undefined;
    if (repoTest?.testCommand !== undefined) {
      const source = repoTest.sources.test ?? 'AGENTS.md';
      parsed = {
        action: 'test',
        target: 'tests',
        command: repoTest.testCommand,
        isDestructive: false,
        description: 'Run the tests with the command from ' + source + ': ' + repoTest.testCommand,
        requiresApproval: false,
      };
      repoReasons.push(...repoCommandReasons(repoTest.testCommand, source));
    } else try {
      onProgress('🧠 Working out what to run...');
      // Context is fetched per chat and never merged across chats: one user's
      // output must not steer the model while parsing another user's message.
      const recentOutput =
        options.owner === undefined ? undefined : this.sessions.recentOutput(options.owner);

      const memory = this.memoryContext(userMessage, options.owner);
      parsed = await this.supervisor.parseCommand(userMessage, {
        workspaceRoot: this.security.workspaceRoot,
        platform: process.platform,
        shell: resolveShell().label,
        ...(recentOutput === undefined ? {} : { recentOutput }),
        ...(memory === undefined ? {} : { memory }),
      });
    } catch (err) {
      const reason = err instanceof SupervisorError ? err.message : String(err);
      logger.warn('Could not parse command', { reason });
      const failure: CommandResult = { status: 'error', reason };
      this.remember(options.owner, userMessage, failure);
      return failure;
    }

    onProgress(`📋 ${parsed.description}`);

    // The model's refusal no-op used to be executed: it showed "Success, exit
    // 0" and used up a free-tier command (Month 4 phone test). Nothing runs
    // and nothing is charged; the command stays so it is kept out of context.
    if (isRefusal(parsed.command)) {
      this.billing.refundCommand?.();
      const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason: parsed.description };
      this.remember(options.owner, userMessage, refusal);
      return refusal;
    }

    // Part 3 feature 159: the guard sees the model's command before anything
    // else, independent of the Supervisor and of the checks below.
    const guarded = this.enforceGuard('command', this.safe.guard.checkCommand(parsed.command), parsed.command, options.owner);
    if (guarded.refusal !== undefined) {
      this.billing.refundCommand?.();
      this.remember(options.owner, userMessage, guarded.refusal);
      return guarded.refusal;
    }

    // Refuse outright before any approval question is asked — there is no
    // point offering to approve something the executor will refuse anyway.
    try {
      this.security.validateCommand(parsed.command);
    } catch (err) {
      const reason = err instanceof SecurityError ? err.message : String(err);
      logger.warn('Command refused by policy', { command: parsed.command, reason });
      this.billing.refundCommand?.();
      const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason };
      this.remember(options.owner, userMessage, refusal);
      return refusal;
    }

    // Month 15: the operator's policy, before the HITL classification. It can
    // only add: a deny refuses here, require_approval adds its reasons and
    // approvers, and whatever it says approvalReasons still runs in full.
    const commandAgent = this.agentFor(options, 'agent:executor');
    const policy = this.checkPolicy(options.owner, (context) => commandRequest(parsed, context), commandAgent, passportChain(commandAgent, 'agent:executor'));
    if (policy.action === 'deny') {
      this.billing.refundCommand?.();
      const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason: policy.message };
      this.remember(options.owner, userMessage, refusal);
      return refusal;
    }
    // Feature 63 can only add here: a low score is one more reason; a high
    // score is never subtracted from anything (X-6).
    const reasons = [
      ...(policy.action === 'require_approval' ? policy.reasons : []),
      ...approvalReasons(parsed, this.config.hitl.require_for, this.security),
      ...confidenceReasons(parsed),
      ...repoReasons,
      // Feature 159: a request that reads like manipulation never runs without a person.
      ...(options.guardReasons ?? []),
    ];
    // Feature 102: suspicious content in what the model was given adds one reason, nothing else.
    reasons.splice(0, reasons.length, ...addInjectionReasons(reasons));
    // Part 2 feature 96: a low error budget adds a reason to a deploy; only slo.block_when_exhausted refuses one.
    if (isDeployCommand(parsed)) {
      const budget = this.teamProcess.deployBudget();
      if (budget.block !== undefined) {
        this.billing.refundCommand?.();
        const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason: budget.block };
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      reasons.push(...budget.reasons);
    }
    // Month 16: unattended work runs without a person only when the command is read-only,
    // and never when it is destructive, whatever the model said about it.
    if (options.unattended === true) {
      const shell = classifyShellCommand(parsed.command);
      if (parsed.isDestructive || shell.risk === 'destructive') {
        this.billing.refundCommand?.();
        const refusal: CommandResult = {
          status: 'rejected',
          command: parsed.command,
          reason: 'Scheduled jobs and workflows never run destructive actions (' + (shell.risk === 'destructive' ? shell.reason : 'the action is destructive') + ').',
        };
        audit(this.auditState, { type: 'schedule', actor: options.owner === undefined ? 'system' : String(options.owner), target: parsed.command.slice(0, 200), outcome: 'denied', detail: { event: 'unattended_refused' } });
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      if (shell.risk !== 'read') reasons.push('it was started by a schedule or workflow, and ' + shell.reason);
    }
    // Feature 66: anything destructive, by the model's flag or by Vigyl's own
    // checks, always asks a person, and a second model reviews it first. The
    // review can refuse it outright; it can never take the approval away.
    let opinion: SecondOpinion | undefined;
    if (this.isDestructiveCommand(parsed)) {
      if (reasons.length === 0) reasons.push("Vigyl's own check finds it destructive (" + classifyShellCommand(parsed.command).reason + ')');
      opinion = await this.secondOpinion({
        request: userMessage,
        action: parsed.command,
        description: parsed.description,
        reasons,
        workspaceRoot: this.security.workspaceRoot,
      }, onProgress);
      if (opinion?.status === 'blocked') {
        this.billing.refundCommand?.();
        audit(this.auditState, { type: 'second_opinion', actor: options.owner === undefined ? 'system' : String(options.owner), target: parsed.command.slice(0, 200), outcome: 'denied', detail: { concerns: opinion.concerns } });
        const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason: 'A second, independent check blocked this: ' + opinion.concerns.join('; ') };
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      if (opinion !== undefined) reasons.push(...opinionReasons(opinion));
    }
    if (reasons.length > 0) {
      return this.requestApproval(parsed, reasons, options.owner, options.delegates, this.approversFor(policy), {
        agent: commandAgent,
        policyRuleIds: policy.action === 'require_approval' ? policy.ruleIds : [],
        ...(opinion === undefined ? {} : { secondOpinion: opinion }),
      });
    }

    this.counts.commandsRun += 1;
    const result = await this.execute(parsed, onProgress, options.owner);
    this.remember(options.owner, userMessage, result);
    return result;
  }

  /**
   * Answer from an MCP tool, if one fits.
   *
   * Returns undefined to mean "not a tool question", which falls through to the
   * shell path. Every failure here does the same: a router that cannot decide,
   * a model that invents a tool name, a server that is down — none of them
   * should stop someone running their build, so they degrade to the normal
   * route rather than becoming an error.
   */
  private async tryTool(
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
    guardReasons: readonly string[] = [],
  ): Promise<CommandResult | undefined> {
    const tools = this.mcp.getToolManifest();
    if (!mightNeedTool(userMessage, tools)) return undefined;

    let decision;
    try {
      onProgress('🔎 Checking your connected services...');
      const choice = await this.supervisor.chooseTool(userMessage, describeTools(tools));
      decision = parseToolChoice(choice, tools);
    } catch (err) {
      logger.warn('Tool routing failed, falling back to the shell', {
        reason: err instanceof SupervisorError ? err.message : String(err),
      });
      return undefined;
    }

    const call = decision.call;
    if (!call) {
      logger.debug('No tool chosen', { reason: decision.reason });
      return undefined;
    }

    // Part 3 feature 159: the tool call is model output; the guard reads its arguments.
    const guardedCall = this.enforceGuard('tool_call', this.safe.guard.checkToolCall(call.tool, call.args), call.tool, options.owner);
    if (guardedCall.refusal !== undefined) {
      this.billing.refundCommand?.();
      this.remember(options.owner, userMessage, guardedCall.refusal);
      return guardedCall.refusal;
    }

    // Month 15: policy before the gate; it can only refuse or add reasons.
    const toolAgent = this.agentFor(options, 'agent:mcp-guy');
    const policy = this.checkPolicy(options.owner, (context) => toolRequest(this.mcp.findTool(call.tool), call, context), toolAgent, passportChain(toolAgent, 'agent:mcp-guy'));
    if (policy.action === 'deny') {
      this.billing.refundCommand?.();
      const refusal: CommandResult = { status: 'rejected', command: call.tool, reason: policy.message };
      this.remember(options.owner, userMessage, refusal);
      return refusal;
    }

    // Part 3 feature 125: mcp_access before any approval is filed; the hub checks it again when the call runs.
    const access = checkMcpAccess(this.config.mcp_access, call.serverId, this.roleOf(options.owner));
    if (!access.allowed) {
      this.billing.refundCommand?.();
      audit(this.auditState, { type: 'policy_decision', actor: options.owner === undefined ? 'system' : String(options.owner), target: call.tool, outcome: 'denied', detail: { action: 'deny', rule: 'mcp_access', server: call.serverId } });
      const refusal: CommandResult = { status: 'rejected', command: call.tool, reason: access.reason };
      this.remember(options.owner, userMessage, refusal);
      return refusal;
    }

    // The gate reads the tool's own annotations and the operator's keywords.
    // Nothing the model said about its request is consulted here.
    const gate = toolGate(this.mcp.findTool(call.tool), call, this.config.hitl.require_for);
    if (options.unattended === true && this.mcp.findTool(call.tool)?.destructive === true) {
      return { status: 'rejected', command: call.tool, reason: 'Scheduled jobs and workflows never run destructive actions (' + call.tool + ' declares itself destructive).' };
    }
    // Feature 102: suspicious content in the routing prompt adds one reason, nothing else.
    const reasons = addInjectionReasons([...(policy.action === 'require_approval' ? policy.reasons : []), ...gate.reasons, ...guardReasons]);
    // Feature 66 for a tool that declares itself destructive (the gate already asks for it).
    let opinion: SecondOpinion | undefined;
    if (this.mcp.findTool(call.tool)?.destructive === true) {
      opinion = await this.secondOpinion({
        request: userMessage,
        action: `${call.tool} ${JSON.stringify(call.args)}`,
        description: call.description,
        reasons,
        workspaceRoot: this.security.workspaceRoot,
      }, onProgress);
      if (opinion?.status === 'blocked') {
        this.billing.refundCommand?.();
        audit(this.auditState, { type: 'second_opinion', actor: options.owner === undefined ? 'system' : String(options.owner), target: call.tool, outcome: 'denied', detail: { concerns: opinion.concerns } });
        const refusal: CommandResult = { status: 'rejected', command: call.tool, reason: 'A second, independent check blocked this: ' + opinion.concerns.join('; ') };
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      if (opinion !== undefined) reasons.push(...opinionReasons(opinion));
    }
    // Part 2 feature 96: the same error-budget reason for a deploy tool.
    if (DEPLOY_TOOLS.has(call.tool)) {
      const budget = this.teamProcess.deployBudget();
      if (budget.block !== undefined) {
        this.billing.refundCommand?.();
        return { status: 'rejected', command: call.tool, reason: budget.block };
      }
      reasons.push(...budget.reasons);
      // Part 3 feature 172: a deploy's change risk can only add a reason, never remove one.
      reasons.push(...this.changeRiskFor(call));
    }
    // Part 3 feature 168: THE one place a write may skip its approval. decideAutonomy sees every
    // reason computed above; any reason other than "this is a write" keeps the approval, a
    // two-person rule, step-up, the blocklist or a non-person requester keeps it, and destructive
    // always asks (autonomy.ts). Policy deny and mcp_access already refused above.
    const autonomy = this.autonomy.decide(call, reasons, {
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.unattended === true ? { unattended: true } : {}),
    });
    if (autonomy.verdict.act === 'autonomous' && gate.needsApproval) {
      onProgress('Autonomy ' + autonomy.verdict.rule + ': running it without asking, then telling you.');
      const result = await this.runTool(call, this.roleOf(options.owner));
      this.autonomy.afterAutonomous(autonomy, call, result, options.owner);
      this.remember(options.owner, userMessage, result);
      return result;
    }
    if (gate.needsApproval || reasons.length > 0) {
      reasons.push(this.autonomy.approvalLine(autonomy));
      this.counts.approvalsRequested += 1;
      const approval = this.createToolApproval(call, reasons, options.owner, options.delegates, this.approversFor(policy), toolAgent);
      this.trackDecision(approval.id, this.toolSubject(call, policy.action === 'require_approval' ? policy.ruleIds : []));
      auditApproval(this.auditState, 'approval_requested', options.owner, call.tool, 'pending', { reasons, approvalRef: approvalRef(approval.id) }, toolAgent);
      return {
        status: 'approval_required',
        ...this.stepUpView(approval),
        approvalId: approval.id,
        command: `${call.tool} ${JSON.stringify(call.args)}`,
        description: call.description,
        isDestructive: this.mcp.findTool(call.tool)?.destructive === true,
        expiresAt: approval.expiresAt,
        reasons,
        ...(opinion === undefined ? {} : { secondOpinion: opinion }),
      };
    }

    onProgress(`📋 ${call.description}`);
    const result = await this.runTool(call, this.roleOf(options.owner), { agent: toolAgent }, options.owner);
    this.remember(options.owner, userMessage, result);
    return result;
  }

  /**
   * Part 3 feature 128: one tool call from an MCP gateway client
   * (mcp-gateway.ts). The same order as a routed tool call: mcp_access, the
   * policy (deny, or reasons to ask), the tool gate, the deploy error budget;
   * anything that needs a person is filed as an ordinary tool approval and
   * goes to the owner's app and chats. The owner is api:<keyId>, so the
   * approval store refuses any claim the client itself makes (hitl.ts).
   * There is no model here: the client names the tool and its arguments.
   */
  async gatewayToolCall(call: McpToolCall, owner: string, delegates: readonly ApprovalDelegate[] = []): Promise<CommandResult> {
    const tool = this.mcp.findTool(call.tool);
    if (tool === undefined || tool.serverId !== call.serverId) {
      return { status: 'rejected', command: call.tool, reason: `"${call.tool}" is not a tool this daemon knows about` };
    }
    const role = this.roleOf(owner);
    const access = checkMcpAccess(this.config.mcp_access, call.serverId, role);
    if (!access.allowed) {
      audit(this.auditState, { type: 'policy_decision', actor: owner, target: call.tool, outcome: 'denied', detail: { action: 'deny', rule: 'mcp_access', server: call.serverId } });
      return { status: 'rejected', command: call.tool, reason: access.reason };
    }
    const policy = this.checkPolicy(owner, (context) => toolRequest(tool, call, context));
    if (policy.action === 'deny') return { status: 'rejected', command: call.tool, reason: policy.message };
    const gate = toolGate(tool, call, this.config.hitl.require_for);
    const reasons = [...(policy.action === 'require_approval' ? policy.reasons : []), ...gate.reasons];
    if (DEPLOY_TOOLS.has(call.tool)) {
      const budget = this.teamProcess.deployBudget();
      if (budget.block !== undefined) return { status: 'rejected', command: call.tool, reason: budget.block };
      reasons.push(...budget.reasons);
    }
    if (gate.needsApproval || reasons.length > 0) {
      this.counts.approvalsRequested += 1;
      const approval = this.createToolApproval(call, reasons, owner, delegates, this.approversFor(policy));
      this.trackDecision(approval.id, this.toolSubject(call, policy.action === 'require_approval' ? policy.ruleIds : []));
      auditApproval(this.auditState, 'approval_requested', owner, call.tool, 'pending', { reasons, approvalRef: approvalRef(approval.id), via: 'mcp_gateway' });
      return {
        status: 'approval_required',
        approvalId: approval.id,
        command: `${call.tool} ${JSON.stringify(call.args)}`,
        description: call.description,
        isDestructive: tool.destructive === true,
        expiresAt: approval.expiresAt,
        reasons,
      };
    }
    return this.runTool(call, role, undefined, owner);
  }

  /** The tools the gateway may list: everything the hub connected. */
  gatewayTools(): readonly McpTool[] {
    return this.mcp.getToolManifest();
  }

  /** Part 3 feature 123: a tool's MCP App page, for the dashboard's sandbox. */
  mcpAppPage(tool: string): Promise<McpAppPage | undefined> {
    return this.mcp.readAppPage(tool);
  }

  /**
   * Part 3 feature 159: THE place a guard verdict is enforced. Every caller
   * (input, command, tool call, patch, and the final check before a command
   * runs) passes the guard's verdict through here and does what it returns:
   * a refusal to hand back, or approval reasons to add. Nothing the
   * Supervisor says reaches this function.
   */
  private enforceGuard(subject: GuardSubject, verdict: GuardVerdict, target: string, owner: ApprovalOwner | undefined): { refusal?: RejectedResult; reasons: string[] } {
    if (verdict.action === 'allow') {
      if (verdict.reasons.length > 0) {
        audit(this.auditState, { type: 'guard_decision', actor: owner === undefined ? 'system' : String(owner), target: subject, outcome: 'pending', detail: { check: 'manipulation', reasons: verdict.reasons.slice(0, 5) } });
      }
      return { reasons: verdict.reasons };
    }
    // The target may hold the very secret that was caught: only its scrubbed start is kept.
    const shown = scrubString(target).slice(0, 120);
    logger.warn('GUARD ' + (verdict.action === 'block' ? 'BLOCKED' : 'REFUSED'), { subject, check: verdict.check, target: shown });
    audit(this.auditState, { type: 'guard_decision', actor: owner === undefined ? 'system' : String(owner), target: subject + ': ' + shown, outcome: 'denied', detail: { check: verdict.check } });
    return {
      refusal: { status: 'rejected', ...(subject === 'command' ? { command: shown } : {}), reason: verdict.reason },
      reasons: [],
    };
  }

  /**
   * "/agent <name> <request>" (Month 9; custom-agents.ts). Charged once per
   * run. Its tool calls take the same gate and the same approval store as a
   * routed tool call; nothing in the agent's file can skip either.
   */
  private async runCustomAgent(
    agentRequest: AgentRequest,
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    // Part 3: a custom agent is agent:custom.<name>, with its own passport. A
    // name that is not an agent name never runs (handleAgentRequest refuses it
    // before any tool call), so its stand-in id is never consulted.
    const agent = isAgentId('agent:custom.' + agentRequest.name) ? customAgentId(agentRequest.name) : 'agent:custom.invalid';
    // Part 3 feature 182: a packaged agent runs only as the reviewed file that was installed.
    const packaged = packagedAgentProblem(this.security.workspaceRoot, agentRequest.name);
    if (packaged !== undefined) return { status: 'rejected', reason: packaged };
    const result = await handleAgentRequest(agentRequest, {
      workspaceRoot: this.security.workspaceRoot,
      configuredModel: resolveLlm(this.config).model,
      llm: this.llm,
      tools: this.mcp.getToolManifest(),
      triggers: this.config.hitl.require_for,
      charge: () => this.billing.recordCommand(),
      // Month 15: the gate let this call through; the policy still may not.
      // An agent cannot stop to ask, so a policy approval refuses the call.
      callTool: async (call) => {
        const policy = this.checkPolicy(options.owner, (context) => toolRequest(this.mcp.findTool(call.tool), call, context), agent);
        if (policy.action === 'deny') return { text: 'Refused by policy: ' + policy.message, isError: true };
        if (policy.action === 'require_approval') {
          return { text: 'Refused: ' + policy.reasons.join('; ') + '. Ask for this tool on its own, so it can be approved.', isError: true };
        }
        // Feature 102: after suspicious content this call would need approval, and an agent cannot stop to ask.
        if (currentInjectionScope()?.suspicious === true) {
          return { text: 'Refused: ' + addInjectionReasons([]).join('; ') + '. Ask for this tool on its own, so it can be approved.', isError: true };
        }
        return this.runTool(call, undefined, { agent });
      },
      onApprovalNeeded: async (call, gateReasons) => {
        const policy = this.checkPolicy(options.owner, (context) => toolRequest(this.mcp.findTool(call.tool), call, context), agent);
        if (policy.action === 'deny') return { status: 'rejected', command: call.tool, reason: policy.message };
        const reasons = [...(policy.action === 'require_approval' ? policy.reasons : []), ...gateReasons];
        // Feature 66: a custom agent's destructive tool call is reviewed too.
        if (this.mcp.findTool(call.tool)?.destructive === true) {
          const opinion = await this.secondOpinion({
            request: userMessage,
            action: `${call.tool} ${JSON.stringify(call.args)}`,
            description: call.description,
            reasons,
            workspaceRoot: this.security.workspaceRoot,
          }, onProgress);
          if (opinion?.status === 'blocked') {
            audit(this.auditState, { type: 'second_opinion', actor: options.owner === undefined ? 'system' : String(options.owner), target: call.tool, outcome: 'denied', detail: { concerns: opinion.concerns, agent: agentRequest.name } });
            return { status: 'rejected', command: call.tool, reason: 'A second, independent check blocked this: ' + opinion.concerns.join('; ') };
          }
          if (opinion !== undefined) reasons.push(...opinionReasons(opinion));
        }
        this.counts.approvalsRequested += 1;
        const approval = this.createToolApproval(call, reasons, options.owner, options.delegates, this.approversFor(policy), agent);
        auditApproval(this.auditState, 'approval_requested', options.owner, call.tool, 'pending', { reasons, agent: agentRequest.name, approvalRef: approvalRef(approval.id) }, agent);
        return {
          status: 'approval_required',
          ...this.stepUpView(approval),
          approvalId: approval.id,
          command: `${call.tool} ${JSON.stringify(call.args)}`,
          description: call.description,
          isDestructive: this.mcp.findTool(call.tool)?.destructive === true,
          expiresAt: approval.expiresAt,
          reasons,
        };
      },
      onProgress,
    });
    if (result.status !== 'approval_required') this.remember(options.owner, userMessage, result);
    return result;
  }

  /** "/k8s heal" (Month 11). Charged once; a malformed one is refused and not charged. */
  private async runK8sCommand(
    command: K8sCommand,
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    this.billing.recordCommand();
    const result = await this.playbooks.heal(command.namespace, command.deployment, {
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
      onProgress,
    });
    if (result.status !== 'approval_required') this.remember(options.owner, userMessage, result);
    return result;
  }

  /**
   * Feature 93: the two-person requirement for a request, when a two_person
   * rule matches it. Undefined keeps the single-approver rule.
   */
  private twoPersonFor(request: TwoPersonRequest): { requirement: TwoPersonRequirement; reason: string } | undefined {
    const match = matchTwoPerson(this.config.two_person, request);
    if (match === undefined) return undefined;
    const role = match.rule.approver_role;
    const requirement: TwoPersonRequirement = {
      ruleId: match.ruleId,
      timeoutMs: match.timeoutMs,
      ...(role === undefined
        ? {}
        : { approverCheck: (claimer: ApprovalOwner | undefined) => claimer !== undefined && !isApiOwner(claimer) && roleAtLeast(this.roleOf(claimer), role) }),
    };
    return { requirement, reason: twoPersonReason(match) };
  }

  /**
   * Every tool approval is made here, so a two-person rule sees all of them.
   * A matching rule's reason is appended to `reasons`, which the callers
   * return to the requester.
   */
  private createToolApproval(
    call: McpToolCall,
    reasons: string[],
    owner: ApprovalOwner | undefined,
    delegates: readonly ApprovalDelegate[] = [],
    approvers?: ApproverCheck,
    agent: string = 'agent:mcp-guy',
  ): PendingApproval<McpToolCall> {
    let detail = '';
    try {
      detail = JSON.stringify(call.args ?? {});
    } catch {
      detail = '';
    }
    const request: TwoPersonRequest = { kind: 'tool', subject: call.tool, detail, risk: toolRisk(this.mcp.findTool(call.tool), call) };
    const twoPerson = this.twoPersonFor(request);
    if (twoPerson !== undefined) reasons.push(twoPerson.reason);
    // Part 3 feature 139: a step-up rule adds its factor (and, for a second approver, the two-person path).
    const stepUp = this.stepUpFor(request, twoPerson?.requirement);
    if (stepUp !== undefined) reasons.push(stepUp.reason);
    const approval = this.toolApprovals.create(call, reasons, owner, delegates, approvers, stepUp?.twoPerson ?? twoPerson?.requirement, stepUp?.stepUp);
    this.noteApprovalAgent(approval.id, agent);
    return approval;
  }

  /** Remember which agent an approval is for (bounded: approvals expire, the map is trimmed). */
  private noteApprovalAgent(approvalId: string, agent: string): void {
    this.approvalAgents.set(approvalId, agent);
    while (this.approvalAgents.size > 1000) {
      const oldest = this.approvalAgents.keys().next().value;
      if (oldest === undefined) break;
      this.approvalAgents.delete(oldest);
    }
  }

  /** What the app needs to ask for a second factor, from the pending approval. */
  private stepUpView(approval: { stepUp?: StepUpRequirement }): { stepUp?: { factor: 'totp' | 'second_approver' | 'either'; rule: string } } {
    return approval.stepUp === undefined ? {} : { stepUp: { factor: approval.stepUp.factor, rule: approval.stepUp.ruleId } };
  }

  /**
   * After a claim that a two-person approval refused or only half-approved:
   * the result to return, already audited. Undefined for every other claim
   * outcome, so the caller carries on exactly as before.
   */
  private twoPersonOutcome<T>(
    claim: ClaimResult<T>,
    approvalId: string,
    claimer: ApprovalOwner | undefined,
    store: ApprovalStore<T>,
    what: (subject: T) => { target: string; command: string; description: string; isDestructive: boolean },
  ): CommandResult | undefined {
    if (claim.ok) return undefined;
    if (claim.failure !== 'partial' && claim.failure !== 'requester' && claim.failure !== 'same_approver') {
      // A wrong_owner on a two-person approval is audited here too: who tried matters.
      const pending = store.peek(approvalId);
      if (claim.failure !== 'wrong_owner' || pending?.twoPerson === undefined) return undefined;
    }
    const pending = store.peek(approvalId);
    const facts = pending === undefined ? undefined : what(pending.subject);
    const ref = approvalRef(approvalId);
    const rule = pending?.twoPerson?.requirement.ruleId;
    if (claim.failure === 'partial' && pending !== undefined && facts !== undefined && claim.first !== undefined) {
      auditApproval(this.auditState, 'approval_granted', claimer, facts.target, 'pending', {
        twoPerson: 'first',
        rule,
        at: new Date(claim.first.at).toISOString(),
        approvalRef: ref,
      });
      return {
        status: 'approval_required',
        approvalId,
        command: facts.command,
        description: facts.description,
        isDestructive: facts.isDestructive,
        expiresAt: pending.expiresAt,
        reasons: [
          'first approval recorded (by ' + String(claim.first.by) + ' at ' + new Date(claim.first.at).toISOString() + ')',
          'a second, different approver is needed; the requester cannot be one of them',
          ...pending.reasons,
        ],
      };
    }
    auditApproval(this.auditState, 'approval_granted', claimer, facts?.target ?? approvalId, 'denied', {
      twoPerson: 'refused',
      failure: claim.failure,
      ...(rule === undefined ? {} : { rule }),
      ...(claim.first === undefined ? {} : { first: String(claim.first.by) }),
      approvalRef: ref,
    });
    return { status: 'rejected', reason: explainClaimFailure(claim.failure) };
  }

  /** A tool approval in toolApprovals, counted and audited like a routed call's. */
  private requestToolApproval(
    call: McpToolCall,
    given: readonly string[],
    owner: ApprovalOwner | undefined,
    delegates: readonly ApprovalDelegate[] = [],
    agent: string = 'agent:mcp-guy',
  ): ApprovalRequiredResult {
    // A copy: createToolApproval may add a two-person reason, and the caller's list is its own.
    const reasons = [...given];
    this.counts.approvalsRequested += 1;
    const approval = this.createToolApproval(call, reasons, owner, delegates, undefined, agent);
    auditApproval(this.auditState, 'approval_requested', owner, call.tool, 'pending', { reasons, approvalRef: approvalRef(approval.id) }, agent);
    return {
      status: 'approval_required',
      ...this.stepUpView(approval),
      approvalId: approval.id,
      command: `${call.tool} ${JSON.stringify(call.args)}`,
      description: call.description,
      isDestructive: this.mcp.findTool(call.tool)?.destructive === true,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /**
   * Hear about proposals (Month 11): deploy regressions and Kubernetes
   * incidents. Telegram sends the approval with buttons, Slack the text.
   * Returns a function that stops it.
   */
  onProposal(listener: (proposal: DaemonProposal) => void): () => void {
    this.proposalListeners.push(listener);
    return () => {
      const index = this.proposalListeners.indexOf(listener);
      if (index !== -1) this.proposalListeners.splice(index, 1);
    };
  }

  /**
   * One proposal, sent once: an app alert, the listeners (Telegram sends an
   * approval with buttons to the owner's chats, Slack the text), and, when
   * there is nothing to approve, the chats that sent /monitor on.
   */
  private emitProposal(proposal: DaemonProposal): void {
    const tail = proposal.approval === undefined ? '' : ' Approve or deny it in Telegram.';
    this.alerts.publish({ source: 'health', level: 'critical', title: proposal.title, text: proposal.text + tail });
    if (proposal.approval === undefined) {
      const chatIds = this.monitor.subscribedChatIds;
      if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'proposal', message: proposal.title + ': ' + proposal.text }]);
    }
    for (const listener of [...this.proposalListeners]) {
      try {
        listener(proposal);
      } catch (err) {
        logger.warn('Proposal listener failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /**
   * A deploy regressed. The rollback, when there is one, becomes a pending
   * tool approval with no owner (any authorized chat or paired device may
   * decide; an API key never can). Never run here: correction X-9.
   */
  private deliverRegression(notice: RegressionNotice): void {
    const rollback = notice.rollback.call;
    let approval: ApprovalRequiredResult | undefined;
    if (rollback !== undefined) {
      const gate = toolGate(this.mcp.findTool(rollback.tool), rollback, this.config.hitl.require_for);
      approval = this.requestToolApproval(rollback, ['a rollback is a deploy: Vigyl never rolls back on its own', ...gate.reasons], undefined, [], 'agent:monitor');
    }
    this.emitProposal({ title: notice.title, text: notice.text, ...(approval === undefined ? {} : { approval }) });
  }

  /** kubernetes.playbooks.enabled: read pods on the health interval and ask before any playbook starts. */
  private startK8sMonitor(): void {
    const kube = (this.config.kubernetes ?? KubernetesConfigSchema.parse({})).playbooks;
    if (!kube.enabled || kube.namespaces.length === 0 || this.k8sTimer !== undefined) return;
    const ms = Math.max(1_000, this.config.monitor.interval_seconds * 1_000);
    this.k8sTimer = setInterval(() => void this.checkKubernetes(), ms);
    this.k8sTimer.unref?.();
  }

  /** One pass of the Kubernetes monitor hook. Public for tests and a manual check. */
  async checkKubernetes(): Promise<number> {
    const kube = (this.config.kubernetes ?? KubernetesConfigSchema.parse({})).playbooks;
    if (!kube.enabled) return 0;
    try {
      const found = await this.playbooks.proposeIncidents(kube.namespaces);
      for (const item of found) this.emitProposal({ title: 'Kubernetes incident', text: item.text, approval: item.approval });
      return found.length;
    } catch (err) {
      logger.warn('Kubernetes playbook check failed', { reason: err instanceof Error ? err.message : String(err) });
      return 0;
    }
  }

  /** One deploy-watch reading now. For tests; the timer calls it otherwise. */
  async checkDeployWatch(): Promise<void> {
    await this.deployWatch.tick();
  }

  private async runRunbookCommand(
    request: RunbookRequest,
    userMessage: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    const result = await this.safe.task('runbook', request.action === 'run' ? request.id : request.action, () => this.runbooks.handle(request, {
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
      onProgress,
      charge: () => this.billing.recordCommand(),
    }));
    if (result.status === 'approval_required') this.counts.approvalsRequested += 1;
    else this.remember(options.owner, userMessage, result);
    return result;
  }

  /**
   * secrets_gate (Month 15): scan the workspace before a deploy. Returns the
   * reason when the deploy must not run; findings are alerted and audited
   * either way. A missing gitleaks returns undefined: never blocks.
   */
  private async secretsGateBlock(target: string): Promise<string | undefined> {
    if (!this.secretsGate.enabled) return undefined;
    const verdict: GateVerdict = await this.secretsGate.check();
    if (verdict.status === 'findings' || verdict.status === 'error') {
      const findings = verdict.status === 'findings' ? verdict.findings : [];
      this.alerts.publish({
        source: 'health',
        level: verdict.blocked ? 'error' : 'warning',
        title: verdict.status === 'error' ? 'Secrets scan failed before a deploy' : verdict.blocked ? 'Deploy blocked: secrets found' : 'Secrets found before a deploy',
        text: verdict.status === 'findings' ? findingsMessage(findings, verdict.blocked) : verdict.reason,
      });
      audit(this.auditState, {
        type: 'command_run',
        actor: 'system',
        target,
        outcome: verdict.blocked ? 'denied' : 'success',
        detail: {
          gate: 'secrets',
          ...(verdict.status === 'error' ? { error: verdict.reason.slice(0, 200) } : {}),
          findings: findings.length,
          rules: [...new Set(findings.map((f) => f.rule))].slice(0, 10),
        },
      });
    }
    return blockReason(verdict);
  }

  /** Certificate and domain expiry alerts (Month 15); `certbot renew` is only ever proposed. */
  private deliverExpiry(alerts: readonly ExpiryAlert[]): void {
    const chatIds = this.monitor.subscribedChatIds;
    for (const alert of alerts) {
      const propose = alert.kind === 'cert' && (this.config.cert_watch?.propose_renew ?? false);
      if (propose) {
        const parsed: ParsedCommand = {
          action: 'exec',
          target: alert.host,
          command: RENEW_COMMAND,
          isDestructive: false,
          description: 'Renew certificates due for renewal (certbot renew), for ' + alert.host + '.',
          requiresApproval: true,
        };
        const approval = this.requestApproval(parsed, ['certbot renew changes certificates on this machine: Vigyl never renews on its own'], undefined, [], undefined, { agent: 'agent:monitor' });
        this.emitProposal({ title: alert.title, text: alert.text, approval });
        continue;
      }
      this.alerts.publish({ source: 'health', level: alert.kind === 'name' || alert.daysLeft <= 7 ? 'error' : 'warning', title: alert.title, text: alert.text });
      if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'cert:' + alert.host, message: alert.title + ': ' + alert.text }]);
    }
  }

  private deliverBackupFailure(run: BackupRun): void {
    const text = formatBackupRun(run);
    this.alerts.publish({ source: 'health', level: 'error', title: 'Backup check failed: ' + run.job, text });
    const chatIds = this.monitor.subscribedChatIds;
    if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'backup:' + run.job, message: text }]);
  }

  /** One certificate check now (the daily timer calls it otherwise). */
  async checkCertificates(): Promise<ExpiryAlert[]> {
    return (await this.certWatcher.check()).alerts;
  }

  /** Verify the backup jobs now, or one by name (the daily timer calls it otherwise). */
  async verifyBackups(job?: string): Promise<BackupRun[]> {
    return this.backupVerifier.verifyAll(job);
  }

  /** Call a tool that has already been allowed. */
  private async runTool(call: McpToolCall, requester?: RequesterRole, identity?: OutboundIdentity, owner?: ApprovalOwner): Promise<ToolCallResult> {
    // Part 3 feature 159: every tool call, approved or not, meets the guard before it is sent.
    const guarded = this.enforceGuard('tool_call', this.safe.guard.checkToolCall(call.tool, call.args), call.tool, owner);
    if (guarded.refusal !== undefined) return { status: 'tool_result', tool: call.tool, description: call.description, text: guarded.refusal.reason, isError: true };
    // Part 3 feature 186: a model restart during an open incident needs incident_override with a reason,
    // which the approver saw in the arguments. The inference server repeats both in its result.
    if (INCIDENT_GUARDED_TOOLS.has(call.tool) && call.args.incident_override !== true) {
      const open = this.incidents.list().filter((incident) => incident.status !== 'resolved' && incident.owner !== INVESTIGATOR_ACTOR);
      if (open.length > 0) {
        return { status: 'tool_result', tool: call.tool, description: call.description, text: 'Refused: ' + open.length + ' incident(s) are open, and a restart can make one worse. Ask again with incident_override: true and a reason if it is the fix.', isError: true };
      }
    }
    if (SECRETS_GATE_TOOLS.has(call.tool)) {
      // Part 2, feature 88: a deploy inside a freeze is refused unless an override was approved.
      const frozen = this.devWorkflow.freezeBlock(call.tool);
      if (frozen !== undefined) return { status: 'tool_result', tool: call.tool, description: call.description, text: frozen, isError: true };
      const blocked = await this.secretsGateBlock(call.tool);
      if (blocked !== undefined) {
        return { status: 'tool_result', tool: call.tool, description: call.description, text: blocked, isError: true };
      }
    }
    this.counts.toolCalls += 1;
    this.counts.toolsByServer[call.serverId] = (this.counts.toolsByServer[call.serverId] ?? 0) + 1;
    // Part 3 feature 158: a restore point before a risky call, where one exists.
    const risky = toolGate(this.mcp.findTool(call.tool), call, this.config.hitl.require_for).needsApproval;
    const dbPoint = risky && call.tool === 'sql_write' ? await this.safe.snapshotBeforeSqlWrite(call) : undefined;
    try {
      const raw = await this.mcp.callTool(call.tool, call.args, {
        ...(requester === undefined ? {} : { requester }),
        ...(identity === undefined ? {} : { identity }),
      });
      if (raw.isError === true) this.counts.toolErrors += 1;
      const text = resultToText(raw);
      // Feature 102: a tool result is untrusted data; a hit shows as a warning on the result.
      checkUntrusted(text, 'tool result ' + call.tool);
      let checkpoint: Checkpoint | undefined;
      if (raw.isError !== true && risky) checkpoint = await this.toolCheckpoint(call, text, owner, dbPoint);
      if (raw.isError !== true && DEPLOY_TOOLS.has(call.tool)) {
        this.deployWatch.deployed({ kind: 'tool', tool: call.tool, args: call.args, resultText: text });
      }
      // Part 2, feature 87: a flag change goes on every open incident's timeline.
      if (raw.isError !== true && FLAG_CHANGE_TOOLS.has(call.tool)) this.devWorkflow.recordFlagChange(call, text);
      // Part 3 feature 169: every finished write counts for earned trust; a failure lowers its level at once.
      this.autonomy.recordOutcome(call, raw.isError === true);
      return {
        status: 'tool_result',
        tool: call.tool,
        description: call.description,
        text,
        isError: raw.isError === true,
        ...(checkpoint === undefined ? {} : { undo: undoOffer(checkpoint) }),
      };
    } catch (err) {
      this.counts.toolErrors += 1;
      logger.warn('Tool call failed', { tool: call.tool, reason: String(err) });
      if (!(err instanceof McpAccessError)) this.autonomy.recordOutcome(call, true);
      return {
        status: 'tool_result',
        tool: call.tool,
        description: call.description,
        text: `That did not work: ${(err as Error).message}`,
        isError: true,
      };
    }
  }

  /** A snapshot for `/stats`. */
  get stats(): DaemonStats {
    return {
      ...this.counts,
      toolsByServer: { ...this.counts.toolsByServer },
      uptimeMs: this.startedAt === undefined ? 0 : Date.now() - this.startedAt,
    };
  }

  /** The MCP tools on offer, for `/mcp`. */
  get mcpTools(): readonly McpTool[] {
    return this.mcp.getToolManifest();
  }

  get mcpServers(): readonly string[] {
    return this.mcp.connectedServers;
  }

  private requestApproval(
    parsed: ParsedCommand,
    given: readonly string[],
    owner: ApprovalOwner | undefined,
    delegates: readonly ApprovalDelegate[] = [],
    approvers?: ApproverCheck,
    extras: { policyRuleIds?: readonly string[]; secondOpinion?: SecondOpinion; agent?: string } = {},
  ): ApprovalRequiredResult {
    this.counts.approvalsRequested += 1;
    const reasons = [...given];
    const agent = extras.agent ?? 'agent:executor';
    // Feature 93: a matching two-person rule adds its reason and its requirement.
    const request: TwoPersonRequest = { kind: 'command', subject: parsed.command, risk: commandRisk(parsed) };
    const twoPerson = this.twoPersonFor(request);
    if (twoPerson !== undefined) reasons.push(twoPerson.reason);
    // Part 3 feature 139: a step-up rule adds its factor (and, for a second approver, the two-person path).
    const stepUp = this.stepUpFor(request, twoPerson?.requirement);
    if (stepUp !== undefined) reasons.push(stepUp.reason);
    const approval = this.approvals.create(parsed, reasons, owner, delegates, approvers, stepUp?.twoPerson ?? twoPerson?.requirement, stepUp?.stepUp);
    this.noteApprovalAgent(approval.id, agent);
    this.trackDecision(approval.id, this.commandSubject(parsed, extras.policyRuleIds ?? []));
    auditApproval(this.auditState, 'approval_requested', owner, parsed.command, 'pending', { reasons, approvalRef: approvalRef(approval.id) }, agent);
    const confidence = confidenceView(parsed);
    return {
      status: 'approval_required',
      ...this.stepUpView(approval),
      approvalId: approval.id,
      command: parsed.command,
      description: parsed.description,
      isDestructive: parsed.isDestructive,
      expiresAt: approval.expiresAt,
      reasons,
      ...(confidence === undefined ? {} : { confidence }),
      ...(extras.secondOpinion === undefined ? {} : { secondOpinion: extras.secondOpinion }),
    };
  }

  /**
   * Run a previously approved command.
   *
   * Executes the stored ParsedCommand verbatim — no second trip through the
   * model — so what runs is exactly what the user was shown and agreed to.
   */
  async approve(
    approvalId: string,
    onProgress: ProgressReporter,
    options: HandleOptions = {},
  ): Promise<CommandResult> {
    if (!this.running) throw new DaemonNotStartedError();
    // Feature 102: a self-heal run after the approval fences command output; hits are audited.
    const scope = new InjectionScope((hit) => this.auditInjection(hit, options.owner));
    const result = await withInjectionScope(scope, () => this.approveInScope(approvalId, onProgress, options));
    return withInjectionNotice(result, scope);
  }

  private async approveInScope(
    approvalId: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {
    if (!this.running) throw new DaemonNotStartedError();
    // Part 3: the approval continues the trace of the request that asked for it.
    return runObserved({ kind: 'approval', request: 'an approval', owner: options.owner === undefined ? undefined : String(options.owner), approvalId, decision: 'approved' },
      () => this.approveObserved(approvalId, onProgress, options));
  }

  private async approveObserved(
    approvalId: string,
    onProgress: ProgressReporter,
    options: HandleOptions,
  ): Promise<CommandResult> {

    // Part 3 feature 179: a purchase. Its own store only lets a paired app device claim it.
    const purchase = await this.purchases.approve(approvalId, options.owner);
    if (purchase !== undefined) {
      if (purchase.status === 'tool_result' && !purchase.isError) this.counts.approvalsGranted += 1;
      return purchase;
    }

    if (this.executor.isRunning) {
      return { status: 'busy', reason: 'A command is already running. Wait for it to finish.' };
    }

    // Part 2 (97-100): a ban, a config restore or a new baseline, from their own store.
    const security = await this.securityTrust.approve(approvalId, options.owner);
    if (security !== undefined) {
      if (security.status === 'tool_result' && !security.isError) this.counts.approvalsGranted += 1;
      return security;
    }

    // A CI heal's approval runs its retry or pull request, nothing else.
    const ci = await this.ciHealer.approve(approvalId, options.owner, onProgress);
    if (ci !== undefined) {
      if (ci.status !== 'rejected') this.counts.approvalsGranted += 1;
      return execResult(ci);
    }

    // Part 2: a preview teardown, freeze override, canary step or dependency upgrade.
    const dev = await this.devWorkflow.approve(approvalId, options.owner, onProgress);
    if (dev !== undefined) {
      if (dev.status !== 'rejected') this.counts.approvalsGranted += 1;
      auditApproval(this.auditState, 'approval_granted', options.owner, approvalId, dev.status === 'rejected' ? 'denied' : 'success', { approvalRef: approvalRef(approvalId), devWorkflow: true });
      return dev;
    }

    // Tool approvals live in their own store, so a token for "deploy to
    // production" can never be claimed as a tool call or the reverse.
    const evidence = options.stepUp?.totp === undefined ? {} : { totp: options.stepUp.totp };
    const approvalAgent = this.approvalAgents.get(approvalId);
    const toolClaim = this.toolApprovals.claim(approvalId, options.owner, evidence);
    // Feature 93: a two-person tool approval's first yes, or a refused one, ends here.
    const toolTwoPerson = this.twoPersonOutcome(toolClaim, approvalId, options.owner, this.toolApprovals, (call) => ({
      target: call.tool,
      command: `${call.tool} ${JSON.stringify(call.args)}`,
      description: call.description,
      isDestructive: this.mcp.findTool(call.tool)?.destructive === true,
    }));
    if (toolTwoPerson !== undefined) return toolTwoPerson;
    if (toolClaim.ok) {
      const call = toolClaim.approval.subject;
      // Month 15: a deny added to the policy since the request still wins.
      // Part 3: and so does the agent's passport, revoked or narrowed since.
      const toolAgent = approvalAgent ?? 'agent:mcp-guy';
      const recheck = this.checkPolicy(toolClaim.approval.owner, (context) => toolRequest(this.mcp.findTool(call.tool), call, context), toolAgent, passportChain(toolAgent, 'agent:mcp-guy'));
      if (recheck.action === 'deny') {
        auditApproval(this.auditState, 'approval_granted', options.owner, call.tool, 'denied', { policy: recheck.ruleId, approvalRef: approvalRef(approvalId) }, toolAgent);
        return { status: 'rejected', command: call.tool, reason: recheck.message };
      }
      this.counts.approvalsGranted += 1;
      this.approvalAgents.delete(approvalId);
      auditApproval(this.auditState, 'approval_granted', options.owner, call.tool, 'success', {
        approvalRef: approvalRef(approvalId),
        ...votesDetail(toolClaim.votes),
        ...(toolClaim.stepUp === undefined ? {} : { stepUp: toolClaim.stepUp }),
        approved: approvedForLine(String(options.owner ?? 'local'), toolAgent),
      }, toolAgent);
      this.learnDecision(approvalId, 'approved');
      // A playbook start or step (Month 11): the runner runs the approved call and carries on.
      const fromPlaybook = await this.playbooks.approved(approvalId, {
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(options.delegates === undefined ? {} : { delegates: options.delegates }),
        onProgress,
      });
      if (fromPlaybook !== undefined) {
        if (fromPlaybook.status !== 'approval_required') this.remember(options.owner, call.description, fromPlaybook);
        return fromPlaybook;
      }
      onProgress('✅ ' + approvedForLine(String(options.owner ?? 'local'), toolAgent) + ': ' + call.description);
      const toolResult = await this.runTool(call, this.roleOf(toolClaim.approval.owner), this.outboundIdentity(call, toolAgent, options.owner), toolClaim.approval.owner ?? options.owner);
      this.remember(options.owner, call.description, toolResult, toolAgent);
      this.automationSettled(approvalId, 'approved', toolResult);
      return toolResult;
    }

    // Month 16: a /schedule confirmation saves the schedule; a workflow step's yes continues the run.
    const draftClaim = this.scheduler.drafts.claim(approvalId, options.owner);
    if (draftClaim.ok) {
      this.counts.approvalsGranted += 1;
      auditApproval(this.auditState, 'approval_granted', options.owner, 'schedule', 'success', { approvalRef: approvalRef(approvalId) });
      return this.scheduler.confirm(draftClaim.approval);
    }
    const workflowClaim = this.workflows.approvals.claim(approvalId, options.owner);
    if (workflowClaim.ok) {
      this.counts.approvalsGranted += 1;
      auditApproval(this.auditState, 'approval_granted', options.owner, 'workflow ' + workflowClaim.approval.subject.workflow.name, 'success', { approvalRef: approvalRef(approvalId) });
      return this.workflows.resume(workflowClaim.approval);
    }

    // Part 3 features 156 and 158: an undo, or applying a fix tested in a copy.
    const safe = await this.safe.approve(approvalId, options.owner, onProgress);
    if (safe !== undefined) {
      if (safe.status !== 'rejected') this.counts.approvalsGranted += 1;
      auditApproval(this.auditState, 'approval_granted', options.owner, approvalId, safe.status === 'rejected' ? 'denied' : 'success', { approvalRef: approvalRef(approvalId) });
      return safe;
    }

    // Month 13: a runbook step's approval, from its own store.
    const runbookClaim = this.runbooks.approvals.claim(approvalId, options.owner);
    if (runbookClaim.ok) {
      this.counts.approvalsGranted += 1;
      const result = await this.safe.task('runbook', runbookClaim.approval.subject.runbook.id, () => this.runbooks.resume(runbookClaim.approval, options.owner, onProgress));
      if (result.status === 'approval_required') this.counts.approvalsRequested += 1;
      else this.remember(options.owner, '/runbook run ' + runbookClaim.approval.subject.runbook.id, result);
      return result;
    }

    // Month 15: a grant request, which only an admin who is not the requester may claim.
    const grantClaim = this.grantApprovals.claim(approvalId, options.owner);
    if (grantClaim.ok) return this.finishGrant(grantClaim.approval, options.owner);

    // Part 2, feature 62: a policy suggestion. Only here, after a person with
    // the owner or admin role said yes, does policy.json change.
    const suggestionClaim = this.suggestionApprovals.claim(approvalId, options.owner);
    if (suggestionClaim.ok) return this.finishSuggestion(suggestionClaim.approval, options.owner);

    // Part 2 feature 91: sending a shift handover, from its own store.
    const handoverClaim = this.teamProcess.handovers.approvals.claim(approvalId, options.owner);
    if (handoverClaim.ok) {
      const sent = this.teamProcess.handovers.finishSend(handoverClaim, options.owner);
      if (sent.kind === 'text' && sent.ok) this.counts.approvalsGranted += 1;
      auditApproval(this.auditState, 'approval_granted', options.owner, 'handover ' + handoverClaim.approval.subject.handoverId, sent.kind === 'text' && sent.ok ? 'success' : 'denied', { approvalRef: approvalRef(approvalId) });
      return { status: 'tool_result', tool: 'handover', description: sent.title, text: sent.kind === 'text' ? sent.text : '', isError: !(sent.kind === 'text' && sent.ok) };
    }

    const claim = this.approvals.claim(approvalId, options.owner, evidence);
    const commandTwoPerson = this.twoPersonOutcome(claim, approvalId, options.owner, this.approvals, (parsed) => ({
      target: parsed.command,
      command: parsed.command,
      description: parsed.description,
      isDestructive: parsed.isDestructive,
    }));
    if (commandTwoPerson !== undefined) return commandTwoPerson;
    if (!claim.ok) {
      // Report the command store's failure: the tool store returning 'unknown'
      // for a command id is noise, but a genuinely expired tool token must
      // still say "expired", so a non-unknown tool failure wins.
      const others = [toolClaim.failure, runbookClaim.failure, grantClaim.failure, suggestionClaim.failure, handoverClaim.failure];
      const other = others.find((failure) => failure !== 'unknown') ?? 'unknown';
      const failure = other === 'unknown' ? claim.failure : other;
      auditApproval(this.auditState, 'approval_granted', options.owner, approvalId, 'denied', { failure });
      return { status: 'rejected', reason: explainClaimFailure(failure) };
    }

    // Month 15: a deny added to the policy since the request still wins.
    const commandAgent = approvalAgent ?? 'agent:executor';
    const recheck = this.checkPolicy(claim.approval.owner, (context) => commandRequest(claim.approval.subject, context), commandAgent, passportChain(commandAgent, 'agent:executor'));
    if (recheck.action === 'deny') {
      auditApproval(this.auditState, 'approval_granted', options.owner, claim.approval.subject.command, 'denied', { policy: recheck.ruleId, approvalRef: approvalRef(approvalId) }, commandAgent);
      return { status: 'rejected', command: claim.approval.subject.command, reason: recheck.message };
    }

    this.counts.approvalsGranted += 1;
    this.approvalAgents.delete(approvalId);
    auditApproval(this.auditState, 'approval_granted', options.owner, claim.approval.subject.command, 'success', {
      approvalRef: approvalRef(approvalId),
      ...votesDetail(claim.votes),
      ...(claim.stepUp === undefined ? {} : { stepUp: claim.stepUp }),
      approved: approvedForLine(String(options.owner ?? 'local'), commandAgent),
    }, commandAgent);
    onProgress('✅ ' + approvedForLine(String(options.owner ?? 'local'), commandAgent));
    this.learnDecision(approvalId, 'approved');
    const result = await this.execute(claim.approval.subject, onProgress, options.owner);
    this.remember(options.owner, claim.approval.subject.description, result, commandAgent);
    this.automationSettled(approvalId, 'approved', result);
    return result;
  }

  /** Discard a pending approval. Returns false if it was already gone. */
  deny(approvalId: string, options: HandleOptions = {}): boolean {
    const denied = this.denyUnobserved(approvalId, options);
    observeDenial(approvalId, denied);
    return denied;
  }

  private denyUnobserved(approvalId: string, options: HandleOptions): boolean {
    // Part 3 feature 179: denying a purchase spends nothing.
    if (this.purchases.deny(approvalId, options.owner)) {
      this.counts.approvalsDenied += 1;
      return true;
    }
    if (this.ciHealer.deny(approvalId, options.owner)) {
      this.counts.approvalsDenied += 1;
      return true;
    }
    if (this.devWorkflow.deny(approvalId, options.owner)) {
      this.counts.approvalsDenied += 1;
      return true;
    }
    // Part 3: an undo or a clone-and-test fix.
    if (this.safe.deny(approvalId, options.owner)) {
      this.counts.approvalsDenied += 1;
      return true;
    }
    // Either store may hold it; denying is the same either way.
    const deniedTool = this.toolApprovals.deny(approvalId, options.owner);
    if (deniedTool) this.playbooks.denied(approvalId);
    const deniedCommand = this.approvals.deny(approvalId, options.owner);
    const deniedRunbook = this.runbooks.deny(approvalId, options.owner);
    const deniedGrant = this.denyGrant(approvalId, options.owner) || this.teamProcess.handovers.denySend(approvalId, options.owner);
    const deniedAutomation = this.scheduler.denyDraft(approvalId, options.owner) || this.workflows.deny(approvalId, options.owner);
    const deniedSuggestion = this.suggestionApprovals.deny(approvalId, options.owner) || this.securityTrust.deny(approvalId, options.owner);
    if (deniedSuggestion) audit(this.auditState, { type: 'policy_suggestion', actor: options.owner === undefined ? 'system' : String(options.owner), target: approvalId, outcome: 'denied' });
    if (deniedTool || deniedCommand) this.learnDecision(approvalId, 'denied');
    const denied = deniedTool || deniedCommand || deniedRunbook || deniedGrant || deniedAutomation || deniedSuggestion;
    if (denied) this.counts.approvalsDenied += 1;
    if (denied) auditApproval(this.auditState, 'approval_denied', options.owner, approvalId, 'denied', { approvalRef: approvalRef(approvalId) });
    if (deniedTool || deniedCommand) this.automationSettled(approvalId, 'denied');
    return denied;
  }

  // -------------------------------------------------------------------------
  // Month 15: policy and just-in-time grants
  // -------------------------------------------------------------------------

  /** The requester's role under the current policy file (policy.ts resolveRole). */
  private roleOf(owner: ApprovalOwner | undefined): RequesterRole {
    const load = this.policyCache.get();
    return resolveRole(owner, load.status === 'invalid' ? EMPTY_POLICY : load.policy, this.teamRoles);
  }

  /**
   * Evaluate the policy for one request. An invalid policy.json denies
   * everything until it is fixed. Grants are looked up at this moment
   * (GrantStore.active checks expiry) and every one that lifted a rule is
   * audit-logged.
   */
  private checkPolicy(
    owner: ApprovalOwner | undefined,
    build: (context: RequestContext) => PolicyRequest,
    agent?: string,
    /** More passports that also bind this request (passportChain): each can only make it stricter. */
    inherited: readonly string[] = [],
  ): PolicyDecision {
    const load = this.policyCache.get();
    let decision: PolicyDecision;
    let subject = '';
    let kind = '';
    if (load.status === 'invalid') {
      decision = invalidPolicyDecision(load.errors);
    } else {
      const policy = withSafeMode(load.policy, this.safeMode);
      // Part 3 feature 138: the acting agent's passport is read on every request.
      const passport = agent === undefined ? ({ status: 'none' } as PassportState) : this.passportState(agent);
      const more = inherited.filter((name) => name !== agent).map((name) => ({ name, state: this.passportState(name) }));
      if (policy.rules.length === 0 && passport.status === 'none' && more.every((entry) => entry.state.status === 'none')) {
        return { action: 'default', grantsUsed: [] };
      }
      const user = owner === undefined ? undefined : String(owner);
      const context: RequestContext = {
        role: resolveRole(owner, policy, this.teamRoles),
        ...(owner === undefined ? {} : { owner }),
        ...(policy.environment === undefined ? {} : { environment: policy.environment }),
        ...(user === undefined ? {} : { hasGrant: (scope: string) => this.grants.active(user, scope)?.id }),
      };
      const request = build(context);
      subject = request.subject;
      kind = request.kind;
      decision = evaluate(policy, request);
      // Only ever stricter than the policy alone (passports.ts combineWithPolicy).
      if (agent !== undefined) decision = combineWithPolicy(decision, evaluatePassport(agent, passport, request));
      for (const entry of more) decision = combineWithPolicy(decision, evaluatePassport(entry.name, entry.state, request));
      if (decision.action !== 'deny' && user !== undefined) {
        for (const use of decision.grantsUsed) this.grants.recordUse(use.grantId, user, use.scope, use.ruleId, request.subject);
      }
    }
    if (decision.action === 'deny' || decision.action === 'require_approval') {
      audit(this.auditState, {
        type: 'policy_decision',
        actor: owner === undefined ? 'system' : String(owner),
        ...(agent === undefined ? {} : { agent }),
        target: subject.slice(0, 200),
        outcome: decision.action === 'deny' ? 'denied' : 'pending',
        detail: { action: decision.action, rule: decision.ruleId, ...(kind === '' ? {} : { kind }) },
      });
    }
    return decision;
  }

  // -------------------------------------------------------------------------
  // Part 3, features 135-139: agent identity, passports, step-up
  // -------------------------------------------------------------------------

  /** The issuer keys whose passports this server accepts: its own, then passports.trusted_issuers. */
  private trustedIssuers(): string[] {
    const own: string[] = [];
    try {
      own.push(this.agentKeys.issuer().publicKey);
    } catch (err) {
      logger.warn('The issuer key could not be loaded; passports cannot verify', { reason: err instanceof Error ? err.message : String(err) });
    }
    return [...own, ...(this.config.passports?.trusted_issuers ?? [])];
  }

  /** A passport problem the store could not even classify still makes the agent read-only. */
  private passportState(agent: string): PassportState {
    try {
      return this.passports.state(agent);
    } catch (err) {
      return { status: 'invalid', reason: 'the passport could not be checked (' + (err instanceof Error ? err.message : String(err)) + ')' };
    }
  }

  /** The agent acting for a request: the caller's, or the default for the path. */
  private agentFor(options: HandleOptions, fallback: string): string {
    return options.agent !== undefined && isAgentId(options.agent) ? options.agent : fallback;
  }

  /**
   * The step-up requirement for a request (step-up.ts), with the two-person
   * requirement it brings when its factor allows a second approver. A
   * two-person rule that matched on its own is kept as it is.
   */
  private stepUpFor(
    request: TwoPersonRequest,
    twoPerson: TwoPersonRequirement | undefined,
  ): { stepUp: StepUpRequirement; twoPerson: TwoPersonRequirement | undefined; reason: string; factor: 'totp' | 'second_approver' | 'either'; rule: string } | undefined {
    const match = matchStepUp(this.config.step_up, request);
    if (match === undefined) return undefined;
    const stepUp: StepUpRequirement = {
      ruleId: match.ruleId,
      factor: match.factor,
      verifyTotp: (claimer, code) => {
        const ok = this.totp.verify(String(claimer), code);
        audit(this.auditState, { type: 'agent_identity', actor: String(claimer), target: 'step-up ' + match.ruleId, outcome: ok ? 'success' : 'denied', detail: { step: 'step_up_totp' } });
        return ok;
      },
    };
    const needsPerson = match.factor !== 'totp';
    const pair = twoPerson ?? (needsPerson ? { ruleId: 'step-up:' + match.ruleId, timeoutMs: match.timeoutMs, source: 'step_up' as const } : undefined);
    return { stepUp, twoPerson: pair, reason: stepUpReason(match), factor: match.factor, rule: match.ruleId };
  }

  /** The identity for a tool call made after a person approved it, when its server opted in. */
  private outboundIdentity(call: McpToolCall, agent: string, approver: ApprovalOwner | undefined): OutboundIdentity {
    if (approver === undefined || !this.mcp.sendsAgentIdentity(call.serverId)) return { agent };
    try {
      return { agent, delegation: this.agentTokens.delegation({ approver: String(approver), agent, audience: 'mcp:' + call.serverId, task: call.tool }) };
    } catch (err) {
      logger.warn('No delegation token for the tool call', { tool: call.tool, reason: err instanceof Error ? err.message : String(err) });
      return { agent };
    }
  }

  // -------------------------------------------------------------------------
  // Part 2, features 61-66: memory, approval learning, dry run, explain, second opinion
  // -------------------------------------------------------------------------

  private get memoryEnabled(): boolean {
    return this.config.memory?.enabled !== false;
  }

  /** The facts relevant to this request, capped by ServerMemory; undefined when off or none. */
  private memoryContext(request: string, owner?: ApprovalOwner): string | undefined {
    if (!this.memoryEnabled) return undefined;
    try {
      // Facts only: short-term notes in this block moved in-workspace deletes to refusals (docs/MEMORY.md).
      return this.layeredMemory.contextFor(request, this.layeredMemory.scopeFor(owner));
    } catch {
      return undefined;
    }
  }

  private repoGraphCache: { at: number; graph: Promise<RepoGraph> } | undefined;
  private infraGraphCache: { at: number; graph: Promise<InfraGraph> } | undefined;

  /**
   * Feature 153: the infrastructure graph from the catalog, the built-in
   * service map and, when a Cloudflare server is configured, its DNS records
   * (a read tool, through the read-only hub). Cached for five minutes.
   */
  infraGraph(): Promise<InfraGraph> {
    const now = Date.now();
    if (this.infraGraphCache === undefined || now - this.infraGraphCache.at > 300_000) {
      const catalog = loadCatalog(this.config.workspace_root);
      const hub = new ReadOnlyHub(this.mcp);
      const graph = buildInfraGraph({
        ...(catalog.ok ? { catalog: catalog.catalog } : {}),
        serviceMap: () => this.builtinHealth.serviceGraph(),
        ...(hub.isReadTool('cf_list_dns')
          ? { dnsRecords: async (zone: string) => dnsRecordsFrom(payloadOf(resultToText(await hub.callTool('cf_list_dns', { zone_id: zone, limit: 100 })))) }
          : {}),
      });
      this.infraGraphCache = { at: now, graph };
      graph.catch(() => {
        this.infraGraphCache = undefined;
      });
    }
    return this.infraGraphCache.graph;
  }

  /** Feature 149: every scope's memory, all layers, for the dashboard's /memory page (token session only). */
  memoryScopes(): Array<{ scope: MemoryScope; items: MemoryItem[] }> {
    const scopes: MemoryScope[] = [SERVER_SCOPE, ...this.layeredMemory.teams.map((team) => teamScope(team.id))];
    return scopes.map((scope) => ({ scope, items: this.layeredMemory.list(scope) }));
  }

  private async impactOfCommand(query: string): Promise<CommandResult> {
    const graph = await this.infraGraph();
    const node = findNode(graph, query);
    if (node === undefined) return { status: 'rejected', reason: 'No node "' + query.slice(0, 80) + '" in the infrastructure graph. Try a service name, or an id such as database:orders.' };
    if ('ambiguous' in node) return { status: 'rejected', reason: '"' + query.slice(0, 80) + '" could be ' + node.ambiguous.map((entry) => entry.id).join(', ') + '. Use the full id.' };
    const result = impactOf(graph, node.id);
    return { status: 'tool_result', tool: 'infra', description: 'What breaks if ' + node.id + ' goes down', text: result === undefined ? 'Nothing found.' : formatImpact(result), isError: false };
  }

  /** Feature 152: the workspace's repo graph, rebuilt at most every ten minutes. */
  private repoGraph(): Promise<RepoGraph> {
    const now = Date.now();
    if (this.repoGraphCache === undefined || now - this.repoGraphCache.at > 600_000) {
      const catalog = loadCatalog(this.config.workspace_root);
      const graph = buildRepoGraph(this.config.workspace_root, catalog.ok ? { services: catalog.catalog.services.values() } : {});
      this.repoGraphCache = { at: now, graph };
      graph.catch(() => {
        this.repoGraphCache = undefined;
      });
    }
    return this.repoGraphCache.graph;
  }

  /** The caller's semantic memory: the server's with no memory.teams, else their team's or their own (feature 149). */
  private semanticMemoryFor(owner: ApprovalOwner | undefined): ServerMemory {
    const scope = this.layeredMemory.scopeFor(owner);
    return scope.kind === 'server' ? this.memory : this.layeredMemory.semantic(scope);
  }

  /** The short-term session for a caller: the open incident they are in, if any. */
  private memorySession(owner: ApprovalOwner): string | undefined {
    try {
      const open = this.incidents.list().filter((incident) => incident.status !== 'resolved' && incident.owner === String(owner));
      return open[open.length - 1]?.id ?? chatSession(owner);
    } catch {
      return chatSession(owner);
    }
  }

  /** Feature 149: /note, /notes, /note clear. In process memory only; no model, not charged. */
  private handleNoteCommand(command: NoteCommand, owner: ApprovalOwner | undefined): CommandResult {
    const text = (body: string): CommandResult => ({ status: 'tool_result', tool: 'memory', description: 'Short-term notes', text: body, isError: false });
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (!this.memoryEnabled) return { status: 'rejected', reason: 'Memory is off (memory.enabled in vigyl.config.json).' };
    if (owner === undefined) return { status: 'rejected', reason: 'A note needs a person, not a schedule or an API key.' };
    const scope = this.layeredMemory.scopeFor(owner);
    const session = this.memorySession(owner) ?? chatSession(owner);
    if (command.action === 'list') return text(formatMemoryItems(this.layeredMemory.list(scope, 'short', session), scope));
    if (!roleAtLeast(this.roleOf(owner), 'member')) return { status: 'rejected', reason: 'Only a person with the member role or above can keep notes.' };
    if (command.action === 'clear') return text('Dropped ' + this.layeredMemory.short.clearSession(session) + ' note(s).');
    const added = this.layeredMemory.short.add(scope, session, command.text, String(owner));
    if (!added.ok) return { status: 'rejected', reason: 'Not kept: ' + added.reason + '.' };
    return text('Noted as ' + added.note.id + ' for ' + (session.startsWith('chat-') ? 'this session' : 'incident ' + session) + '.');
  }

  private handleMemoryCommand(command: MemoryCommand, owner: ApprovalOwner | undefined): CommandResult {
    const text = (body: string): CommandResult => ({ status: 'tool_result', tool: 'memory', description: 'Server memory', text: body, isError: false });
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (!this.memoryEnabled) return { status: 'rejected', reason: 'Server memory is off (memory.enabled in vigyl.config.json).' };
    // Feature 149: a member of a team sees and changes that team's memory only.
    const memory = this.semanticMemoryFor(owner);
    if (command.action === 'list') {
      const load = memory.load();
      if (!load.ok) return { status: 'rejected', reason: load.reason };
      return text(formatFacts(memory.list()));
    }
    // Changing what every later request sees takes a person: not an API key, a webhook or a viewer.
    const role = this.roleOf(owner);
    if (!roleAtLeast(role, 'member')) return { status: 'rejected', reason: 'Only a person with the member role or above can change server memory.' };
    const actor = owner === undefined ? 'system' : String(owner);
    if (command.action === 'remember') {
      const result = memory.remember(command.text, owner === undefined ? undefined : String(owner));
      if (!result.ok) return { status: 'rejected', reason: 'Not remembered: ' + result.reason + '.' };
      audit(this.auditState, { type: 'memory_changed', actor, target: result.fact.id, outcome: 'success', detail: { event: 'remembered' } });
      return text('Remembered as ' + result.fact.id + ': ' + result.fact.text);
    }
    const forgotten = memory.forget(command.id);
    if (!forgotten) return { status: 'rejected', reason: 'No fact with id ' + command.id + ' (see /memory).' };
    audit(this.auditState, { type: 'memory_changed', actor, target: command.id, outcome: 'success', detail: { event: 'forgotten' } });
    return text('Forgot ' + command.id + '.');
  }

  /** Destructive by the model's flag, the runbook classifier or the policy's own check. */
  private isDestructiveCommand(parsed: ParsedCommand): boolean {
    return parsed.isDestructive ||
      classifyShellCommand(parsed.command).risk === 'destructive' ||
      policyCommandRisk(parsed.command, parsed.isDestructive) === 'destructive';
  }

  /**
   * Feature 66. Undefined when second_opinion.enabled is false; otherwise an
   * opinion that can only refuse or annotate, and 'unavailable' on any failure.
   */
  private async secondOpinion(plan: ReviewPlan, onProgress: ProgressReporter): Promise<SecondOpinion | undefined> {
    if (this.config.second_opinion?.enabled === false) return undefined;
    onProgress('🔍 Getting a second opinion before this goes to you...');
    const provider = this.reviewerLlm ?? (this.supervisor as unknown as { llmProvider?: LlmProvider }).llmProvider;
    const timeoutMs = (this.config.second_opinion?.timeout_seconds ?? 30) * 1000;
    const opinion = await reviewPlan(provider, plan, { timeoutMs });
    // A block is audited by the caller, with the requester as the actor.
    if (opinion.status === 'concerns' || opinion.status === 'unavailable') {
      audit(this.auditState, { type: 'second_opinion', actor: 'system', target: plan.action.slice(0, 200), outcome: 'pending', detail: { status: opinion.status } });
    }
    return opinion;
  }

  private get learningEnabled(): boolean {
    return this.config.approval_learning?.enabled !== false;
  }

  private environmentOf(): string | undefined {
    const load = this.policyCache.get();
    return load.status === 'invalid' ? undefined : load.policy.environment;
  }

  private commandSubject(parsed: ParsedCommand, policyRuleIds: readonly string[]): DecisionSubject | undefined {
    const shape = commandShape(parsed.command);
    if (shape === undefined) return undefined;
    const environment = this.environmentOf();
    const request = commandRequest(parsed, { role: 'owner', ...(environment === undefined ? {} : { environment }) });
    return { kind: 'command', shape, env: [...request.envs].sort().join(',') || 'any', risk: request.risk, policyRuleIds };
  }

  private toolSubject(call: McpToolCall, policyRuleIds: readonly string[]): DecisionSubject | undefined {
    const environment = this.environmentOf();
    const request = toolRequest(this.mcp.findTool(call.tool), call, { role: 'owner', ...(environment === undefined ? {} : { environment }) });
    return { kind: 'tool', shape: call.tool, env: [...request.envs].sort().join(',') || 'any', risk: request.risk, policyRuleIds };
  }

  private trackDecision(approvalId: string, subject: DecisionSubject | undefined): void {
    if (subject === undefined || !this.learningEnabled) return;
    this.learner.track(approvalId, subject);
  }

  /**
   * A person decided. After enough consistent decisions this puts ONE policy
   * suggestion to an owner or admin, as an approval. Nothing changes here.
   */
  private learnDecision(approvalId: string, decision: Decision): void {
    if (!this.learningEnabled) return;
    let suggestion: PolicySuggestion | undefined;
    try {
      suggestion = this.learner.decided(approvalId, decision);
    } catch (err) {
      logger.warn('Approval learning failed', { reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (suggestion === undefined) return;
    // A named person with the owner or admin role; never an API key, and never an unnamed caller.
    const approvers: ApproverCheck = (claimer) =>
      claimer !== undefined && !isApiOwner(claimer) && roleAtLeast(this.roleOf(claimer), 'admin');
    const reasons = ['changing policy.json needs an owner or admin to approve it; nothing changes unless you do'];
    const approval = this.suggestionApprovals.create(suggestion, reasons, undefined, [], approvers);
    this.counts.approvalsRequested += 1;
    audit(this.auditState, { type: 'policy_suggestion', actor: 'system', target: approval.id, outcome: 'pending', detail: { kind: suggestion.kind, key: suggestion.key } });
    const result: ApprovalRequiredResult = {
      status: 'approval_required',
      approvalId: approval.id,
      command: suggestion.kind === 'add_deny' ? 'policy.json: add deny rule ' + suggestion.rule.id : 'policy.json: remove rule ' + suggestion.ruleId,
      description: suggestion.summary,
      isDestructive: false,
      expiresAt: approval.expiresAt,
      reasons,
    };
    this.notifyAutomation({ title: 'Policy suggestion', text: suggestion.summary, level: 'info', approval: result });
  }

  /** An owner or admin said yes to a suggestion: write it, validated, to policy.json. */
  private finishSuggestion(approval: PendingApproval<PolicySuggestion>, claimer: ApprovalOwner | undefined): CommandResult {
    const actor = claimer === undefined ? 'system' : String(claimer);
    const applied = applySuggestion(this.config.workspace_root, approval.subject);
    audit(this.auditState, {
      type: 'policy_suggestion',
      actor,
      target: approval.id,
      outcome: applied.ok ? 'success' : 'failure',
      detail: { kind: approval.subject.kind, ...(applied.ok ? {} : { reason: applied.reason }) },
    });
    if (!applied.ok) return { status: 'rejected', reason: 'Policy not changed: ' + applied.reason + '.' };
    this.counts.approvalsGranted += 1;
    return { status: 'tool_result', tool: 'policy', description: 'Policy updated', text: applied.message, isError: false };
  }

  /** "/dryrun": parse, then report. No executor, no approval store, no session context. */
  private async handleDryRun(command: DryRunCommand, userMessage: string, onProgress: ProgressReporter, options: HandleOptions): Promise<CommandResult> {
    if (command.kind === 'usage') return { status: 'rejected', reason: command.message };
    if (command.kind === 'runbook') {
      const request = parseRunbookCommand(command.text);
      if (request === undefined) return { status: 'rejected', reason: 'Use /dryrun /runbook run <id>.' };
      return this.runRunbookCommand(request, userMessage, onProgress, options);
    }
    // One model call, so it is charged like any request; refunded if the model fails.
    this.billing.recordCommand();
    let parsed: ParsedCommand;
    try {
      onProgress('🧠 Working out what would run (dry run: nothing runs)...');
      const memory = this.memoryContext(command.request, options.owner);
      parsed = await this.supervisor.parseCommand(command.request, {
        workspaceRoot: this.security.workspaceRoot,
        platform: process.platform,
        shell: resolveShell().label,
        ...(memory === undefined ? {} : { memory }),
      });
    } catch (err) {
      this.billing.refundCommand?.();
      return { status: 'error', reason: err instanceof SupervisorError ? err.message : String(err) };
    }
    // A refusal is reported, and not charged, as on the normal path.
    if (isRefusal(parsed.command)) this.billing.refundCommand?.();
    // The policy is evaluated directly: a dry run must not audit a decision
    // or record a grant use, because nothing was asked for.
    const load = this.policyCache.get();
    let decision: PolicyDecision;
    if (load.status === 'invalid') {
      decision = invalidPolicyDecision(load.errors);
    } else {
      const policy = withSafeMode(load.policy, this.safeMode);
      decision = evaluate(policy, commandRequest(parsed, {
        role: resolveRole(options.owner, policy, this.teamRoles),
        ...(options.owner === undefined ? {} : { owner: options.owner }),
        ...(policy.environment === undefined ? {} : { environment: policy.environment }),
      }));
    }
    const catalog = loadCatalog(this.config.workspace_root);
    const report = buildDryRun({
      request: command.request,
      parsed,
      security: this.security,
      triggers: this.config.hitl.require_for,
      policy: decision,
      ...(catalog.ok ? { services: catalog.catalog.services.keys() } : {}),
    });
    return { status: 'tool_result', tool: 'dryrun', description: 'Dry run (nothing was run)', text: formatDryRun(report), isError: false };
  }

  /**
   * Part 2 (106, 107): explain a failed shell command or selected text, for
   * POST /v1/commands/explain. Read-only: nothing is run. Counts as one
   * command, refunded when the model gave nothing.
   */
  async explainFailure(request: FailureExplainRequest): Promise<FailureExplanation> {
    this.billing.recordCommand();
    const provider = (this.supervisor as unknown as { llmProvider?: LlmProvider }).llmProvider;
    const answer = await explainFailureFlow(request, {
      ...(provider === undefined ? {} : { provider }),
      security: this.security,
      triggers: this.config.hitl.require_for,
    });
    if (!answer.modelUsed) this.billing.refundCommand?.();
    return answer;
  }

  /** "/explain <command>": a rating from code, an explanation from the model. Runs nothing. */
  private async handleExplain(command: { command: string } | { usage: string }): Promise<CommandResult> {
    if ('usage' in command) return { status: 'rejected', reason: command.usage };
    if (command.command.length > MAX_EXPLAIN_CHARS) return { status: 'rejected', reason: 'That command is too long to explain (over ' + MAX_EXPLAIN_CHARS + ' characters).' };
    const rating = rateCommand(command.command, { security: this.security, triggers: this.config.hitl.require_for });
    this.billing.recordCommand();
    const provider = (this.supervisor as unknown as { llmProvider?: LlmProvider }).llmProvider;
    const explanation = await explainWithModel(provider, command.command);
    if (!explanation.ok) this.billing.refundCommand?.();
    return { status: 'tool_result', tool: 'explain', description: 'Explain this command (nothing was run)', text: formatExplanation(command.command, rating, explanation), isError: false };
  }

  /** Who may claim what a policy decision sent for approval; undefined leaves the store's usual rule. */
  private approversFor(decision: PolicyDecision): ApproverCheck | undefined {
    if (decision.action !== 'require_approval') return undefined;
    return approverCheck(decision.approvers, (claimer) => this.roleOf(claimer));
  }

  private async handleGrantCommand(command: GrantCommand, options: HandleOptions): Promise<CommandResult> {
    const owner = options.owner;
    const user = owner === undefined ? undefined : String(owner);
    const role = this.roleOf(owner);
    const isAdmin = roleAtLeast(role, 'admin');
    const text = (lines: string[]): CommandResult => ({ status: 'tool_result', tool: 'grant', description: 'Grants', text: lines.join(String.fromCharCode(10)), isError: false });

    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (command.action === 'list') {
      const grants = this.grants.list(isAdmin ? undefined : user ?? '');
      if (grants.length === 0) return text(['No grants.']);
      return text(grants.slice(0, 50).map((grant) =>
        grant.id + ' ' + grant.status + ' ' + grant.scope + ' for ' + grant.user + ' until ' + grant.expiresAt + ' (approved by ' + grant.approvedBy + '): ' + grant.reason));
    }
    if (command.action === 'revoke') {
      if (user === undefined) return { status: 'rejected', reason: 'Revoking needs a named caller.' };
      const result = this.grants.revoke(command.id, user, isAdmin);
      return result.ok ? text(['Revoked ' + result.grant.id + ' (' + result.grant.scope + ' for ' + result.grant.user + ').']) : { status: 'rejected', reason: result.reason };
    }
    if (command.action === 'approve') {
      const claim = this.grantApprovals.claim(command.id, owner);
      if (!claim.ok) {
        audit(this.auditState, { type: 'grant', actor: user ?? 'system', target: command.id, outcome: 'denied', detail: { step: 'approve_refused', failure: claim.failure } });
        return { status: 'rejected', reason: claim.failure === 'wrong_owner' ? 'Only an admin who did not ask for this grant may approve it.' : explainClaimFailure(claim.failure) };
      }
      return this.finishGrant(claim.approval, owner);
    }
    if (command.action === 'deny') {
      return this.denyGrant(command.id, owner) ? text(['Grant request denied.']) : { status: 'rejected', reason: 'That grant request is not waiting any more, or is not yours to deny.' };
    }

    // A request. A person must hold it: an API key or a webhook never does.
    if (user === undefined || role === 'api' || role === 'system') {
      return { status: 'rejected', reason: 'A grant must be asked for by a person (a chat, a device or a Slack user).' };
    }
    const request: GrantRequest = { user, scope: command.scope, minutes: command.minutes, reason: command.reason };
    // Separation of duties: the requester can never approve their own grant.
    const approvers: ApproverCheck = (claimer) =>
      claimer !== undefined && !isApiOwner(claimer) && String(claimer) !== user && roleAtLeast(this.roleOf(claimer), 'admin');
    const reasons = ['a grant of ' + command.scope + ' for ' + command.minutes + ' min needs an admin who is not the requester (/grant approve <id>)'];
    const approval = this.grantApprovals.create(request, reasons, owner, options.delegates ?? [], approvers);
    this.counts.approvalsRequested += 1;
    audit(this.auditState, { type: 'grant', actor: user, target: approval.id, outcome: 'pending', detail: { step: 'requested', scope: command.scope, minutes: command.minutes, reason: command.reason } });
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command: '/grant ' + command.scope + ' ' + command.minutes,
      description: 'Grant ' + command.scope + ' to ' + user + ' for ' + command.minutes + ' minutes: ' + command.reason,
      isDestructive: false,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /**
   * Part 2 feature 112: expert sessions. Only the owner or an admin of this
   * server, as a person, may ask for or end one; the grant itself is made
   * only when such a person approves the request (finishGrant).
   */
  private async handleExpertCommand(command: ExpertCommand, options: HandleOptions): Promise<CommandResult> {
    const owner = options.owner;
    const by = owner === undefined ? undefined : String(owner);
    const person = owner !== undefined && !isApiOwner(owner) && roleAtLeast(this.roleOf(owner), 'admin');
    const text = (lines: string[]): CommandResult => ({ status: 'tool_result', tool: 'expert', description: 'Expert sessions', text: lines.join(String.fromCharCode(10)), isError: false });
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (!person || by === undefined || options.unattended === true) {
      return { status: 'rejected', reason: 'Only the owner or an admin of this server can manage expert access.' };
    }
    // A fresh licence check, so a request made in the portal a minute ago is seen.
    if (command.action !== 'revoke') await this.billing.refresh?.().catch(() => undefined);
    const requests = this.billing.expertRequests?.() ?? [];
    if (command.action === 'list') {
      const grants = this.grants.list().filter((grant) => isExpertHolder(grant.user));
      const lines = [
        ...(requests.length === 0 ? ['No expert session requests.'] : ['Requests (approve with /expert allow <id>):', ...requests.map(describeExpertRequest)]),
        ...grants.slice(0, 20).map((grant) => grant.id + ' ' + grant.status + ' ' + grant.scope + ' for ' + grant.user + ' until ' + grant.expiresAt),
      ];
      return text(lines.length === 0 ? [EXPERT_USAGE] : lines);
    }
    if (command.action === 'revoke') {
      const grant = this.grants.list().find((candidate) => candidate.id === command.id);
      if (grant === undefined || !isExpertHolder(grant.user)) return { status: 'rejected', reason: 'No expert grant ' + command.id + '.' };
      const result = this.grants.revoke(command.id, by, true);
      return result.ok ? text(['Revoked ' + result.grant.id + ': ' + result.grant.user + ' no longer has ' + result.grant.scope + '.']) : { status: 'rejected', reason: result.reason };
    }
    const request = requests.find((candidate) => candidate.id === command.id);
    if (request === undefined) return { status: 'rejected', reason: 'No open expert request ' + command.id + '. /expert lists them.' };
    const built = expertGrantRequest(request);
    if (!built.ok) return { status: 'rejected', reason: built.reason };
    const approvers: ApproverCheck = (claimer) =>
      claimer !== undefined && !isApiOwner(claimer) && roleAtLeast(this.roleOf(claimer), 'admin');
    const reasons = ['an expert gets ' + request.scope + ' for ' + request.minutes + ' min only when an owner or admin approves'];
    const approval = this.grantApprovals.create(built.grant, reasons, owner, options.delegates ?? [], approvers);
    this.counts.approvalsRequested += 1;
    audit(this.auditState, { type: 'grant', actor: by, target: approval.id, outcome: 'pending', detail: { step: 'expert_requested', request: request.id, holder: built.grant.user, scope: request.scope, minutes: request.minutes, recorded: this.config.recordings?.enabled === true } });
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command: '/expert allow ' + request.id,
      description: 'Give ' + request.expert.name + ' (' + built.grant.user + ') ' + request.scope + ' for ' + request.minutes + ' minutes',
      isDestructive: false,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /** An admin said yes to a grant request: make the grant. */
  private finishGrant(approval: PendingApproval<GrantRequest>, claimer: ApprovalOwner | undefined): CommandResult {
    const by = claimer === undefined ? 'system' : String(claimer);
    try {
      const grant = this.grants.create(approval.subject, by);
      this.counts.approvalsGranted += 1;
      audit(this.auditState, { type: 'grant', actor: by, target: approval.id, outcome: 'success', detail: { step: 'approved', grant: grant.id, holder: grant.user } });
      return {
        status: 'tool_result',
        tool: 'grant',
        description: 'Grant approved',
        text: 'Grant ' + grant.id + ': ' + grant.scope + ' for ' + grant.user + ' until ' + grant.expiresAt + '.',
        isError: false,
      };
    } catch (err) {
      const reason = err instanceof GrantError ? err.message : String(err);
      audit(this.auditState, { type: 'grant', actor: by, target: approval.id, outcome: 'failure', detail: { step: 'approved', reason } });
      return { status: 'rejected', reason };
    }
  }

  /**
   * Part 3 feature 179: an agent asks to buy something. The answer is a
   * refusal (off, no budget, over a cap, invalid) or the card that was sent
   * to the app; nothing is paid until a paired app device approves it.
   */
  requestPurchase(input: PurchaseRequestInput, requestedBy: string): PurchaseRequestOutcome {
    const outcome = this.purchases.request(input, requestedBy);
    if (outcome.ok) this.counts.approvalsRequested += 1;
    return outcome;
  }

  /** Part 3 feature 179: what /purchases shows, for the dashboard. */
  purchasesView(): ReturnType<PurchaseService['list']> {
    return this.purchases.list();
  }

  private handlePurchaseCommand(command: PurchaseCommand, options: HandleOptions): CommandResult {
    if (command.kind === 'list') return this.purchases.command();
    if (command.kind === 'usage') return { status: 'rejected', reason: command.message };
    const outcome = this.requestPurchase(command.input, options.owner === undefined ? 'local' : String(options.owner));
    if (!outcome.ok) return { status: 'rejected', reason: outcome.reason };
    return { ...outcome.card, reasons: [...outcome.card.reasons, 'approve it in the Vigyl app; this chat cannot'] };
  }

  private denyGrant(approvalId: string, owner: ApprovalOwner | undefined): boolean {
    const denied = this.grantApprovals.deny(approvalId, owner);
    if (denied) audit(this.auditState, { type: 'grant', actor: owner === undefined ? 'system' : String(owner), target: approvalId, outcome: 'denied', detail: { step: 'denied' } });
    return denied;
  }

  // -------------------------------------------------------------------------
  // Month 16: schedules and workflows
  // -------------------------------------------------------------------------

  /** Refusals for unattended requests that need no parsing. Undefined: carry on. */
  private unattendedRefusal(userMessage: string): CommandResult | undefined {
    const text = userMessage.trim();
    if (text.startsWith('/')) {
      return { status: 'rejected', reason: 'Scheduled jobs and workflows send plain requests, not slash commands.' };
    }
    const risk = requestRisk(text, { security: this.security });
    if (risk.risk === 'destructive') {
      return { status: 'rejected', reason: 'Scheduled jobs and workflows never run destructive actions (' + risk.reasons.join('; ') + ').' };
    }
    return undefined;
  }

  /**
   * The timer for schedules and workflow cron triggers. unref'd: it only
   * starts work, nothing awaits it, and the daemon is kept alive by its
   * interfaces (Telegram polling, the servers), never by this.
   */
  private startAutomation(): void {
    this.workflows.init();
    const schedules = this.config.schedules ?? SchedulesConfigSchema.parse({});
    const workflowSettings = this.config.workflows ?? WorkflowsConfigSchema.parse({});
    if (workflowSettings.enabled && this.stopAlertTrigger === undefined) {
      this.stopAlertTrigger = this.alerts.on((alert) => {
        try {
          this.workflows.onAlert(alert);
        } catch (err) {
          logger.warn('Workflow alert trigger failed', { reason: err instanceof Error ? err.message : String(err) });
        }
      });
    }
    if (this.automationTimer !== undefined) return;
    void this.automationTick(true);
    this.automationTimer = setInterval(() => void this.automationTick(false), schedules.tick_seconds * 1000);
    this.automationTimer.unref?.();
  }

  /** One pass of schedules and workflow cron triggers. Public for tests. Never throws. */
  async automationTick(starting = false): Promise<void> {
    const schedules = this.config.schedules ?? SchedulesConfigSchema.parse({});
    const workflowSettings = this.config.workflows ?? WorkflowsConfigSchema.parse({});
    try {
      if (schedules.enabled) await this.scheduler.tick(starting);
      else this.scheduler.sweep();
      if (workflowSettings.enabled) await this.workflows.tick();
      else this.workflows.sweep();
    } catch (err) {
      logger.warn('Schedule tick failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** A forwarded approval was answered: tell the schedule or workflow waiting on it. */
  private automationSettled(approvalId: string, outcome: 'approved' | 'denied', result?: CommandResult): void {
    try {
      if (!this.scheduler.settled(approvalId, outcome, result)) this.workflows.settled(approvalId, outcome, result);
    } catch (err) {
      logger.warn('Schedule bookkeeping failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * What schedules and workflows say: to the app's alerts, and to the
   * creator. An approval goes to the proposal listeners (run.ts sends it to
   * the owner's private chats with buttons); anything else to the
   * automation listeners (the bot sends it to the creator's chat).
   */
  private notifyAutomation(notice: AutomationNotice): void {
    this.alerts.publish({
      source: 'health',
      level: notice.level,
      title: notice.title,
      text: notice.text + (notice.approval === undefined ? '' : ' Approve or deny it in Telegram.'),
    });
    if (notice.approval !== undefined) {
      for (const listener of [...this.proposalListeners]) {
        try {
          listener({ title: notice.title, text: notice.text, approval: notice.approval });
        } catch (err) {
          logger.warn('Proposal listener failed', { reason: err instanceof Error ? err.message : String(err) });
        }
      }
      return;
    }
    for (const listener of [...this.automationListeners]) {
      try {
        listener(notice);
      } catch (err) {
        logger.warn('Automation listener failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Where a workflow's notify.slack step posts (run.ts: Slack's notify channel). */
  setAutomationSlack(sender: ((text: string) => Promise<boolean>) | undefined): void {
    this.automationSlack = sender;
  }

  /**
   * Hear schedule and workflow reports (not approvals: those are proposals).
   * Returns a function that stops it.
   */
  onAutomationReport(listener: (notice: AutomationNotice) => void): () => void {
    this.automationListeners.push(listener);
    return () => {
      const index = this.automationListeners.indexOf(listener);
      if (index !== -1) this.automationListeners.splice(index, 1);
    };
  }

  /** Part 2: the built-in health service, for the dashboard's /health page. */
  get health(): BuiltinHealth {
    return this.builtinHealth;
  }

  /**
   * Part 2 (features 73-78). Everything answers as a tool_result and changes
   * nothing, except /ports stop: it proposes `kill <pid>` for a current
   * listener, filed as DESTRUCTIVE in the normal approval store, so chats can
   * only deny it and the app approves it. Policy can refuse it or add
   * approvers; it never runs from here.
   */
  private async builtinHealthCommand(request: BuiltinHealthRequest, userMessage: string, options: HandleOptions): Promise<CommandResult> {
    if (request.kind === 'ports_stop') {
      const proposal = await this.builtinHealth.proposeStop(request.pid);
      if (!proposal.ok) {
        const refusal: CommandResult = { status: 'rejected', reason: proposal.reason };
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      const parsed: ParsedCommand = {
        action: 'stop',
        target: 'pid ' + proposal.pid,
        command: proposal.command,
        isDestructive: true,
        description: proposal.description,
        requiresApproval: true,
      };
      const policy = this.checkPolicy(options.owner, (context) => commandRequest(parsed, context), 'agent:monitor');
      if (policy.action === 'deny') {
        const refusal: CommandResult = { status: 'rejected', command: parsed.command, reason: policy.message };
        this.remember(options.owner, userMessage, refusal);
        return refusal;
      }
      const allowed = this.billing.checkCommandAllowed();
      if (!allowed.allowed) return { status: 'limit_reached', message: allowed.message, billing: this.billingStatus() };
      this.billing.recordCommand();
      const reasons = [
        ...(policy.action === 'require_approval' ? policy.reasons : []),
        'stopping ' + proposal.process + ' (pid ' + proposal.pid + ') ends what it serves: Vigyl never stops a process without approval',
      ];
      return this.requestApproval(parsed, reasons, options.owner, options.delegates, this.approversFor(policy), { agent: 'agent:monitor' });
    }
    // Only the log search calls a model, so only it is charged.
    if (request.kind === 'log_search') {
      const allowed = this.billing.checkCommandAllowed();
      if (!allowed.allowed) return { status: 'limit_reached', message: allowed.message, billing: this.billingStatus() };
      this.billing.recordCommand();
    }
    const reply = await this.builtinHealth.handle(request);
    if (request.kind === 'log_search' && reply.isError) this.billing.refundCommand?.();
    const result: CommandResult = { status: 'tool_result', ...reply };
    this.remember(options.owner, userMessage, result);
    return result;
  }

  /** The dashboard's workflow editor (dashboard-workflows.ts). */
  workflowEditor(): WorkflowEditorSource {
    const root = this.security.workspaceRoot;
    return {
      list: () =>
        this.workflows.load().files.map((entry) => ({
          name: entry.name,
          source: entry.source,
          ok: entry.validation.ok,
          errors: entry.validation.ok ? [] : entry.validation.errors,
        })),
      validate: (source) => {
        const validation = validateWorkflowSource(source, this.workflows.riskContext());
        return {
          ok: validation.ok,
          errors: validation.ok ? [] : validation.errors,
          ...(validation.workflow === undefined ? {} : { name: validation.workflow.name }),
          steps: validation.plan.map((entry) => ({ index: entry.index, run: entry.run, risk: entry.risk, verdict: entry.verdict, reasons: [...entry.reasons, ...entry.warnings] })),
          plan: formatPlan(validation),
        };
      },
      save: (name, source) => {
        const saved = saveWorkflow(root, name, source, this.workflows.riskContext());
        if (saved.ok) audit(this.auditState, { type: 'config_changed', actor: 'dashboard:local', target: 'workflow ' + name, outcome: 'success', detail: { what: 'workflow saved' } });
        return saved.ok ? { ok: true, errors: [] } : { ok: false, errors: saved.errors };
      },
      dryRun: (name) => {
        const found = findWorkflow(root, name, this.workflows.riskContext());
        return found === undefined ? undefined : formatPlan(found.validation);
      },
    };
  }

  /** Where heals started by a CI webhook ask for approval (run.ts: the Telegram bot's private chats). */
  setCiApprovalRoute(route: CiApprovalRoute | undefined): void {
    this.ciRoute = route;
  }

  /**
   * A verified CI webhook (webhook-server.ts). Answers at once; the heal runs
   * after, as webhook:<id>, with the approval route's chats as the people who
   * may approve. Ignored (and said why) when CI heal is off, the event is not
   * a failure, the commit was already handled, or there is no one to ask.
   */
  handleCiWebhook(input: { source: 'github' | 'gitlab'; eventName: string | undefined; body: unknown; webhookId: string }): { accepted: boolean; reason?: string } {
    if (!this.running) return { accepted: false, reason: 'the daemon is not running' };
    const config = this.config.ci_heal ?? CiHealConfigSchema.parse({});
    if (!config.enabled) return { accepted: false, reason: 'ci_heal is off' };
    const parsed = input.source === 'github' ? parseGithubEvent(input.eventName, input.body) : parseGitlabEvent(input.eventName, input.body);
    if (!parsed.ok) return { accepted: false, reason: parsed.reason };
    const event = parsed.event;
    if (event.sha !== undefined && this.ciHealer.state.get(healKey(event.provider, event.repo, event.sha)) !== undefined) {
      return { accepted: false, reason: 'this commit was already handled' };
    }
    const route = this.ciRoute;
    const delegates = route?.approvers() ?? [];
    if (route === undefined || delegates.length === 0) {
      logger.warn('CI webhook ignored: no one to ask for approval', { repo: event.repo });
      return { accepted: false, reason: 'no one to ask for approval (Vigyl asks in the private Telegram chats of the owner)' };
    }
    const allowance = this.billing.checkCommandAllowed();
    if (!allowance.allowed) return { accepted: false, reason: 'the command limit is reached' };
    this.billing.recordCommand();
    void this.runCiWebhook(event, input.webhookId, route, delegates).catch((err: unknown) => {
      logger.warn('CI webhook heal failed', { reason: err instanceof Error ? err.message : String(err) });
    });
    return { accepted: true };
  }

  private async runCiWebhook(event: CiFailureEvent, webhookId: string, route: CiApprovalRoute, delegates: readonly ApprovalDelegate[]): Promise<void> {
    const outcome = await this.ciHealer.heal(event, { owner: 'webhook:' + webhookId, delegates });
    if (outcome.status === 'approval_required') {
      this.counts.approvalsRequested += 1;
      const result = outcomeResult(outcome);
      if (result.status !== 'approval_required') return;
      this.reportCi('CI failed on ' + event.repo + '. Waiting for approval: ' + outcome.plan.summary);
      void route.requestApproval(result, 'CI heal (' + event.provider + ' ' + event.repo + ')').catch(() => undefined);
      return;
    }
    if (outcome.status !== 'skipped') this.reportCi(event.repo + ': ' + outcome.message);
  }

  /** A CI heal line for the app's alert list. */
  private reportCi(text: string): void {
    this.alerts.publish({ source: 'escalation', level: 'info', title: 'CI heal', text });
  }

  /**
   * The risk of a pending approval, from its own subject, for the chat
   * approval rule (channels/policy.ts): a tool call by its annotations and
   * name, a command by the Supervisor's flags and its text. Undefined when
   * nothing with this id is pending (callers treat that as destructive).
   */
  approvalRisk(approvalId: string): ApprovalRisk | undefined {
    // The same stores, in the same order, as approve() claims them, so the
    // risk is that of the approval an Approve press would run.
    // Part 3 feature 179: a purchase is destructive-class, so no chat may approve it.
    if (this.purchases.isPending(approvalId)) return 'destructive';
    // Part 2 (97-100): bans, restores and baselines are all destructive.
    if (this.securityTrust.peek(approvalId) !== undefined) return 'destructive';
    const ci = this.ciHealer.peek(approvalId);
    if (ci !== undefined) return toolRisk(this.mcp.findTool(ci.tool), { tool: ci.tool });
    const dev = this.devWorkflow.peekRisk(approvalId, (tool, call) => toolRisk(tool, call));
    if (dev !== undefined) return dev;
    const tool = this.toolApprovals.peek(approvalId);
    if (tool !== undefined) return toolRisk(this.mcp.findTool(tool.subject.tool), tool.subject);
    const draft = this.scheduler.drafts.peek(approvalId);
    if (draft !== undefined) return this.requestTextRisk(draft.subject.definition.request);
    const workflowStep = this.workflows.approvals.peek(approvalId);
    if (workflowStep !== undefined) return this.workflowStepRisk(workflowStep.subject);
    const runbookStep = this.runbooks.approvals.peek(approvalId);
    if (runbookStep !== undefined) return this.runbookStepRisk(runbookStep.subject.runbook.steps[runbookStep.subject.index]);
    const grant = this.grantApprovals.peek(approvalId);
    if (grant !== undefined) return this.grantRisk(grant.subject.scope);
    // Feature 167 follow-up: a policy suggestion. Adding a deny rule only restricts; removing a
    // rule loosens the policy, so it stays destructive (no chat approves it).
    const suggestion = this.suggestionApprovals.peek(approvalId);
    if (suggestion !== undefined) return suggestionRisk(suggestion.subject);
    // A handover's send only delivers a note to a teammate.
    if (this.teamProcess.handovers.approvals.peek(approvalId) !== undefined) return 'write';
    const command = this.approvals.peek(approvalId);
    if (command !== undefined) return commandRisk(command.subject);
    return undefined;
  }

  /**
   * Part 3 feature 167: what the agent inbox (inbox.ts) lists, read on each
   * call. A view only: answering an item goes through approve() and deny()
   * as for any other approval. The CI healer's pending heals are listed from
   * a read-only copy (ciHealer.pending()); an Approve or Deny on one reaches
   * ciHealer.approve or deny through approve() and deny(), with the same
   * owner check and channel rules as its chat card.
   */
  inboxSources(): InboxSources {
    const from = <T>(store: string, list: readonly InboxPending<T>[], what: (subject: T) => string, step?: (subject: T) => number): InboxApprovalInput[] =>
      list.map((a) => ({
        id: a.id,
        store,
        what: what(a.subject),
        reasons: a.reasons,
        requestedAt: a.requestedAt,
        expiresAt: a.expiresAt,
        ...(a.owner === undefined ? {} : { owner: a.owner }),
        ...(a.delegates === undefined ? {} : { delegates: a.delegates }),
        ...(a.approvers === undefined ? {} : { approvers: a.approvers }),
        ...(step === undefined ? {} : { step: step(a.subject) }),
      }));
    const stateDir = this.auditState;
    return {
      approvals: () => [
        ...from('commands', this.approvals.list(), (s) => s.command),
        ...from('tools', this.toolApprovals.list(), (s) => s.tool + (s.description === '' ? '' : ': ' + s.description)),
        ...from('ci_heal', this.ciHealer.pending(), (s) => 'CI heal (' + s.provider + ' ' + s.repo + '): ' + s.summary),
        ...from('grants', this.grantApprovals.list(), (s) => 'grant ' + s.scope + ' to ' + s.user + ' for ' + s.minutes + ' min'),
        ...from('suggestions', this.suggestionApprovals.list(), (s) => 'policy suggestion: ' + s.summary),
        ...from('schedules', this.scheduler.drafts.list(), (s) => 'schedule (' + s.definition.cron + '): ' + s.definition.request),
        ...from('workflows', this.workflows.approvals.list(), (s) => 'workflow ' + s.workflow.name + ' step ' + (s.index + 1) + ': ' + (s.workflow.steps[s.index]?.run ?? '')),
        ...from('runbooks', this.runbooks.approvals.list(), (s) => 'runbook ' + s.runbook.title + ' step ' + (s.index + 1) + ': ' + (s.runbook.steps[s.index]?.text ?? ''), (s) => s.index),
        ...from('handovers', this.teamProcess.handovers.approvals.list(), (s) => 'send handover ' + s.handoverId),
        ...from('security', this.securityTrust.approvals.list(), (s) => 'security: ' + s.kind),
        ...from('dev_workflow', this.devWorkflow.approvals.list(), (s) => 'dev workflow: ' + (s.kind === 'tool' ? s.call.tool : s.kind)),
      ],
      risk: (id) => this.approvalRisk(id),
      incidents: () => this.incidents.list().map((i) => ({ id: i.id, severity: i.severity, status: i.status })),
      summaries: () => {
        const out: InboxSummaryInput[] = [];
        for (const record of this.teamProcess.handovers.list()) {
          const at = Date.parse(record.createdAt);
          if (!Number.isFinite(at)) continue;
          const outgoing = record.facts.outgoing.deviceId;
          const incoming = record.facts.incoming?.deviceId;
          out.push({
            id: record.id,
            kind: 'handover',
            title: 'Handover from ' + record.facts.outgoing.name + ' (' + record.status + ')',
            at,
            readableBy: (viewer) => String(viewer) === outgoing || (record.status === 'sent' && incoming !== undefined && String(viewer) === incoming),
          });
        }
        let names: string[] = [];
        try {
          names = fs.readdirSync(path.join(stateDir, 'postmortems'));
        } catch {
          names = [];
        }
        for (const name of names.filter((n) => n.endsWith('.md')).slice(0, 200)) {
          const id = name.slice(0, -3);
          try {
            const at = fs.statSync(path.join(stateDir, 'postmortems', name)).mtimeMs;
            const incident = this.incidents.get(id);
            out.push({ id, kind: 'postmortem', title: 'Postmortem: ' + (incident?.title ?? id), at });
          } catch {
            // gone since the listing
          }
        }
        return out;
      },
    };
  }

  /**
   * Part 3 feature 165: one read-only MCP tool call for a generated panel
   * (prom_query, datadog_query_metrics). ReadOnlyHub refuses anything that
   * is not declared read-only, exactly as for an investigation.
   */
  readOnlyToolCall(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return new ReadOnlyHub(this.mcp).callTool(name, args);
  }

  /** findTool, hitl.require_for and the security layer, as runbooks and workflows see them. */
  private stepRiskContext(): RiskContext {
    return { findTool: (name) => this.mcp.findTool(name), triggers: this.config.hitl.require_for, security: this.security };
  }

  /** Free text that will be sent as a request: requestRisk, and the shell words as a second vote. */
  private requestTextRisk(text: string): ApprovalRisk {
    if (requestRisk(text, { security: this.security }).risk === 'destructive') return 'destructive';
    return commandRisk({ command: text, action: 'exec', isDestructive: false });
  }

  /** One runbook step: its effective risk (assessStep), and the channel rule's own reading of the action. */
  private runbookStepRisk(step: RunbookStep | undefined): ApprovalRisk {
    if (step === undefined) return 'destructive';
    const assessment = assessStep(step, this.stepRiskContext());
    if (assessment.risk === 'destructive' || assessment.blocked !== undefined) return 'destructive';
    if (step.action.kind === 'shell') return commandRisk({ command: step.action.command, action: 'exec', isDestructive: false });
    return toolRisk(this.mcp.findTool(step.action.tool), { tool: step.action.tool });
  }

  /** The workflow step waiting for a yes, read from the workflow the run was started with. */
  private workflowStepRisk(subject: WorkflowApprovalSubject): ApprovalRisk {
    const step = subject.workflow.steps.find((candidate) => candidate.index === subject.index);
    if (step === undefined) return 'destructive';
    const context = this.workflows.riskContext();
    const plan = assessWorkflowStep(step, context);
    if (plan.risk === 'destructive' || plan.verdict === 'refused') return 'destructive';
    const action = step.action;
    if (action.kind === 'tool') return toolRisk(this.mcp.findTool(action.name), { tool: action.name });
    if (action.kind === 'request') return this.requestTextRisk(action.text);
    if (action.kind === 'runbook') {
      const runbook = context.loadRunbook(action.id);
      if (runbook === undefined) return 'destructive';
      return runbook.steps.some((runbookStep) => this.runbookStepRisk(runbookStep) === 'destructive') ? 'destructive' : 'write';
    }
    return 'write';
  }

  /**
   * A grant only lifts require_approval rules (grants.ts) and never a
   * destructive check, but what it opens is read from its scope all the same:
   * tool:<name> by that tool, command:<intent> by the intent's words.
   */
  private grantRisk(scope: string): ApprovalRisk {
    if (scope === 'prod:write') return 'write';
    if (scope.startsWith('tool:')) {
      const name = scope.slice('tool:'.length);
      return toolRisk(this.mcp.findTool(name), { tool: name });
    }
    if (scope.startsWith('command:')) {
      const intent = scope.slice('command:'.length);
      return commandRisk({ command: intent, action: intent === 'stop' ? 'stop' : 'exec', isDestructive: false });
    }
    return 'destructive';
  }

  /** Where approvals a chat may not give are answered (run.ts: the WebSocket server's paired devices). */
  setAppApprovalRoute(route: AppApprovalRoute | undefined): void {
    this.appRoute = route;
  }

  /** The owner's paired app devices, as delegates. Empty without a route or when it fails. */
  appApprovers(): ApprovalDelegate[] {
    try {
      return [...(this.appRoute?.approvers() ?? [])];
    } catch (err) {
      logger.warn('Could not list the app devices for an approval', { reason: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }

  /** Show a pending approval in the app. False when there is no app route. Never throws. */
  offerToApp(result: ApprovalRequiredResult, requestedBy: string): boolean {
    const route = this.appRoute;
    if (route === undefined) return false;
    try {
      route.push(result, requestedBy);
      return true;
    } catch (err) {
      logger.warn('Could not send an approval to the app', { reason: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** Inspect a pending approval without consuming it. */
  peekApproval(approvalId: string): ParsedCommand | undefined {
    return this.approvals.peek(approvalId)?.subject;
  }

  /** This chat's in-memory context turns. Never another chat's. */
  sessionTurns(owner: ChatKey): readonly SessionTurn[] {
    return this.sessions.history(owner);
  }

  /** This chat's durable command history, newest first. Never another chat's. */
  commandHistory(owner: ChatKey, limit = 10): readonly HistoryEntry[] {
    return this.commands.list(owner, limit);
  }

  /**
   * Every chat's and device's history together, newest first, for the local
   * read-only dashboard. Not reachable from Telegram or the WebSocket.
   */
  recentCommands(limit = 100): Array<{ owner: string; entry: HistoryEntry }> {
    return this.commands.recentAcrossChats(limit);
  }

  /** The message /repeat would re-run, or undefined if there is nothing to repeat. */
  repeatable(owner: ChatKey): HistoryEntry | undefined {
    return this.commands.lastRepeatable(owner);
  }

  /**
   * Re-run the last command in this chat.
   *
   * Deliberately re-enters handleCommand with the ORIGINAL user message rather
   * than replaying the stored shell command. That keeps one pipeline: the
   * Supervisor parses it again and the approval gate re-applies, so repeating
   * a production deploy still asks. Replaying the shell string directly would
   * quietly route around both.
   */
  async repeat(
    owner: ChatKey,
    onProgress: ProgressReporter,
    options: HandleOptions = {},
  ): Promise<CommandResult> {
    const entry = this.commands.lastRepeatable(owner);
    if (entry === undefined) {
      return { status: 'rejected', reason: 'Nothing to repeat in this chat yet.' };
    }
    return this.handleCommand(entry.userMessage, onProgress, { ...options, owner });
  }

  /** The last command this chat ran, for "run that again". */
  lastCommand(owner: ChatKey): string | undefined {
    return this.sessions.lastCommand(owner);
  }

  /** Forget one chat's history. */
  forget(owner: ChatKey): boolean {
    const hadHistory = this.commands.clear(owner);
    const hadSession = this.sessions.clear(owner);
    return hadHistory || hadSession;
  }

  /**
   * Hear about every command that went through a patch-and-retry, fixed or
   * not. Used for Slack notices (Month 5); returns a function that stops it.
   * A listener that throws is logged and never affects the command.
   */
  onSelfHeal(listener: (event: SelfHealEvent) => void): () => void {
    this.selfHealListeners.push(listener);
    return () => {
      const index = this.selfHealListeners.indexOf(listener);
      if (index !== -1) this.selfHealListeners.splice(index, 1);
    };
  }

  private emitSelfHeal(event: SelfHealEvent): void {
    for (const listener of [...this.selfHealListeners]) {
      try {
        listener(event);
      } catch (err) {
        logger.warn('Self-heal listener failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Part 2: a team-process command's answer, as a tool result or the handover's send approval. */
  private async teamProcessCommand(text: string, options: HandleOptions): Promise<CommandResult> {
    const outcome: TeamProcessResult = await this.teamProcess.command(text, options.owner, options.delegates ?? []);
    if (outcome.kind === 'text') {
      return { status: 'tool_result', tool: 'team', description: outcome.title, text: outcome.text, isError: !outcome.ok };
    }
    this.counts.approvalsRequested += 1;
    auditApproval(this.auditState, 'approval_requested', options.owner, 'handover ' + outcome.approval.subject.handoverId, 'pending', { approvalRef: approvalRef(outcome.approval.id) });
    return {
      status: 'approval_required',
      approvalId: outcome.approval.id,
      command: '/handover send ' + outcome.approval.subject.handoverId,
      description: outcome.title + String.fromCharCode(10) + outcome.text,
      isDestructive: false,
      expiresAt: outcome.approval.expiresAt,
      reasons: [...outcome.approval.reasons],
    };
  }

  /** What a shift handover lists as pending: the command and tool stores, by approval ref only. */
  private pendingSummaries(): PendingSummary[] {
    return [
      ...this.approvals.list().map((a) => ({ ref: approvalRef(a.id), what: a.subject.command, requestedAt: a.requestedAt })),
      ...this.toolApprovals.list().map((a) => ({ ref: approvalRef(a.id), what: a.subject.tool, requestedAt: a.requestedAt })),
    ];
  }

  /** The war rooms, for the WebSocket server's `warroom` frames and the dashboard. */
  get warRooms(): WarRoomService {
    return this.teamProcess.warRooms;
  }

  /**
   * `/incident ...` and `/seen-before ...` from any channel. The owner scopes
   * status-update approvals; nothing here reaches the shell or the session.
   */
  /** Part 3, feature 134: delegation contracts, in the workspace's .vigyl. */
  get delegations(): DelegationStore {
    return new DelegationStore({ stateDir: this.auditState });
  }

  /**
   * Part 3, feature 133: package the evidence for a coding agent. The brief
   * is always written to .vigyl/handoffs/<id>.md; a GitHub issue is only
   * proposed, through requestToolApproval like any create_issue call.
   */
  private async handleHandoffCommand(command: HandoffCommand, options: HandleOptions): Promise<CommandResult> {
    const reply = (text: string, isError = false): ToolCallResult => ({ status: 'tool_result', tool: 'handoff', description: 'Hand-off', text, isError });
    const settings = this.config.handoff;
    const labels = settings?.labels ?? [...DEFAULT_HANDOFF_LABELS];
    const store = new HandoffStore(this.auditState);
    const by = options.owner === undefined ? 'system' : String(options.owner);
    if (command.kind === 'usage') return reply(command.message, true);
    if (command.kind === 'list') {
      const all = store.list();
      if (all.length === 0) return reply('No hand-offs yet. ' + 'Start one with /handoff <incident id> or /handoff ci <owner/repo>@<sha>.');
      return reply(all.slice(-20).reverse().map((h) => h.id + '  ' + h.createdAt + '  ' + h.subject + (h.repo === undefined ? '  (file only)' : '  ' + h.repo)).join(String.fromCharCode(10)));
    }
    if (command.kind === 'status') {
      const record = store.get(command.id);
      if (record === undefined) return reply('No hand-off ' + command.id + '.', true);
      const result = await watchHandoff(record, {
        hub: {
          callTool: async (name, args) => {
            const raw = await this.mcp.callTool(name, args);
            return { isError: raw.isError === true, text: resultToText(raw) };
          },
        },
        delegations: this.delegations,
        parse: (text) => {
          try {
            return JSON.parse(unfence(text));
          } catch {
            return undefined;
          }
        },
      });
      return reply(result.message, result.status === 'error');
    }

    const label = command.label ?? labels[0] ?? DEFAULT_HANDOFF_LABELS[0];
    if (!labels.includes(label)) return reply('Label "' + label + '" is not in handoff.labels (' + labels.join(', ') + ').', true);
    let incident;
    let ci: CiEvidence | undefined;
    let repo: string | undefined;
    if ('incident' in command.subject) {
      incident = this.incidents.store.get(command.subject.incident);
      if (incident === undefined) return reply('No incident ' + command.subject.incident + '.', true);
      repo = settings?.repo;
    } else {
      const wanted = command.subject.ci;
      const record = this.ciHealer.state.list().reverse().find((r) => r.repo === wanted.repo && r.sha.startsWith(wanted.sha));
      ci = record === undefined
        ? { provider: 'github', repo: wanted.repo, sha: wanted.sha }
        : {
          provider: record.provider,
          repo: record.repo,
          sha: record.sha,
          status: record.status,
          ...(record.category === undefined ? {} : { category: record.category }),
          ...(record.branch === undefined ? {} : { branch: record.branch }),
          ...(record.url === undefined ? {} : { url: record.url }),
        };
      repo = ci.provider === 'github' ? ci.repo : undefined;
    }
    const issueTool = this.mcp.findTool('create_issue');
    const toIssue = !command.fileOnly && repo !== undefined && issueTool !== undefined;
    const timeLimitMinutes = settings?.time_limit_minutes ?? 24 * 60;
    const id = store.newId();
    const delegation = this.delegations.create('handoff', toIssue ? 'github:' + repo : 'file', {
      task: 'Fix the cause of ' + (incident === undefined ? 'the CI failure in ' + (ci?.repo ?? '') + '@' + (ci?.sha.slice(0, 7) ?? '') : 'incident ' + incident.id) + ' in a pull request',
      allowedSkills: [HANDOFF_SKILL],
      timeLimitMinutes,
      ...(settings?.cost_cap_usd === undefined ? {} : { costCapUsd: settings.cost_cap_usd }),
    }, by);
    const logs = incident === undefined ? [] : incident.events.filter((e) => e.kind === 'alert').map((e) => e.at + '  ' + e.text);
    const brief = buildBrief({ id, delegationId: delegation.id, timeLimitMinutes, logs, ...(incident === undefined ? {} : { incident }), ...(ci === undefined ? {} : { ci }) });
    const saved = store.save({
      id,
      delegationId: delegation.id,
      subject: brief.title.slice(0, 300),
      ...(toIssue && repo !== undefined ? { repo, label } : {}),
      createdAt: new Date().toISOString(),
      createdBy: by.slice(0, 200),
    }, brief.body);
    audit(this.auditState, { type: 'handoff', actor: by, target: id, outcome: 'success', detail: { step: 'brief_written', delegation: delegation.id, issue: toIssue } });
    if (!toIssue || repo === undefined || issueTool === undefined) {
      const why = command.fileOnly ? '' : repo === undefined
        ? ' No repository is set (handoff.repo), so no issue was proposed.'
        : ' The GitHub create_issue tool is not connected, so no issue was proposed.';
      return reply('Hand-off ' + id + ' written to ' + saved.file + ' for a CLI coding agent (delegation ' + delegation.id + ').' + why);
    }
    const call = issueCall(repo, brief, label, issueTool.serverId);
    const approval = this.requestToolApproval(call, ['opening an issue on ' + repo + ' is a write to GitHub; a person approves it'], options.owner, options.delegates ?? []);
    store.update(id, { issueApprovalId: approval.approvalId });
    return approval;
  }

  async incidentCommand(text: string, owner?: ChatKey): Promise<ToolCallResult> {
    const outcome = await runIncidentCommand(this.incidents, text, owner);
    // An open war room shows the incident's status and timeline: send it again.
    this.teamProcess.warRooms.refresh();
    return { status: 'tool_result', tool: 'incident', description: outcome.title, text: outcome.text, isError: !outcome.ok };
  }

  /**
   * A remote "/analyze <path or service>" (WebSocket, Telegram, Slack). Read
   * only from the workspace and analyze.paths, counted as one command, kept
   * out of the command log and the session context, and recorded in this
   * owner's history as an analysis. Nothing it suggests is run.
   */
  async analyze(argument: string, options: AnalyzeOptions = {}): Promise<AnalysisOutcome> {
    if (!this.running) throw new DaemonNotStartedError();
    const userMessage = ('/analyze ' + argument.trim()).trim();
    let outcome: AnalysisOutcome;
    try {
      const source = parseAnalyzeTarget(argument, this.security.workspaceRoot);
      const result = await analyzeLogsCounted(
        source,
        {
          llm: this.analyzerLlm,
          allowAnyPath: false,
          allowedPaths: realAllowedPaths([this.security.workspaceRoot, ...(this.config.analyze?.paths ?? [])]),
          onProgress: (stage, lines) =>
            options.onProgress?.(stage === 'reading' ? 'Reading the logs...' : `Analysing ${lines ?? 0} lines...`),
        },
        this.billing,
      );
      outcome = { status: 'analysis', result, text: formatAnalysis(result) };
    } catch (err) {
      if (!(err instanceof LogAnalysisError)) throw err;
      outcome = {
        status: 'refused',
        code: err.code,
        message: err.message,
        ...(err.code === 'limit_reached' ? { billing: this.billingStatus() } : {}),
      };
    }
    if (options.owner !== undefined) {
      this.commands.record(options.owner, {
        userMessage,
        kind: 'analysis',
        status:
          outcome.status === 'analysis'
            ? 'completed'
            : outcome.code === 'limit_reached'
              ? 'limit_reached'
              : outcome.code === 'model_failed'
                ? 'error'
                : 'rejected',
      });
    }
    return outcome;
  }

  /**
   * Hear about log watcher alerts (Month 7), for Slack's notify channel.
   * Returns a function that stops it.
   */
  onLogAlert(listener: (alert: LogAlert) => void): () => void {
    this.logAlertListeners.push(listener);
    return () => {
      const index = this.logAlertListeners.indexOf(listener);
      if (index !== -1) this.logAlertListeners.splice(index, 1);
    };
  }

  /**
   * Hear the one-line summary each time a give-up is escalated (Month 7), for
   * Slack's notify channel. Returns a function that stops it.
   */
  onEscalation(listener: (summary: string) => void): () => void {
    this.escalationListeners.push(listener);
    return () => {
      const index = this.escalationListeners.indexOf(listener);
      if (index !== -1) this.escalationListeners.splice(index, 1);
    };
  }

  /**
   * Self-heal gave up: page PagerDuty and send the same line where health
   * alerts go. Fire and forget; the escalator never throws, and nothing here
   * may change the command's result.
   */
  private escalate(event: GiveUpEvent): void {
    const escalator = this.escalator;
    if (escalator === undefined) return;
    void escalator.escalate(event).catch(() => 'failed');
    const summary = escalationSummary(event.command);
    const chatIds = this.monitor.subscribedChatIds;
    if (chatIds.length > 0) this.onHealthAlert?.(chatIds, [{ metric: 'escalation', message: summary }]);
    this.alerts.publish(escalationAlertInput(summary));
    for (const listener of [...this.escalationListeners]) {
      try {
        listener(summary);
      } catch (err) {
        logger.warn('Escalation listener failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Health alerts the throttle let through, for the app; Telegram is unchanged. */
  private publishHealthAlerts(due: readonly HealthAlert[]): void {
    const suggestions: RunbookSuggestion[] = [];
    for (const alert of due) {
      const input = healthAlertInput(alert);
      const assessment = this.assessHealthAlert(alert);
      suggestions.push(...assessment.suggestions);
      this.alerts.publish(withTriageText(input, assessment));
    }
    this.suggestRunbooks(suggestions);
  }

  /** Month 13: triage and runbook matches for a health alert, once per alert. */
  private assessHealthAlert(alert: HealthAlert): AlertAssessment {
    const input = healthAlertInput(alert);
    const metric = String(alert.metric);
    return this.runbooks.assessAlert(alert, {
      level: input.level,
      title: input.title,
      text: input.text,
      key: 'health:' + metric,
      ...(metric.startsWith('service:') ? { service: metric.slice('service:'.length) } : {}),
    });
  }

  /** The Telegram alert line with its severity. */
  private withTriage(alert: HealthAlert): HealthAlert {
    return { ...alert, message: alert.message + ' [' + formatTriage(this.assessHealthAlert(alert).triage) + ']' };
  }

  /** One suggestion message per batch, to the chats that sent /monitor on. Nothing is run. */
  private suggestRunbooks(suggestions: readonly RunbookSuggestion[]): void {
    const unique = suggestions.filter((s, i) => suggestions.findIndex((t) => t.id === s.id) === i).slice(0, 3);
    if (unique.length === 0) return;
    const chatIds = this.monitor.subscribedChatIds;
    if (chatIds.length === 0) return;
    try {
      this.onRunbookSuggestion?.(chatIds, unique);
    } catch (err) {
      logger.warn('Runbook suggestion failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Register where runbook suggestions go (the Telegram bot's Run buttons). */
  onRunbookSuggestions(handler: (chatIds: readonly number[], suggestions: readonly RunbookSuggestion[]) => void): void {
    this.onRunbookSuggestion = handler;
  }

  /** Log alerts go where health alerts go: the chats that sent /monitor on, and the app. */
  private deliverLogAlerts(alerts: readonly LogAlert[]): void {
    const files = this.config.analyze?.watch?.files ?? [];
    const suggestions: RunbookSuggestion[] = [];
    const assessments = new Map<LogAlert, AlertAssessment>();
    for (const alert of alerts) {
      const file = files.find((f) => f.path === alert.path && f.name === alert.name);
      const input = logAlertInput(alert, file?.level === 'warning' ? 'warning' : 'error');
      const assessment = this.runbooks.assessAlert(alert, {
        level: input.level,
        title: input.title,
        text: input.text,
        service: alert.name,
        key: 'log:' + alert.name,
      });
      assessments.set(alert, assessment);
      suggestions.push(...assessment.suggestions);
      this.alerts.publish(withTriageText(input, assessment));
    }
    const chatIds = this.monitor.subscribedChatIds;
    if (chatIds.length > 0) {
      this.onHealthAlert?.(
        chatIds,
        alerts.map((alert) => {
          const assessment = assessments.get(alert);
          const triage = assessment === undefined ? '' : ' [' + formatTriage(assessment.triage) + ']';
          return { metric: `log:${alert.name}`, message: alert.message + triage };
        }),
      );
    }
    this.suggestRunbooks(suggestions);
    for (const alert of alerts) {
      for (const listener of [...this.logAlertListeners]) {
        try {
          listener(alert);
        } catch (err) {
          logger.warn('Log alert listener failed', { reason: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }

  /** Register where health alerts should be delivered. */
  onHealthAlerts(
    handler: (chatIds: readonly number[], alerts: readonly HealthAlert[]) => void,
  ): void {
    this.onHealthAlert = handler;
  }

  /** Opt a chat into health alerts. */
  enableMonitoring(chatId: number): boolean {
    return this.monitor.subscribe(chatId);
  }

  /** Opt a chat out of health alerts. */
  disableMonitoring(chatId: number): boolean {
    return this.monitor.unsubscribe(chatId);
  }

  isMonitoring(chatId: number): boolean {
    return this.monitor.isSubscribed(chatId);
  }

  get monitorRunning(): boolean {
    return this.monitor.isRunning;
  }

  /** Current readings, for /monitor status. */
  async healthSnapshot(): Promise<{ metrics: HealthMetrics; alerts: HealthAlert[] }> {
    return this.monitor.snapshot();
  }

  /** Run one health check immediately. Returns the alerts that were sent. */
  async runHealthCheck(): Promise<HealthAlert[]> {
    return this.monitor.runCheck();
  }

  /**
   * Fetch a stored log by id.
   *
   * The id is user input; CommandLogStore validates it before it becomes a
   * path. Returning undefined for both "unknown" and "malformed" is
   * deliberate — an attacker probing ids learns nothing from the difference.
   */
  readLog(commandId: string): StoredLog | undefined {
    return this.logs.read(commandId);
  }

  /** The id of the most recent command in this chat that produced output. */
  lastCommandId(owner: ChatKey): string | undefined {
    const turns = this.sessions.history(owner);
    for (let i = turns.length - 1; i >= 0; i--) {
      const id = turns[i]?.commandId;
      if (id !== undefined) return id;
    }
    return undefined;
  }

  /** Store the outcome so the next message in this chat has context. */
  private remember(owner: ChatKey | undefined, userMessage: string, result: CommandResult, agent?: string): void {
    const acting = agent ?? this.actingAgent.getStore();
    auditCommandResult(this.auditState, owner, userMessage, result, acting === undefined || !isAgentId(acting) ? undefined : acting);
    // No owner means no session. A shared bucket for anonymous callers would
    // be a cross-chat leak waiting to happen.
    if (owner === undefined) return;

    const command = 'command' in result ? result.command : undefined;
    const description = 'description' in result ? result.description : undefined;
    const exitCode = 'exitCode' in result ? result.exitCode : undefined;
    const attempts = 'attempts' in result ? result.attempts : undefined;
    const output = 'output' in result ? result.output : undefined;

    const commandId = 'commandId' in result ? result.commandId : undefined;

    this.commands.record(owner, {
      userMessage,
      status: result.status,
      ...(command === undefined ? {} : { command }),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(attempts === undefined ? {} : { attempts }),
      ...(commandId === undefined ? {} : { commandId }),
    });

    // A refusal ran nothing; kept as context it made the model refuse the next,
    // allowed request as well (phone test). /history still shows it.
    if (isRefusal(command)) return;

    this.sessions.record(owner, {
      userMessage,
      status: result.status,
      ...(commandId === undefined ? {} : { commandId }),
      ...(command === undefined ? {} : { command }),
      ...(description === undefined ? {} : { description }),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(output === undefined ? {} : { outputTail: output }),
    });
  }

  /**
   * Feature 61: a success teaches memory the command and its one-line
   * description, and each patch that got there its file and explanation.
   * Never the output: learnCommand and learnFix take none.
   */
  private learnFromSuccess(parsed: ParsedCommand, patches: readonly AppliedPatch[], owner?: ApprovalOwner): void {
    if (!this.memoryEnabled || this.config.memory?.learn === false) return;
    try {
      const memory = this.semanticMemoryFor(owner);
      memory.learnCommand({ command: parsed.command, description: parsed.description, destructive: this.isDestructiveCommand(parsed) });
      for (const patch of patches) memory.learnFix({ file: patch.proposedPath, explanation: patch.explanation });
    } catch (err) {
      logger.debug('Memory not updated', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Month 16: the session recordings, for the dashboard and the CLI (undefined when off). */
  get recordings(): RecordingStore | undefined {
    return this.recordingStore;
  }

  /** Part 3 feature 142: the trace records, for the dashboard's /why pages. */
  get traces(): TraceStore {
    return this.traceStore;
  }

  /** Part 3 feature 191: the reasoning trails, for the dashboard's /trail pages. */
  get trails(): TrailStore {
    return new TrailStore({ stateDir: this.auditState, retentionDays: this.config.governance?.trail?.retention_days });
  }

  /**
   * Run a parsed command. With recordings on, the run happens inside a
   * recording context, so every executor run is tagged with the owner and the
   * result carries the last recording's id.
   */
  private async execute(parsed: ParsedCommand, onProgress: ProgressReporter, owner?: ApprovalOwner): Promise<CommandResult> {
    if (this.recordingStore === undefined) return this.executeRun(parsed, onProgress, owner);
    const context: RecordingContext = { ...(owner === undefined ? {} : { owner: String(owner) }), ids: [] };
    const result = await withRecordingContext(context, () => this.executeRun(parsed, onProgress, owner));
    const recordingId = context.ids[context.ids.length - 1];
    if (recordingId !== undefined && (result.status === 'completed' || result.status === 'failed')) {
      return { ...result, recordingId };
    }
    return result;
  }

  private async executeRun(parsed: ParsedCommand, onProgress: ProgressReporter, owner?: ApprovalOwner): Promise<CommandResult> {
    // Part 3 feature 159: the last check before anything runs, whichever path got here
    // (a new request, an approval, a repeat).
    const guarded = this.enforceGuard('command', this.safe.guard.checkCommand(parsed.command), parsed.command, owner);
    if (guarded.refusal !== undefined) return guarded.refusal;
    if (isDeployCommand(parsed)) {
      const frozen = this.devWorkflow.freezeBlock(parsed.command);
      if (frozen !== undefined) return { status: 'rejected', command: parsed.command, reason: frozen };
      const blocked = await this.secretsGateBlock(parsed.command);
      if (blocked !== undefined) return { status: 'rejected', command: parsed.command, reason: blocked };
    }
    // Part 3 feature 157: a run that may write files is durable; a read-only one needs no resuming.
    const risk = classifyShellCommand(parsed.command).risk;
    const durableId = risk === 'read' ? undefined : this.safe.startHeal(parsed, owner);
    let heal: HealResult | undefined;
    try {
      this.safe.markHealStarted(durableId);
      heal = await this.safe.task('heal', parsed.command, () =>
        this.selfHeal.runWithHealing(parsed.command, onProgress, {
          ...(this.sandbox === undefined ? {} : { verifier: this.sandbox }),
          checkPatch: (contents, original, file) => this.enforceGuard('patch', this.safe.guard.checkPatch(contents, original, file), file, owner).refusal?.reason,
        }),
      );

      // attempts > 1 means a patch was written (or tried in the sandbox) and the command re-run.
      if (heal.attempts > 1) {
        this.counts.selfHealAttempts += 1;
        if (heal.success) this.counts.selfHealSucceeded += 1;
        this.emitSelfHeal({
          command: parsed.command,
          description: parsed.description,
          attempts: heal.attempts,
          success: heal.success,
          patchedFiles: heal.patches.map((patch) => patch.proposedPath),
          ...(heal.sandbox === undefined ? {} : {
            sandbox: heal.sandbox.map((run) => ({ mode: run.mode, passed: run.passed, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, ...(run.unavailable === undefined ? {} : { unavailable: run.unavailable }) })),
          }),
        });
      }

      // Part 3 feature 158: the restore point for what this run changed.
      const checkpoint = heal.patches.length > 0
        ? this.safe.recordPatches(heal.patches, owner, 'Self-heal patched ' + heal.patches.length + ' file(s) for: ' + parsed.command)
        : risk === 'read'
          ? undefined
          : this.safe.recordNone(owner, 'Ran: ' + parsed.command, 'a shell command ran, and Vigyl keeps no restore point for what a command changes');
      const extras = {
        ...(checkpoint === undefined ? {} : { undo: undoOffer(checkpoint) }),
        ...(heal.sandbox === undefined ? {} : { sandbox: heal.sandbox }),
      };

      if (!heal.success && GIVE_UP_REASONS.has(heal.stoppedBecause)) {
        this.escalate({ command: parsed.command, lastError: heal.output, attempts: heal.attempts });
      }

      const commandId = this.logs.write(heal.output, {
        command: parsed.command,
        exitCode: heal.finalExitCode,
        attempts: heal.attempts,
        at: Date.now(),
      });

      const confidence = confidenceView(parsed);
      if (heal.success) {
        if (isDeployCommand(parsed)) this.deployWatch.deployed({ kind: 'command', command: parsed.command });
        this.learnFromSuccess(parsed, heal.patches, owner);
        return {
          status: 'completed',
          ...(commandId === undefined ? {} : { commandId }),
          command: parsed.command,
          description: parsed.description,
          attempts: heal.attempts,
          exitCode: heal.finalExitCode,
          output: heal.output,
          patches: heal.patches,
          ...(confidence === undefined ? {} : { confidence }),
          ...extras,
        };
      }

      return {
        status: 'failed',
        ...(commandId === undefined ? {} : { commandId }),
        command: parsed.command,
        description: parsed.description,
        attempts: heal.attempts,
        exitCode: heal.finalExitCode,
        reason: heal.stoppedBecause,
        ...(heal.errorType === undefined ? {} : { errorType: heal.errorType }),
        ...(heal.message === undefined ? {} : { message: heal.message }),
        output: heal.output,
        patches: heal.patches,
        ...(confidence === undefined ? {} : { confidence }),
        ...extras,
      };
    } catch (err) {
      // A refusal from the executor's own policy check, or a shell that could
      // not be spawned. Neither is a command failure.
      if (err instanceof SecurityError) {
        return { status: 'rejected', command: parsed.command, reason: err.message };
      }
      const reason = err instanceof Error ? err.message : String(err);
      logger.error('Command execution failed unexpectedly', { command: parsed.command, reason });
      return { status: 'error', reason };
    } finally {
      this.safe.endHeal(durableId, heal);
    }
  }

  /** Part 3 feature 158: the restore point for a risky tool call that just succeeded. */
  private async toolCheckpoint(call: McpToolCall, resultText: string, owner: ApprovalOwner | undefined, dbPoint: import('./checkpoints').RestorePoint | undefined): Promise<Checkpoint | undefined> {
    const what = call.tool + ': ' + call.description;
    if (dbPoint !== undefined) return this.safe.recordPoint(owner, what, dbPoint, [call.tool]);
    if (DEPLOY_TOOLS.has(call.tool)) {
      const deploy = { kind: 'tool' as const, tool: call.tool, args: call.args, resultText };
      const hub = {
        findTool: (name: string) => this.mcp.findTool(name),
        callTool: async (read: McpToolCall) => {
          const raw = await this.mcp.callTool(read.tool, read.args);
          return { text: resultToText(raw), isError: raw.isError === true };
        },
      };
      try {
        const plan = await planRollback(deploy, this.deployWatch.lastGoodFor(deploy), hub, this.config.hitl.require_for);
        return this.safe.recordPoint(owner, what, { kind: 'deploy', tool: call.tool, ...(plan.call === undefined ? {} : { rollback: plan.call }), hint: plan.hint });
      } catch {
        return this.safe.recordNone(owner, what, 'no rollback could be worked out for this deploy');
      }
    }
    return this.safe.recordNone(owner, what, call.tool + ' changed something Vigyl keeps no restore point for', [call.tool]);
  }

}

/** Part 3 feature 158: the undo offer a result carries. */
function undoOffer(checkpoint: Checkpoint): UndoOffer {
  const label = undoLabel(checkpoint);
  return { checkpointId: checkpoint.id, label: label.text, level: label.level };
}

/**
 * Month 13: triage first in the text, so the app's banner shows the severity,
 * then any runbook suggestion, then the alert. The title is left as it was.
 */
function withTriageText<T extends { title: string; text: string }>(input: T, assessment: AlertAssessment): T {
  return { ...input, text: alertTriageText(assessment) + String.fromCharCode(10) + input.text };
}

/**
 * The health monitor notifies Telegram only when a chat sent /monitor on, so
 * an owner on the app alone heard nothing. Every check's throttled alerts
 * (the same cooldowns) also go to the app through `onDue`.
 */
class AppAlertingHealthMonitor extends HealthMonitor {
  constructor(
    private readonly onDue: (due: readonly HealthAlert[]) => void,
    options: ConstructorParameters<typeof HealthMonitor>[0],
  ) {
    super(options);
  }

  override async runCheck(): Promise<HealthAlert[]> {
    const due = await super.runCheck();
    if (due.length > 0) {
      try {
        this.onDue(due);
      } catch (err) {
        logger.warn('Health alerts for the app failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return due;
  }
}

/** Feature 102: a warning line on a tool result built from suspicious data. Approvals already carry the reason. */
function withInjectionNotice(result: CommandResult, scope: InjectionScope): CommandResult {
  if (!scope.suspicious || result.status !== 'tool_result') return result;
  return { ...result, text: injectionWarning(scope.findings) + String.fromCharCode(10, 10) + result.text };
}
