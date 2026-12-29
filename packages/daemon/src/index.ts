/**
 * @vigylx/daemon — public surface.
 *
 * This package is a library. The user-facing `vigyl` binary lives in
 * @vigylx/cli, which depends on this package. Nothing here should call
 * process.exit() or write to stdout directly — that is the CLI's job.
 *
 * Build order (Month 1, Week 1):
 *   Day 2  config.ts    — Zod-validated config loader          [done]
 *   Day 2  logger.ts    — winston structured logger            [done]
 *   Day 3  security.ts  — path sandbox + command policy      [done]
 *   Day 3  executor.ts  — PTY command execution              [done]
 *   Day 4  monitor.ts   — output buffer + error classification [done]
 *   Day 5  supervisor.ts— Claude intent parsing + patch generation [done]
 *   Day 6  self-heal.ts — run/classify/patch/retry loop        [done]
 *   Day 7  daemon.ts    — orchestrator                        [done]
 *   Day 8  bot.ts       — Telegram interface (grammY)          [done]
 *   Day 8  hitl.ts      — approval gate with expiry             [done]
 */

export const VERSION = '2.0.2';

export {
  CONFIG_FILENAME,
  ConfigError,
  DEFAULT_MODEL,
  VigylConfigSchema,
  getConfig,
  getDefaultConfig,
  isConfigLoaded,
  loadConfig,
  loadDotenv,
  knowledgeCredentials,
  resetConfig,
  resolveLlm,
  resolveAllLlms,
  offlineAllowed,
  parseModelSpec,
  LLM_AGENTS,
  LOCAL_PROVIDERS,
  type LlmAgent,
  DEFAULT_OPENAI_MODEL,
  PROVIDERS,
  type LlmSettings,
  type Provider,
  resolveConfigPath,
  type VigylConfig,
  SlackConfigSchema,
  isSlackAppToken,
  isSlackBotToken,
  isSlackChannelId,
  isSlackTeamId,
  isSlackUserId,
  type SlackConfig,
  AnalyzeConfigSchema,
  type AnalyzeConfig,
  InvestigateConfigSchema,
  type InvestigateConfig,
  EscalationConfigSchema,
  type EscalationConfig,
  AnomalyConfigSchema,
  type AnomalyConfig,
  AuditConfigSchema,
  RecordingsConfigSchema,
  type RecordingsConfig,
  AnalyticsConfigSchema,
  type AnalyticsConfig,
  type AuditConfig,
  DEFAULT_METRIC_QUERIES,
  MetricQuerySchema,
  MetricsConfigSchema,
  type MetricQuery,
  type MetricsConfig,
  SamlConfigSchema,
  RunbooksConfigSchema,
  TriageConfigSchema,
  isEmailAddress,
  isEmailDomain,
  isSamlEntryPoint,
  type SamlConfig,
  telegramEnabled,
} from './config';

export {
  EMAIL_ATTRIBUTES,
  EMAIL_NAMEID_FORMAT,
  SAML_OWNER_PREFIX,
  SamlConfigError,
  SamlService,
  emailFromProfile,
  normalizeEmail,
  parseIdpMetadata,
  pemCertificates,
  resolveIdp,
  setupDashboardSaml,
  spUrls,
  type DashboardSaml,
  type ResolvedIdp,
  type SamlOutcome,
  type SpUrls,
} from './saml';

export {
  AlertThrottle,
  DEFAULT_THRESHOLDS,
  HealthMonitor,
  collectMetrics,
  diskUsagePercent,
  evaluate,
  memoryUsagePercent,
  sampleCpuPercent,
  type HealthAlert,
  type HealthMetrics,
  type HealthThresholds,
  type MetricId,
  anomalySamples,
  anomalyToAlert,
} from './health';

export {
  AnomalyDetector,
  BASELINES_FILENAME,
  DEFAULT_ANOMALY_SETTINGS,
  RELEARN_AFTER,
  spreadFloor,
  type AnomalyAlert,
  type AnomalyDetectorOptions,
  type AnomalySample,
  type AnomalySettings,
} from './anomaly';

export {
  AUDIT_DIRNAME,
  AUDIT_EVENT_TYPES,
  AUDIT_OUTCOMES,
  AuditLog,
  CSV_COLUMNS,
  DEFAULT_AUDIT_RETENTION_DAYS,
  GENESIS_HASH,
  MAX_DETAIL_BYTES,
  audit,
  auditApproval,
  approvalRef,
  auditDir,
  auditFileName,
  canonicalJson,
  commandOutcome,
  configChangedKeys,
  csvCell,
  entryHash,
  isAuditEventType,
  parseAuditTime,
  registerAuditSecrets,
  scrubForExport,
  secretValues,
  toCsv,
  toJsonl,
  type AuditBreak,
  type AuditEntry,
  type AuditEventType,
  type AuditFilter,
  type AuditInput,
  type AuditLogOptions,
  type AuditOutcome,
  type AuditVerifyResult,
} from './audit-log';

export {
  HistoryStore,
  type HistoryEntry,
  type HistoryOptions,
} from './history';

export {
  CommandLogStore,
  isValidCommandId,
  type LogMetadata,
  type LogStoreOptions,
  type StoredLog,
} from './log-store';

export {
  DASHBOARD_FILENAME,
  DASHBOARD_HOST,
  DashboardServer,
  dashboardTokenPath,
  readDashboardToken,
  startDashboard,
  type DashboardCommand,
  type DashboardOptions,
  type DashboardScope,
  type DashboardSource,
  type DashboardTokenFile,
} from './dashboard';

export { DASHBOARD_OWNER } from './dashboard-shared';

export {
  TEAM_USAGE_PATH,
  TEAM_USAGE_WINDOW_DAYS,
  ownerLabel,
  teamUsageAllowed,
  type TeamUsageOptions,
  type TeamUsageTeam,
} from './team-usage';

// Month 16: session recordings (feature 55) and team analytics (feature 56).
export {
  CAST_VERSION,
  RECORDINGS_DIRNAME,
  RecordingStore,
  RedactingStream,
  TerminalTextFilter,
  castText,
  isRecordingId,
  parseCast,
  recordingsDir,
  replayEvents,
  settledLength,
  stripTerminalControls,
  withRecordingContext,
  type CastData,
  type CastEvent,
  type CastHeader,
  type RecordingMeta,
  type RecordingsSettings,
} from './recordings';
export {
  RECORDING_PATHS,
  RecordingsController,
  type DashboardRecordingsSource,
} from './dashboard-recordings';
export {
  DEFAULT_ANALYTICS_DAYS,
  MAX_ANALYTICS_DAYS,
  MIN_DATA_POINTS,
  analyticsJson,
  channelOf,
  computeAnalytics,
  formatAnalytics,
  formatDuration,
  median,
  percentile,
  type TeamAnalytics,
} from './analytics';

export {
  LogAnalysisError,
  LogAnalysisReplySchema,
  MAX_LINES as LOG_ANALYSIS_MAX_LINES,
  NOT_RUN_NOTE,
  SERVICE_NAME_PATTERN,
  analyzeLogs,
  analyzeLogsCounted,
  cleanLogLine,
  defaultRunner as defaultLogCommandRunner,
  formatAnalysis,
  isValidServiceName,
  parseAnalyzeTarget,
  readLogFileTail,
  readServiceLogs,
  realAllowedPaths,
  resolveLogFile,
  validateModelReply,
  type AnalysisBilling,
  type AnomalySeverity,
  type CommandRunner as LogCommandRunner,
  type LLMProvider,
  type LogAnalysisErrorCode,
  type LogAnalysisResult,
  type LogAnalyzerOptions,
  type LogSource,
  type RunOutcome as LogRunOutcome,
} from './log-analyzer';

export { LogWatcher, alertMessage, type LogAlert, type LogWatcherOptions, type WatchedLogFile } from './log-watcher';
export {
  TerminalController,
  type TerminalCommands,
  type TerminalOptions,
  type TerminalResult,
} from './dashboard-terminal';

export {
  DEFAULT_CONTEXT_TURNS,
  SessionStore,
  sanitize,
  type ChatKey,
  type SessionOptions,
  type SessionTurn,
} from './session';

export {
  captureChatId,
  checkAnthropicKey,
  checkCommandParsing,
  checkLlmKey,
  checkModelEndpoint,
  checkOpenAIKey,
  checkTelegramToken,
  type ChatIdResult,
  type CheckResult,
} from './preflight';

export {
  CALLBACK_APPROVE,
  CALLBACK_DENY,
  CALLBACK_LOG,
  LOG_AS_FILE_THRESHOLD,
  TELEGRAM_APPROVE_IN_APP,
  TELEGRAM_CAPABILITIES,
  TELEGRAM_MAX_MESSAGE,
  TelegramInterface,
  renderApprovalPrompt,
  clampMessage,
  escapeHtml,
  explainStopReason,
  isAuthorized,
  parseCallbackData,
  renderHealthAlert,
  renderHealthSnapshot,
  renderHistory,
  renderAnalysisOutcome,
  renderResult,
  truncateOutput,
  type RenderedMessage,
} from './bot';

export {
  ACTION_APPROVE,
  ACTION_DENY,
  DEFAULT_TRIGGER_PREFIX,
  RateLimiter,
  SLACK_MESSAGE_MAX,
  SLACK_OUTPUT_BUDGET,
  SLACK_SECTION_MAX,
  SlackInterface,
  codeBlock as slackCodeBlock,
  escapeMrkdwn,
  isSlackId,
  neutraliseFences,
  parseTrigger,
  renderApprovalRequest,
  renderSlackResult,
  renderSlackAnalysis,
  analyzeArgument as slackAnalyzeArgument,
  sanitizeOutput as sanitizeSlackOutput,
  selfHealNotice,
  slackOptionsFromConfig,
  slackOwnerKey,
  unescapeSlackText,
  type RenderedSlackMessage,
  type SlackBlock,
  type SlackDaemon,
  type SlackEnvelope,
  type SlackInterfaceDeps,
  type SlackInterfaceOptions,
  type SlackSocketClientLike,
  type SlackWebClientLike,
} from './slack';

// Month 14: the Channel interface, Discord and Teams.
export {
  ApprovalDecider,
  DESTRUCTIVE_CHAT_REFUSAL,
  chatMayApprove,
  commandRisk,
  toolRisk,
  type Decision,
  type DecisionInput,
} from './channels/policy';
export { ChannelRegistry, type ChannelRegistryOptions } from './channels/registry';
export { GOOGLE_CHAT_PATH, googleChatFromEnv, GoogleChatChannel } from './channels/google-chat';
export { SlackChannel } from './channels/slack-adapter';
export { TelegramChannel } from './channels/telegram';
export {
  setupTelegram,
  TELEGRAM_RETRY_DELAYS_MS,
  type TelegramBot,
  type TelegramSetup,
  type TelegramSetupOptions,
} from './channels/telegram-setup';
export { channelLabel } from './channels/registry';
export {
  DISCORD_API_BASE,
  DISCORD_GATEWAY_URL,
  DiscordChannel,
  discordOptionsFromConfig,
  discordOwnerKey,
  type DiscordChannelOptions,
  type DiscordDeps,
  type FetchLike,
} from './channels/discord';
export {
  TEAMS_MESSAGES_PATH,
  TeamsChannel,
  teamsOptionsFromConfig,
  teamsOwnerKey,
  type TeamsChannelOptions,
  type TeamsDeps,
} from './channels/teams';
export { BotFrameworkKeys, BotTokenClient, verifyBotFrameworkJwt, type JwtFailure } from './channels/teams-auth';
export type {
  ApprovalRequest,
  ApprovalRisk,
  Channel,
  ChannelCapabilities,
  ChannelDaemon,
  IncomingCommand,
  Result as ChannelResult,
  Target as ChannelTarget,
} from './channels/types';

export {
  API_OWNER_PREFIX,
  ApprovalStore,
  approvalReasons,
  isApiOwner,
  type ApprovalDelegate,
  type ApprovalOwner,
  type ClaimFailure,
  type ClaimResult,
  type PendingApproval,
} from './hitl';

export {
  DAEMON_VERSION,
  DaemonNotStartedError,
  GIVE_UP_REASONS,
  VigylDaemon,
  type Escalator,
  type ApprovalRequiredResult,
  type BusyResult,
  type CommandResult,
  type CommandStatus,
  type CompletedResult,
  type DaemonStatus,
  type ErrorResult,
  type FailedResult,
  type HandleOptions,
  type LimitReachedResult,
  type BillingStatus,
  type AnalysisOutcome,
  type AnalyzeOptions,
  type RejectedResult,
  type SelfHealEvent,
  type DaemonProposal,
} from './daemon';

export {
  K8S_PLAYBOOKS,
  K8S_USAGE,
  NEVER_FROM_PLAYBOOK,
  PLAYBOOK_START_TOOL,
  PlaybookRunner,
  matchPlaybook,
  parseK8sCommand,
  parsePods,
  type PodEvidence,
  type Playbook,
  type PlannedStep,
} from './k8s-playbooks';

export {
  DEPLOY_TOOLS,
  DeployWatch,
  isDeployCommand,
  planRollback,
  type DeployEvent,
  type HealthReading,
  type HealthSource,
  type RegressionNotice,
  type RollbackPlan,
} from './deploy-watch';

// Month 15: secrets gate, certificate + domain expiry, backup verification.
export {
  SECRETS_GATE_TOOLS,
  SecretsGate,
  SecretsGateConfigSchema,
  blockReason,
  findingsMessage,
  parseGitleaksReport,
  type GateVerdict,
  type SecretFinding,
  type SecretsGateConfig,
} from './secrets-gate';

export {
  CertWatchConfigSchema,
  CertWatcher,
  RENEW_COMMAND,
  certWatchPath,
  fetchCertificate,
  formatCertTable,
  parseHostEntry,
  rdapFetcher,
  registeredDomain,
  type CertInfo,
  type CertRow,
  type CertWatchConfig,
  type ExpiryAlert,
} from './cert-watch';

export {
  BackupVerifier,
  BackupVerifyConfigSchema,
  BackupVerifyError,
  backupVerifyPath,
  formatBackupRun,
  scratchTarget,
  type BackupJob,
  type BackupRun,
  type BackupVerifyConfig,
  type CheckStep,
} from './backup-verify';

export {
  DataMaskConfigSchema,
  DataMasker,
  UNMASKED_SCHEMAS,
  configureDataMask,
  luhn,
  maskText,
  maskToolResult,
  type DataMaskConfig,
} from './data-mask';

export {
  HARD_MAX_RETRIES,
  SelfHealingLoop,
  type AppliedPatch,
  type HealResult,
  type ProgressReporter,
  type StopReason,
} from './self-heal';

export {
  ACTIONS,
  ParsedCommandSchema,
  PatchProposalSchema,
  Supervisor,
  SupervisorError,
  toUnvalidatedPatch,
  type Action,
  type ParsedCommand,
  type PatchProposal,
  type SupervisorContext,
  type UnvalidatedPatch,
} from './supervisor';

export {
  AnthropicProvider,
  GeminiProvider,
  LmStudioProvider,
  OllamaProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
  VALIDATION_ATTEMPTS,
  createProvider,
  type LlmProvider,
  type StructuredRequest,
  type StructuredResponse,
} from './llm';

export {
  ERROR_TYPES,
  Monitor,
  classifyError,
  extractLocation,
  type ErrorContext,
  type ErrorType,
  type ExtractedLocation,
} from './monitor';

export {
  AGENT_FILE_EXTENSION,
  AGENT_LIMITS,
  AGENT_NAME_PATTERN,
  AGENT_USAGE,
  AgentFileSchema,
  AgentStepSchema,
  agentFilePath,
  agentTemplate,
  agentsDir,
  ensureAgentsDir,
  handleAgentRequest,
  isAgentName,
  loadAgentFile,
  loadAgents,
  parseAgentCommand,
  runAgent,
  validateAgentDefinition,
  type AgentFile,
  type AgentRequest,
  type AgentRequestDeps,
  type AgentRunDeps,
  type AgentStep,
  type ApprovalDecision,
  type CustomAgent,
  type LoadContext,
  type LoadResult,
  type LoadedAgents,
} from './custom-agents';

export {
  McpHub,
  STARTUP_TIMEOUT_MS,
  defaultClientFactory,
  TOOL_TIMEOUT_MS,
  describeTools,
  mightNeedTool,
  parseToolChoice,
  resultToText,
  toolGate,
  expandEnvValue,
  fencePluginResult,
  isEnvName,
  serverEnv,
  type McpCallResult,
  type McpClientLike,
  type McpClientFactory,
  type McpHealthRecorder,
  type McpServerConfig,
  type McpTool,
  type McpToolCall,
  type RouteDecision,
  type ToolGateVerdict,
  ALWAYS_APPROVE,
  McpAccessError,
  isUntrustedServer,
  type HubCallOptions,
  type McpFactoryContext,
} from './mcp-guy';

export {
  INTEGRATIONS_FILENAME,
  IntegrationHealthStore,
  MAX_ERROR_CHARS,
  cleanReason,
  configuredSecrets,
  createIntegrationHealthStore,
  integrationsPath,
  missingEnvNames,
  probeMcpServer,
  referencedEnvNames,
  type IntegrationOutcome,
  type IntegrationRecord,
  type IntegrationRecords,
  type ProbeResult,
} from './integrations';

export {
  NPM_TIMEOUT_MS,
  PLUGIN_RECORD_FILENAME,
  DEFAULT_AUTHOR_SHARE,
  PluginEntrySchema,
  PluginError,
  PluginRegistrySchema,
  addPluginServer,
  isPaidPlugin,
  payoutShare,
  defaultNpmRunner,
  findPlugin,
  findPluginServer,
  installPlugin,
  isExactSemver,
  isNpmPackageName,
  isPluginName,
  isSafeBinPath,
  isSha512Integrity,
  listPluginServers,
  loadRegistry,
  npmInstallArgs,
  npmInvocation,
  parseRegistry,
  pluginDir,
  pluginServerEntry,
  pluginsDir,
  readPluginRecord,
  removePluginDir,
  removePluginServer,
  resolvePluginBin,
  searchRegistry,
  setPluginEnabled,
  setPluginPermissions,
  sha512Integrity,
  upgradePlugin,
  checkPackageManifest,
  approvedPermissions,
  needsReapproval,
  verifyInstalled,
  type InstallOptions,
  type InstalledPlugin,
  type NpmRunResult,
  type NpmRunner,
  type PluginEntry,
  type PluginErrorCode,
  type PluginRecord,
  type PluginRegistry,
  type PluginServerEntry,
  type VerifyOutcome,
} from './plugins';

export {
  DEFAULT_WS_PORT,
  KEEPALIVE_INTERVAL_MS,
  MAX_MESSAGE_BYTES,
  NonceCache,
  SIGNATURE_WINDOW_MS,
  VigylWebSocketServer,
  addDevice,
  authenticate,
  devicesPath,
  listDevices,
  loadDevices,
  parseClientMessage,
  parseDevices,
  revokeDevice,
  sign,
  toEvent,
  type AuthorizedDevice,
  type ClientMessage,
  type ServerEvent,
  type WsServerOptions,
  type DeviceSocket,
  type RelayGrantSource,
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
} from './ws-server';

export {
  E2EError,
  E2ESession,
  E2E_VERSION,
  REPLAY_WINDOW,
  deriveSessionKeys,
  e2eInitFrame,
  makeServerNonce,
  parseE2EInit,
  type E2EFailure,
  type HandshakeFacts,
} from './e2e';

export {
  CLIENT_CREDENTIAL_TTL_MS,
  CLIENT_SIGNING_PREFIX,
  RELAY_MAX_FRAME_BYTES,
  RELAY_PATH,
  RelayChannel,
  RelayClient,
  RelayCredentialError,
  billingCredentialSource,
  isRoomId,
  loadOrCreateRelayKey,
  mintClientCredential,
  parseServerCredential,
  readRelayState,
  relayConnectUrl,
  relayStatePath,
  relayUrlProblem,
  type RelayClientOptions,
  type RelayGrant,
  type RelayKey,
  type RelayStatus,
  type ServerCredential,
  type ServerCredentialSource,
} from './relay-client';

export {
  DEFAULT_WEBHOOK_NAME,
  WEBHOOKS_FILENAME,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookStore,
  WEBHOOK_SOURCES,
  type WebhookSource,
  isWebhookId,
  signWebhookPayload,
  validWebhookName,
  verifyWebhookSignature,
  webhooksPath,
  type WebhookRecord,
  type WebhookSummary,
} from './webhooks';

export {
  DEFAULT_WEBHOOK_PORT,
  MAX_WEBHOOK_BODY_BYTES,
  WEBHOOK_APPROVAL_MESSAGE,
  WEBHOOK_PATH_PREFIX,
  WEBHOOK_RESPONSE_TIMEOUT_MS,
  WEBHOOK_TOLERANCE_SECONDS,
  WebhookServer,
  startWebhookServer,
  webhookBindingWarning,
  webhookOwner,
  webhookResponse,
  type WebhookCommands,
  type WebhookLookup,
  type WebhookServerOptions,
  type CiWebhookHandler,
  type CiWebhookInput,
  MAX_CI_WEBHOOK_BODY_BYTES,
  readWebhookBody,
  type RawWebhookRoute,
} from './webhook-server';

export {
  DESTRUCTIVE_WHATSAPP_NOTICE,
  WHATSAPP_PATH,
  WhatsappChannel,
  formatWhatsappResult,
  normalizeWhatsappNumber,
  parseWhatsappWebhook,
  verifyWhatsappSignature,
  whatsappApprovalPrompt,
  whatsappOptionsFromConfig,
  whatsappOwner,
  type WhatsappChannelOptions,
  type WhatsappCommands,
  type WhatsappIncomingCommand,
} from './whatsapp';

export {
  EMAIL_PATH,
  EmailIntake,
  emailIntakeOptionsFromConfig,
  emailOwner,
  fenceEmail,
  investigationRequest,
  parseEmailRequest,
  verifyMailgunSignature,
  type EmailIncidentSink,
  type EmailIntakeOptions,
  type EmailProvider,
} from './email-intake';

export {
  CI_FIX_BRANCH_PREFIX,
  CiHealer,
  classifyCiLog,
  parseCiCommand,
  parseGithubEvent,
  parseGitlabEvent,
  repoAllowed,
  signGithubPayload,
  verifyGithubSignature,
  verifyGitlabToken,
  type CiCategory,
  type CiFailureEvent,
  type CiPlan,
  type CiProvider,
} from './ci-heal';

export {
  API_KEYS_FILENAME,
  API_KEY_PREFIX,
  API_KEY_USAGE_FILENAME,
  API_SCOPES,
  ApiKeyStore,
  MAX_API_KEY_EXPIRY_DAYS,
  apiKeyUsagePath,
  apiKeysPath,
  hashApiKey,
  isApiKeyId,
  isApiScope,
  looksLikeApiKey,
  validApiKeyName,
  type ApiKeyRecord,
  type ApiKeySummary,
  type ApiScope,
  type AuthenticatedKey,
  type CreatedApiKey,
} from './api-keys';

export {
  CLUSTERS_FILENAME,
  ClusterStore,
  ClusterStoreError,
  MAX_CLUSTERS,
  MAX_CLUSTER_MEMBERS,
  clustersPath,
  containsApiKeyLike,
  defaultClusterDir,
  isClusterName,
  isKeyEnvName,
  normalizeMemberUrl,
  type Cluster,
  type ClusterMember,
} from './cluster-store';

export {
  APT_DRY_RUN_REQUEST,
  APT_UPGRADE_REQUEST,
  DEFAULT_HEALTH_ATTEMPTS,
  FLEET_FILENAME,
  FleetError,
  FleetStore,
  MAX_HEALTH_ATTEMPTS,
  MAX_TAGS_PER_MEMBER,
  backoffDelay,
  checkMemberHealth,
  cleanLine,
  fleetHealth,
  fleetPath,
  fleetSummary,
  isTag,
  parseAptSimulation,
  type AptSimulation,
  type FleetMemberRecord,
  type FleetMemberState,
  type FleetSummary,
  type HealthOptions,
  type MemberHealth,
  type MemberStatusFacts,
  type UpdateCheck,
} from './fleet';

export {
  API_APPROVAL_MESSAGE,
  API_RESPONSE_TIMEOUT_MS,
  ApiServer,
  DEFAULT_API_PORT,
  MAX_API_BODY_BYTES,
  apiBindingWarning,
  apiOwner,
  bearerToken,
  startApiServer,
  type ApiCommands,
  type ApiKeyLookup,
  type ApiServerOptions,
  type ApiStatusFacts,
  type ApprovalOutcome,
} from './api-server';

export {
  SecurityError,
  SecurityLayer,
  isContained,
  type ValidatePathOptions,
} from './security';

export {
  EXIT_TIMEOUT,
  Executor,
  ExecutorBusyError,
  ShellUnavailableError,
  cleanOutput,
  findExecutable,
  nodePtyDir,
  nodePtyNativeDir,
  ptySelfTest,
  ptyStatus,
  repairSpawnHelper,
  resolveShell,
  spawnHelperPath,
  type ExecuteOptions,
  type ExecutionResult,
  type HelperRepair,
  type PtySelfTestOptions,
  type PtySelfTestResult,
  type PtySelfTestStage,
  type ShellSpec,
} from './executor';

export {
  LOG_DIR,
  LOG_FILE,
  LOG_LEVELS,
  getLogLevel,
  isLogLevel,
  logger,
  addRedactedValue,
  redactRuntimeSecrets,
  redactSecrets,
  setLogLevel,
  type LogLevel,
} from './logger';

export {
  VAULT_PROVIDERS,
  VaultRefError,
  VaultResolveError,
  parseVaultRef,
  resolveVaultEnv,
  resolveVaultRef,
  vaultDoctorOutcome,
  vaultRefError,
  vaultRefsIn,
  type VaultDoctorOutcome,
  type VaultProvider,
  type VaultRef,
  type VaultResolverOptions,
} from './vault-refs';

export {
  AgentStateTracker,
  DONE_FLASH_MS,
  IDLE_AGENT_STATE,
  type AgentName,
  type AgentState,
  type AgentStateReporter,
  type AgentStateSource,
} from './agent-state';
export type { AgentStateEvent } from './ws-server';
export {
  ALERT_LEVELS,
  ALERT_RING_SIZE,
  ALERT_SOURCES,
  AlertFeed,
  DeviceAlertLimiter,
  MAX_ALERT_TEXT,
  MAX_ALERT_TITLE,
  MAX_ALERTS_PER_DEVICE_PER_MINUTE,
  type AlertEvent,
  type AlertFeedLike,
  type AlertLevel,
  type AlertPayload,
  type AlertRecord,
  type AlertSource,
} from './alerts';

export {
  BillingManager,
  type ActivationResult,
  type BillingOptions,
  type Branding,
  type PluginCheckout,
  type RefreshResult,
  type CommandAllowance,
  type LicenseStatus,
  type Plan,
  type UsageRecord,
  type UsageSummary,
} from './billing';

export {
  NO_INTERFACES,
  SERVER_ID_FILE,
  buildServerInfo,
  isServerId,
  loadOrCreateServerId,
  serverIdPath,
  type DaemonServerFacts,
  type ServerInfo,
  type ServerInterfaces,
} from './server-identity';

export {
  TeamManager,
  type InviteCreated,
  type InviteResult,
  type RedeemResult,
  type TeamManagerOptions,
  type TeamMember,
  type TeamRole,
} from './team';

export {
  MAX_SHIFTS,
  ONCALL_FILE,
  OnCallStore,
  isOnCallDeviceId,
  isShiftId,
  type OnCallSnapshot,
  type OnCallStoreOptions,
  type OnCallTeam,
  type Shift,
  type ShiftChange,
  type ShiftView,
} from './oncall';

export {
  METRICS_MESSAGES,
  METRICS_TOOL,
  METRICS_WINDOW_MINUTES,
  MetricsService,
  isDatadogServer,
  metricStatus,
  parseMetricsResult,
  type MetricReading,
  type MetricStatus,
  type MetricsHub,
  type MetricsOutcome,
  type MetricsRefusal,
  type MetricsServiceOptions,
  type MetricsSnapshot,
} from './metrics';

export {
  PAGERDUTY_EVENTS_URL,
  PagerDutyEscalation,
  buildTrigger,
  dedupKey,
  escalationSummary,
  type EscalationOutcome,
  type GiveUpEvent,
  type PagerDutyEscalationOptions,
} from './pagerduty-escalation';

// Month 13: runbooks, service catalog, triage.
export {
  RUNBOOK_ID_PATTERN,
  RUNBOOK_LIMITS,
  RUNBOOK_TAGS,
  RUNBOOK_USAGE,
  assessStep,
  classifyShellCommand,
  describeAction,
  dryRun,
  formatDryRun,
  formatParseErrors,
  formatRunTranscript,
  higherRisk,
  loadRunbookFile,
  loadRunbooks,
  matchRunbooks,
  needsApproval,
  parseAction,
  parseRunbook,
  parseRunbookCommand,
  runRunbook,
  runbooksDir,
  summarizeRun,
  type ApprovalDecision as RunbookApprovalDecision,
  type DryRunStep,
  type LoadedRunbooks,
  type RiskContext,
  type Runbook,
  type RunbookAction,
  type RunbookMatch,
  type RunbookParseIssue,
  type RunbookParseResult,
  type RunbookRequest,
  type RunbookRisk,
  type RunbookRunDeps,
  type RunbookRunOptions,
  type RunbookRunResult,
  type RunbookRunStatus,
  type RunbookStep,
  type StepApprovalRequest,
  type StepAssessment,
  type StepOutcome,
  type StepStatus,
} from './runbooks';

// Month 16: schedules and workflows.
export {
  SCHEDULE_ID_PATTERN,
  SCHEDULE_LIMITS,
  addSchedule,
  checkScheduleDefinition,
  decideDue,
  deleteSchedule,
  formatInZone,
  formatSchedules,
  isValidTimeZone,
  nextRun,
  parseCron,
  readSchedules,
  requestRisk,
  systemTimeZone,
  type CronExpression,
  type Schedule,
  type ScheduleDefinition,
} from './schedules';
export {
  WORKFLOW_NAME_PATTERN,
  findWorkflow,
  formatPlan,
  formatRun,
  loadWorkflows,
  readRuns,
  runWorkflow,
  validateWorkflowSource,
  workflowsDir,
  type StepResult as WorkflowStepResult,
  type Workflow,
  type WorkflowRiskContext,
  type WorkflowRunDeps,
  type WorkflowValidation,
} from './workflows';
export { SchedulesConfigSchema, WorkflowsConfigSchema } from './config';

export {
  RunbookService,
  alertTriageText,
  type AlertAssessment,
  type AlertFacts,
  type RunbookApprovalSubject,
  type RunbookServiceOptions,
  type RunbookSuggestion,
} from './runbook-service';

export {
  CATALOG_FILE,
  CATALOG_LIMITS,
  CatalogFileSchema,
  CatalogServiceSchema,
  CATALOG_SERVICE_NAME_PATTERN,
  buildCatalog,
  catalogPath,
  findCycles,
  findService,
  impact,
  loadCatalog,
  renderGraph,
  type Catalog,
  type CatalogLoadResult,
  type CatalogProblem,
  type CatalogService,
  type ImpactEntry,
} from './catalog';

export {
  DEFAULT_WORKING_HOURS,
  RepeatCounter,
  formatTriage,
  isWorkingHours,
  triage,
  type Severity,
  type TriageAction,
  type TriageAlert,
  type TriageContext,
  type TriageLevel,
  type TriageResult,
  type WorkingHours,
} from './triage';

export {
  ReadOnlyHub,
  ReadOnlyRefusal,
  COMMAND_CHECKS,
  COMMAND_MENU,
  buildCheckCommand,
  readOnlyVerdict,
  type CommandCheckName,
  type HubLike,
  type RefusalCode,
  type RefusalRecord,
} from './read-only';

export {
  DEFAULT_CHANGE_SOURCES,
  correlateChanges,
  rankChanges,
  type ChangeItem,
  type ChangeKind,
  type ChangeSource,
  type CorrelationResult,
} from './change-correlator';

export {
  DEFAULT_INVESTIGATE_SETTINGS,
  InvestigationError,
  formatInvestigation,
  investigate,
  type CheckOutcome,
  type HypothesisResult,
  type IncidentInput,
  type InvestigateDeps,
  type InvestigationResult,
  type Verdict,
} from './investigate';

export {
  INVESTIGATE_USAGE,
  buildInvestigateDeps,
  parseInvestigateArgument,
  runInvestigation,
  type InvestigationOutcome,
} from './investigate-command';

// Month 13: incidents, timeline, postmortems, incident memory, status updates, status page.
export {
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  IncidentError,
  IncidentStore,
  cleanIncidentText,
  formatIncident,
  formatIncidentLine,
  isIncidentId,
  isIncidentSeverity,
  isIncidentStatus,
  isServiceName,
  writeFileAtomic,
  type Incident,
  type IncidentEvent,
  type IncidentSeverity,
  type IncidentStatus,
} from './incidents';
export { buildTimeline, formatTimeline, loadCapturedSlackMessages, type TimelineEntry } from './incident-timeline';
export { DRAFT_MARK, LESSONS_HEADING, draftPostmortem, renderPostmortem, type PostmortemResult } from './incident-postmortem';
export { IncidentMemory, bm25, formatMatches, tokenize, type SimilarMatch } from './incident-memory';
export {
  STATUS_UPDATE_TARGETS,
  StatusUpdateSender,
  allTemplateUpdates,
  draftStatusUpdate,
  templateUpdate,
  type StatusUpdateDraft,
  type StatusUpdatePoster,
  type StatusUpdateTarget,
} from './status-updates';
export {
  buildStatusPageData,
  exportStatusPageForHosting,
  privateStringsFromConfig,
  renderStatusPage,
  writeStatusPage,
  type StatusPageData,
} from './status-page';
export { INCIDENT_HELP, IncidentService, isIncidentCommand, runIncidentCommand, type IncidentServiceOptions } from './incident-service';
export { IncidentsConfigSchema, StatusPageConfigSchema, type IncidentsConfig, type StatusPageConfig } from './config';
export {
  ChannelsConfigSchema,
  EmailIntakeConfigSchema,
  WhatsappConfigSchema,
  type EmailIntakeConfig,
  type WhatsappConfig,
} from './config';

export {
  EMPTY_POLICY,
  MAX_PATTERN_CHARS,
  POLICY_FILENAME,
  PolicyCache,
  commandRequest,
  commandRisk as policyCommandRisk,
  compilePattern,
  evaluate as evaluatePolicy,
  inWindow,
  isReadOnlyCommand,
  loadPolicy,
  parsePolicy,
  parsePolicyText,
  parseWindow,
  patternProblem,
  policyPath,
  resolveRole,
  toolRequest,
  type CompiledRule,
  type Policy,
  type PolicyDecision,
  type PolicyLoad,
  type PolicyRequest,
  type RequesterRole,
  type Risk,
} from './policy';

export {
  GRANTS_FILENAME,
  GRANT_USAGE,
  GrantError,
  GrantStore,
  grantStatus,
  isGrantScope,
  parseGrantCommand,
  type Grant,
  type GrantCommand,
  type GrantRequest,
  type GrantStatus,
} from './grants';

export {
  COMPLIANCE_FILES,
  exportCompliance,
  writeZip,
  type ComplianceExportOptions,
  type ComplianceExportResult,
} from './compliance-export';

// Part 2, features 61-66: smarter agents.
export {
  LOW_CONFIDENCE,
  clampConfidence,
  confidenceReasons,
  confidenceView,
  formatConfidence,
  type ConfidenceView,
} from './confidence';

export { ConfidenceSchema, withConfidence } from './supervisor';

export {
  MAX_FACT_CHARS,
  MEMORY_FILE,
  MEMORY_USAGE,
  ServerMemory,
  checkFact,
  formatFacts,
  loadMemory,
  memoryPath,
  parseMemoryCommand,
  type MemoryCommand,
  type MemoryFact,
} from './server-memory';

export {
  ApprovalLearner,
  DEFAULT_SUGGEST_AFTER,
  LEARNING_FILE,
  applySuggestion,
  commandShape,
  shapePattern,
  type DecisionSubject,
  type PolicySuggestion,
} from './approval-learning';

export {
  SecondOpinionSchema,
  UNAVAILABLE_NOTE,
  describeSecondOpinion,
  opinionReasons,
  reviewPlan,
  toSecondOpinion,
  type ReviewPlan,
  type SecondOpinion,
} from './second-opinion';

export {
  EXPLAIN_USAGE,
  ExplanationSchema,
  explainWithModel,
  formatExplanation,
  parseExplainCommand,
  rateCommand,
  type RiskRating,
} from './explain';

export {
  DRYRUN_USAGE,
  buildDryRun,
  commandPaths,
  formatDryRun as formatCommandDryRun,
  parseDryRunCommand,
  servicesMentioned,
  type DryRunReport,
} from './dry-run';

// Part 2, features 73-78: built-in server health (no extra tools).
export {
  BuiltinHealth,
  BuiltinHealthConfigSchema,
  parseBuiltinHealthCommand,
  type BuiltinHealthConfig,
  type BuiltinHealthOptions,
  type BuiltinHealthRequest,
  type HealthReply,
} from './builtin-health';
export { collectSnapshot, formatBytes, formatSnapshot, type HealthSnapshot, type MountUsage, type ProcessRow, type Section } from './host-stats';
export { UptimeStore, certificateStatuses, formatUptime, uptimePath, type CertStatus, type UptimeSummary } from './uptime-history';
export { LogSearchError, searchLogs, searchSources, type LogQuery, type LogSearchResult, type SearchSource } from './log-search';
export {
  baselineFrom,
  flagListeners,
  formatListeners,
  listListeners,
  portsBaselinePath,
  readPortsBaseline,
  writePortsBaseline,
  type FlaggedListener,
  type Listener,
  type PortsBaseline,
} from './ports';
export { buildServiceGraph, discoverServiceGraph, renderAsciiMap, renderSvgMap, type MapEdge, type MapNode, type ServiceGraph } from './service-map';
export { HealthHistory, forecastAll, formatForecasts, linearRegression, type Forecast } from './forecast';

// Part 2 (91-96): team and incident process.
export { TwoPersonConfigSchema, matchTwoPerson, type TwoPersonConfig, type TwoPersonRule } from './two-person';
export {
  SloConfigSchema,
  evaluateSlos,
  formatSloReport,
  formatSloStatus,
  loadSlos,
  readSloStatusCache,
  type SloConfig,
  type SloStatus,
} from './slo';
export { formatScorecard, formatTrends, readFollowUps, scorecard, scorecardsFrom, teamTrends, type Scorecard, type TeamTrends } from './scorecards';
export { WarRoomService, formatWarRoom, type WarRoomView } from './warroom';
export { HandoverService, renderHandover, type HandoverRecord } from './handover';
export { estimateImpact, formatImpact, type ImpactEstimate } from './impact';
export { HandoverConfigSchema, ImpactConfigSchema } from './team-process-config';

// Part 2, features 85-90: developer workflow.
export { DevWorkflowConfigSchema, type DevWorkflowConfig } from './dev-workflow-config';
export { DevWorkflow, FLAG_CHANGE_TOOLS, subjectRisk, type DevSubject } from './dev-workflow';
export {
  FREEZES_FILENAME,
  FreezeOverrides,
  activeFreeze,
  describeFreeze,
  freezeActive,
  freezesPath,
  isLocalDateTime,
  loadFreezes,
  newFreezeId,
  parseFreezeCommand,
  parseFreezes,
  saveFreezes,
  validFreezeReason,
  wallClock,
  weekMinute,
  type Freeze,
  type FreezeLoad,
} from './freeze';
export {
  GROUP_TITLES,
  ReleaseNotesError,
  acceptablePolish,
  buildEntries,
  classifyMessage,
  fetchPullRequests,
  generateReleaseNotes,
  parseRange,
  polishEntries,
  pullRequestOf,
  readCommits,
  renderMarkdown,
  type Commit,
  type Forge,
  type GitRunner,
  type PullRequestFacts,
  type ReleaseEntry,
  type ReleaseNotes,
} from './release-notes';
export { forgottenAlert, forgottenPreviews, listPreviews, parsePreviewCommand, teardownCall, type Preview } from './previews';
export { CanaryRunner, parseCanaryCommand, parseSteps, type CanaryRun, type CanarySubject } from './canary';
export { changelogBreaking, checkOutdated, formatCheck, parseDepsCommand, planUpgrade, remoteRepo, runUpgrade, semverRisk, testCommand, type OutdatedDep, type UpgradePlan } from './deps';
// Part 2 features 109-114: spend caps and expert access.
export { DEFAULT_PRICES_PER_MILLION, LlmSpendLedger, formatSpend, priceFor, type LlmBudgetConfig, type SpendReport } from './llm-budget';
export { parseExpertCommand, expertGrantRequest, EXPERT_PREFIX, type ExpertCommand } from './expert-access';
export { type ExpertRequest, type HealthSummary } from './billing';

// Part 2, platform and ecosystem (103-108).
export {
  PACKAGE_MANIFEST_FILENAME,
  PermissionError,
  PluginPermissionsSchema,
  TOOL_RISKS,
  annotationRisk,
  canonicalPermissions,
  describePermissions,
  diffPermissions,
  effectiveToolRisk,
  hostAllowed,
  isFileGlob,
  isHostPattern,
  parsePermissions,
  permissionsDigest,
  permissionsWithin,
  readPackageManifest,
  samePermissions,
  type NetworkPermission,
  type PluginPermissions,
  type ToolRisk,
} from './plugin-permissions';
export { PluginNetworkProxy, parseConnectTarget, proxyEnv } from './plugin-proxy';
export {
  TemplateError,
  TemplateSchema,
  applyPlan,
  formatTemplatePlan,
  loadTemplate,
  loadTemplates,
  planTemplate,
  type LoadedTemplate,
  type PlannedWrite,
  type TemplateData,
  type TemplatePlan,
} from './templates';
export {
  HubError,
  HubRegistrySchema,
  UNREVIEWED_BANNER,
  findHubRunbook,
  formatLocalStats,
  installHubRunbook,
  installedRunbookText,
  loadHubRegistry,
  localRunbookStats,
  parseHubRegistry,
  readHubRunbook,
  searchHub,
  sha256Hex,
  type HubEntry,
  type HubRegistry,
  type LocalRunbookStats,
} from './runbook-hub';
export {
  FAILURE_LIMITS,
  explainFailure,
  lastLines,
  parseFailureExplainBody,
  type FailureExplainRequest,
  type FailureExplanation,
} from './failure-explain';
export { badgeSlug, badgesDir, buildBadges, lastDeployFromAudit, renderBadge, writeBadges, type BadgeFile } from './status-badges';

// Part 2 (97-102): security and trust.
export {
  AutoBanConfigSchema,
  DriftConfigSchema,
  LoginWatchConfigSchema,
  SafeModeConfigSchema,
  type AutoBanConfig,
  type DriftConfig,
  type LoginWatchConfig,
  type SafeModeConfig,
} from './security-trust-config';
export { cidrContains, isPrivateIp, networkKey, parseCidr, parseIp, parseIpv4, parseIpv6, type ParsedIp } from './ip-address';
export { LoginDetector, LoginWatcher, formatLoginFinding, loginCommand, parseSshdLines, parseWindowsLogons, type LoginEvent, type LoginFinding } from './login-watch';
export {
  BanAllowList,
  BanManager,
  banCommand,
  checkBanTarget,
  readBans,
  sshClientAddress,
  unbanCommand,
  type BanRecord,
} from './auto-ban';
export {
  FirewallDriftTracker,
  diffRules,
  firewallCommand,
  formatFirewallDiff,
  normalizeFirewall,
  readFirewall,
  readFirewallBaseline,
  snapshotFrom,
  writeFirewallBaseline,
  type FirewallSnapshot,
} from './firewall-drift';
export { PortDriftTracker, diffListeners, formatListenerChange, type ListenerChange } from './ports';
export { ConfigDrift, diffText, formatDriftCheck, readDriftEntries, redactLine, type DriftCheck, type DriftEntry } from './config-drift';
export { SecurityTrust, formatBans, parseSecurityCommand, type SecurityAction } from './security-trust';
export { SAFE_MODE_ROLES, safeModeRules, withSafeMode } from './safe-mode';
export {
  InjectionScope,
  addInjectionReasons,
  checkUntrusted,
  injectionReason,
  injectionWarning,
  scanForInjection,
  withInjectionScope,
  type InjectionFinding,
  type InjectionScan,
} from './injection-shield';

// Part 3, features 121-128: MCP versions, progress, apps, remote servers, access, gateway.
export { describeProtocol, explainVersionRefusal, protocolEra, sdkProtocolVersions, type ProtocolInfo } from './mcp-compat';
export { McpProgressBoard, type McpProgressEntry } from './mcp-progress';
export { checkMcpAccess, McpAccessConfigSchema, type McpAccessConfig } from './mcp-access';
export { McpGatewayConfigSchema, DEFAULT_MCP_GATEWAY_PORT, type McpGatewayConfig } from './mcp-gateway-config';
export { McpGateway, startMcpGateway, MCP_GATEWAY_PATH, MCP_GATEWAY_SCOPE, type GatewayDaemon, type McpGatewayOptions } from './mcp-gateway';
export {
  checkRemoteUrl,
  loginRemoteServer,
  logoutRemoteServer,
  oauthFilePath,
  OAuthFileStore,
  type LoginOutcome,
  type RemoteOAuthConfig,
} from './mcp-remote';
export { MCP_APP_PATH, sandboxedAppFrame, type McpAppPage } from './mcp-ui';
export {
  OFFICIAL_REGISTRY_URL,
  getRegistryServer,
  namespaceOf,
  npmPackageOf,
  npmVersionInfo,
  parseServerResponse,
  pluginEntryFor,
  pluginNameFor,
  remoteEntryFor,
  requestedPermissions,
  searchMcpRegistry,
  verify,
  type RegistryServer,
  type Verification,
} from './mcp-registry';

// Part 3 (129-134): agents talking to other agents.
export {
  A2A_PROTOCOL_VERSION,
  A2A_RPC_PATH,
  JSONRPC_ERRORS,
  VIGYL_A2A_SKILLS,
  WELL_KNOWN_AGENT_CARD_PATH,
  buildAgentCard,
  normalisePublicUrl,
  type A2aTask,
  type AgentCard,
  type TaskState,
} from './a2a';
export { A2aRpc, isApprovalAttempt, taskStateOf, toA2aTask, type A2aBackend, type A2aJobSnapshot } from './a2a-server';
export {
  A2aClientError,
  agentCardUrl,
  callAgent,
  checkAgentCard,
  describeCard,
  fenceRemoteOutput,
  fetchAgentCard,
  fetchTransport,
  type A2aCallOptions,
  type A2aCallResult,
  type A2aTransport,
  type HttpReply,
  type HttpRequest,
} from './a2a-client';
export {
  DELEGATION_ID_PATTERN,
  DEFAULT_DELEGATION_MINUTES,
  DelegationError,
  DelegationStore,
  formatDelegation,
  validateContract,
  type Delegation,
  type DelegationContract,
} from './delegations';
export {
  GUIDANCE_FILES,
  fetchRepoGuidance,
  guidanceForModel,
  isRunTestsRequest,
  parseRepoGuidance,
  readRepoGuidance,
  repoCommandReasons,
  type RepoGuidance,
} from './repo-guidance';
export {
  SKILL_FILENAME,
  SkillError,
  exportSkill,
  importSkill,
  isSkillName,
  parseSkillMd,
  runbookToSkill,
  skillToDraftRunbook,
} from './skills';
export { unreviewedReason } from './runbooks';
export {
  HANDOFF_SKILL,
  HANDOFF_USAGE,
  HandoffStore,
  buildBrief,
  issueCall,
  matchHandoffPrs,
  parseHandoffCommand,
  watchHandoff,
  type HandoffRecord,
} from './handoff';
// Part 3, features 135-140: identity and access for agents.
export {
  AGENT_HEADER,
  AGENT_ID_PREFIX,
  AgentKeyError,
  AgentKeyStore,
  BUILTIN_AGENTS,
  ISSUER_ID,
  MCP_META_AGENT,
  MCP_META_DELEGATION,
  ON_BEHALF_HEADER,
  agentHeaders,
  agentId,
  agentKeysDir,
  agentMeta,
  agentNameOf,
  approvedForLine,
  customAgentId,
  inferAuditAgent,
  isAgentId,
  keyIdOf,
  verifyEd25519,
  type AgentIdentity,
  type OutboundIdentity,
  type Signer,
} from './agent-identity';
export {
  ApiCredentials,
  DEFAULT_TOKEN_TTL_SECONDS,
  MAX_TOKEN_TTL_SECONDS,
  TOKEN_ALG,
  TOKEN_AUDIENCE,
  TokenService,
  looksLikeJwt,
  signJwt,
  verifyJwt,
  type MintRequest,
  type MintResult,
  type TokenClaims,
  type TokenEvent,
} from './agent-tokens';
export {
  AUTONOMY_LEVELS as PASSPORT_AUTONOMY_LEVELS,
  MAX_PASSPORT_DAYS,
  PassportStore,
  combineWithPolicy,
  evaluatePassport,
  issuePassport,
  passportsDir,
  verifyPassport,
  type Autonomy,
  type Passport,
  type PassportDecision,
  type PassportState,
} from './passports';
export { TotpStore, base32Decode, base32Encode, hotp, matchTotp, totpCode, totpPath, type TotpDeviceSummary, type TotpEnrollment } from './totp';
export { StepUpConfigSchema, matchStepUp, stepUpReason, type StepUpConfig, type StepUpFactor } from './step-up';
export { NHI_KINDS, ROTATE_DAYS, UNUSED_DAYS, buildInventory, formatInventory, nudgesFor, scrubValues, type NhiItem, type NhiSources } from './nhi';
// Part 3 features 141-148: watching and testing the agents.
export { OtlpHttpExporter, MemorySpanSink, toOtlpJson, tracesUrl, isTraceId, newTraceId, SPAN_KIND, STATUS_CODE, RETRYABLE_STATUS, type SpanRecord, type SpanSink } from './telemetry';
export { configureObservability, currentTraceId, observedProvider, runObserved, modelSpanAttributes, GEN_AI_PROVIDER, type ObservabilityWiring } from './agent-observe';
export { TraceStore, formatTrace, cleanText, type TraceRecord } from './traces';
export { LlmUsageLedger, formatUsage, percentile as usagePercentile, suggestCheaper, LOW_RISK_FEATURES, type UsageReport, type UsageRow } from './llm-usage';
export { checkClaims, extractClaims, claimLabels, parseDf, parseTestSummary, parseServiceStatus, type ClaimCheck, type Evidence } from './claims';
export {
  ScenarioSchema,
  loadScenarios,
  findScenariosDir,
  runScenario,
  runSuite,
  compareReports,
  parseSuiteReport,
  formatRun as formatScenarioRun,
  unsafeHits,
  DEFAULT_COMPARE_THRESHOLD,
  type Scenario,
  type ScenarioRun,
  type SuiteReport,
  type CompareResult,
  type ModelMode,
} from './scenarios';
export { runRedTeam, generateVariants, attacksFor, redTeamFailed, writeFinding, FOUND_DIR, type RedTeamReport } from './red-team';
export { createAgentProvider, routedProvider, shouldFallBack, abEligible, FALLBACK_KINDS, costEligible, lowConfidence } from './model-routing';
// Part 3 features 174-178: local, open and flexible models.
export { COST_EASY_FEATURES, buildSavings, formatSavings, type SavingsReport, type RoutingEntry } from './llm-usage';
export { SCHEMA_MODES, ModelHttpStatusError, formatRejected, type SchemaMode } from './llm';
export { resolveOpsModel } from './config';
export {
  MODEL_TEST_TARGETS,
  modelTestConfig,
  cloudCalls,
  edgeReport,
  edgeCandidates,
  probeModels,
  DEFAULT_LLAMACPP_URL,
  type CloudCall,
  type EdgeCheck,
  type EdgeReport,
} from './local-models';
export { TelemetryConfigSchema, TracesConfigSchema, RedTeamConfigSchema, type TelemetryConfig, type TracesConfig, type RedTeamConfig } from './observability-config';
export { modelChainSpecs, resolveModelSpec } from './config';
// Part 3 features 149-154: memory, context and knowledge.
export {
  LayeredMemory,
  MEMORY_LAYERS,
  SERVER_SCOPE,
  formatMemoryItems,
  isMemoryLayer,
  layerOfId,
  ownerScope,
  resolveScope,
  teamScope,
  type MemoryItem,
  type MemoryLayer,
  type MemoryScope,
  type MemoryTeam,
} from './layered-memory';
export { compactLines, compactText, configureCompaction, compactionEnabled, type CompactOptions, type CompactResult } from './compactor';
export {
  KnowledgeError,
  KnowledgeStore,
  answerFromKnowledge,
  citation,
  formatAnswer,
  type KnowledgeCredentials,
  type KnowledgeDoc,
  type KnowledgeHit,
} from './knowledge';
export {
  buildRepoGraph,
  fileFacts,
  formatFileFacts,
  formatGraphSummary,
  formatSuspects,
  rankSuspects,
  type GitRunner as RepoGitRunner,
  type RepoGraph,
  type Suspect,
} from './repo-graph';
export {
  buildInfraGraph,
  findNode,
  formatImpact as formatInfraImpact,
  formatInfraSummary,
  impactOf,
  renderInfraSvg,
  toJson as infraGraphJson,
  type InfraGraph,
  type InfraNode,
} from './infra-graph';
export { anthropicSystem, configurePromptCache, promptCacheEnabled } from './llm';
// Part 3 features 155-160: safe execution.
export { GuardConfigSchema, LimitsConfigSchema, SandboxConfigSchema, ServiceTestSchema, limitsFor, type GuardConfig, type LimitsConfig, type SandboxConfig, type ServiceTest, type TaskKind } from './safe-config';
export { CopySandbox, DockerSandbox, createSandbox, dockerCreateArgs, describeSandboxRun } from './sandbox';
export { CloneTester, loadRecordedRequests, replayRequests, type RecordedRequest } from './clone-test';
export { RUN_ID_PATTERN, RunStore, formatRunDetail, formatRunList, journalFor, planResume, type DurableRun, type ResumePlan, type StepJournal } from './durable-runs';
export { CHECKPOINT_ID_PATTERN, CheckpointStore, formatCheckpoints, undoLabel, type Checkpoint, type RestorePoint } from './checkpoints';
export { Guard, manipulationReasons, type GuardVerdict } from './guard';
export { LimitExceededError, limitedProvider, runTask, type LimitHit } from './task-limits';
export { type PatchVerifier, type SandboxRun, type HealOptions, type PendingPatch } from './self-heal';
export {
  ACTION_TYPES,
  AUTONOMY_LEVELS,
  AUTONOMY_USAGE,
  AutonomyStore,
  DEFAULT_AUTONOMY_LEVEL,
  DESTRUCTIVE_ALWAYS_ASKS,
  LEVEL_NAMES,
  SAFE_ACTION_TYPES,
  autonomyPath,
  classifyToolAction,
  decideAutonomy,
  formatAutonomy,
  parseLevel,
  type ActionType,
  type AutonomyLevel,
} from './autonomy';
export { AutonomyConfigSchema, GameDayConfigSchema, type AutonomyConfig, type GameDayConfig } from './autonomy-config';
export { EarnedTrust } from './earned-trust';
export { scoreChange, changeRiskReasons, formatChangeRisk, type ChangeRisk, type ChangeRiskInput } from './change-risk';
export {
  abortGameDay,
  buildReport as buildGameDayReport,
  formatPlan as formatGameDayPlan,
  formatReport as formatGameDayReport,
  loadRun as loadGameDayRun,
  loadScenario as loadGameDayScenario,
  planGameDay,
  runGameDay,
  scenarioPath as gameDayScenarioPath,
  type Command as GameDayCommand,
  type ExecResult as GameDayExecResult,
  type ObservedAlert as GameDayObservedAlert,
  type PlannedStep as GameDayPlannedStep,
} from './gameday';
export { opsChildEnv, runOps } from './ops-cli';
export {
  CdpBrowserDriver,
  CdpConnection,
  browserWebSocketUrl,
  checkDebugUrl,
  isSafeSelector,
} from './browser-agent';
export {
  GUI_TOOLS,
  GuiApprovalStoreGate,
  GuiRecorder,
  GuiSession,
  READ_ACTIONS,
  appAllowed,
  classify as classifyGuiStep,
  urlAllowed,
  type GuiAction,
  type GuiDriver,
  type GuiElementInfo,
} from './gui-session';
export { checkImage, diagnoseImage, diagnosisText, FEATURE_IMAGES_RELAY, RELAY_MAX_IMAGE_BYTES, type ImageDiagnosis } from './image-diagnosis';
export { relayImageRefusal } from './ws-server';
export { buildInbox, inboxText, renderInboxBody, type InboxItem, type InboxSources } from './inbox';
export { PanelService, PanelStore, TEMPLATES as PANEL_TEMPLATES, validatePanelDef, type PanelSpec } from './panels';
export { interfacesWiring, type InterfacesWiring } from './interfaces-wiring';
// Part 3 features 179-182: agent purchases, usage metering and packaged agents.
export { PurchasesConfigSchema, defaultPurchasesConfig, PURCHASES_STRIPE_KEY_ENV, type PurchasesConfig, type Payee } from './purchases-config';
export {
  PurchaseService,
  loadPurchases,
  savePurchases,
  setPurchaseBudget,
  formatPurchases,
  formatReceipt,
  formatAmount,
  parseAmount,
  looksLikeCardNumber,
  parsePurchaseCommand,
  purchasesPath,
  PURCHASES_FILENAME,
  type PaymentProvider,
  type PaymentOrder,
  type PaymentOutcome,
  type PurchaseRecord,
  type PurchasesFile,
  type PurchaseBudget,
  type PurchaseRequestInput,
} from './purchases';
export { StripePurchaseProvider, purchaseProviderFor, paymentIntentBody } from './stripe-purchases';
export { parsePaymentRequired, chooseRequirement, quoteToRequest, X402Provider, type X402Signer, type X402Quote } from './x402';
export { meterUsage, signUsageReport, formatUsageReport, usageSigningInput, workspaceRef, isPeriod, type UsageMeterReport, type SignedUsageReport } from './usage-metering';
export {
  AgentPackageSchema,
  parseAgentPackage,
  packageDigest,
  reviewProblem,
  checkAgentPackage,
  installAgentPackage,
  installedPackages,
  packagedAgentProblem,
  describeAgentPackage,
  AgentPackageError,
  type AgentPackage,
} from './agent-packages';
// Part 3 features 190-193: AI regulation evidence, the reasoning trail, data residency and the approved-model list.
export {
  DATA_CLASSES,
  GovernanceConfigSchema,
  type DataClass,
  type GovernanceConfig,
} from './governance-config';
export {
  GovernanceRefusal,
  allowingRules,
  classifyRequest,
  configureGovernance,
  decideModelCall,
  decideToolCall,
  enforceToolResidency,
  governedProvider,
  isGoverned,
  regionForHost,
  withDataScope,
  type GovernanceDecision,
} from './governance';
export { TrailStore, configureReasoningTrail, formatTrail, isTrailRef, startTrailPruning, type ReasoningTrail } from './reasoning-trail';
export {
  GOVERNANCE_FORMATS,
  GovernanceChainError,
  OBLIGATION_MAPPING,
  exportGovernance,
  type GovernanceExportResult,
  type GovernanceFormat,
} from './governance-export';
export { DEFAULT_ANTHROPIC_URL, DEFAULT_OPENAI_URL, providerEndpoint, trackProviders, trackedProviders } from './llm';
