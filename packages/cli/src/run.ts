/**
 * Foreground daemon process.
 *
 * `vigyl start` re-executes the CLI with `run` in a detached child, so this is
 * the single place the daemon is actually constructed — foreground and
 * background differ only in who owns the terminal.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  type ApiServer,
  AuditLog,
  ConfigError,
  IncidentStore,
  computeAnalytics,
  ownerLabel,
  EmailIntake,
  EmailIntakeConfigSchema,
  type DashboardServer,
  DiscordChannel,
  TEAMS_MESSAGES_PATH,
  GOOGLE_CHAT_PATH, googleChatFromEnv,
  TeamsChannel,
  OnCallStore,
  RelayClient,
  SlackChannel,
  SlackInterface,
  TeamManager,
  VigylDaemon,
  VigylWebSocketServer,
  WhatsappChannel,
  WhatsappConfigSchema,
  WebhookStore,
  type WebhookServer,
  type RawWebhookRoute,
  billingCredentialSource,
  discordOptionsFromConfig,
  emailIntakeOptionsFromConfig,
  interfacesWiring,
  investigationRequest,
  listDevices,
  loadOrCreateRelayKey,
  loadOrCreateServerId,
  loadConfig,
  logger,
  LlmUsageLedger,
  meterUsage,
  redactSecrets,
  selfHealNotice,
  setupDashboardSaml,
  setupTelegram,
  slackOptionsFromConfig,
  startApiServer,
  audit,
  AgentKeyStore,
  ApiCredentials,
  ApiKeyStore,
  TokenService,
  startDashboard,
  startMcpGateway,
  type McpGateway,
  VERSION as DAEMON_VERSION,
  audit as auditEvent,
  buildAgentCard,
  normalisePublicUrl,
  startWebhookServer,
  teamsOptionsFromConfig,
  whatsappOptionsFromConfig,
} from '@vigylx/daemon';
import { removePidFile, writePidRecord } from './service';
import { cliSpawner, startRedTeamSchedule } from './red-team-schedule';
import { configuredModels } from './commands/observe';

export async function runForeground(cwd: string = process.cwd()): Promise<number> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(chalk.red(`\n${err instanceof ConfigError ? err.message : String(err)}\n`));
    return 1;
  }

  const daemon = new VigylDaemon(config);
  // Read by the Telegram setup when polling stops: the WebSocket server is
  // declared further down and may fail to bind.
  let ws: VigylWebSocketServer | undefined;

  await daemon.start();
  // Part 3 feature 147: red_team.enabled runs the red-team scenarios on a schedule, in a child process.
  const stopRedTeam = startRedTeamSchedule(config, cliSpawner(process.argv[1] ?? '', cwd));
  // Telegram is optional (channels/telegram-setup.ts): with no bot token no bot
  // is built and nothing polls. With one, it is registered in the daemon's
  // channel registry as before. If polling stops, the process exits only when
  // the app's WebSocket server is not up (nothing else would reach it);
  // otherwise it logs, alerts the app and retries with backoff.
  const telegram = await setupTelegram(config, daemon, {
    appInterface: () => ws !== undefined,
    exit: (reason) => {
      const nl = String.fromCharCode(10);
      console.error(chalk.red(nl + '✗ Telegram polling stopped: ' + reason));
      console.error(chalk.gray('  The daemon cannot be reached (no app WebSocket server). Exiting.' + nl));
      removePidFile(cwd);
      process.exit(1);
    },
  });
  // Approvals made for something with no chat of its own (CI webhooks, API
  // keys, proposals) go to the owner's private chats, and to the owner's paired
  // app devices: both are delegates. A chat may approve only `write` requests,
  // so a destructive one is also pushed to the app, which approves it. With
  // Telegram off there are no chats: the app devices are the only delegates.
  const ownerApprovers = (): Array<{ owner: number | string; stillAllowed?: () => boolean }> => [
    ...telegram.approverChatIds().map((owner) => ({ owner })),
    ...daemon.appApprovers(),
  ];
  const askOwner = (result: Parameters<typeof telegram.askOwner>[0], requestedBy: string) => telegram.askOwner(result, requestedBy);
  // Month 11: a deploy regression's rollback or a Kubernetes incident's playbook
  // goes to the owner's private chats as an approval with buttons. Nothing runs
  // until one of them presses Approve (or, for a destructive one, the app).
  daemon.onProposal((proposal) => {
    if (proposal.approval !== undefined) void askOwner(proposal.approval, proposal.title).catch(() => undefined);
  });
  // Declared before the WebSocket server starts: its /server reply reads them
  // through a function, and a device can ask before Slack or the dashboard is up.
  let dashboard: DashboardServer | undefined;
  let slack: SlackInterface | undefined;

  // The WebSocket interface runs beside Telegram, not instead of it. It is off
  // unless configured, and a failure to bind is not fatal: the daemon may still
  // be reachable from Telegram, Slack or the dashboard, and killing a working
  // interface because an optional one could not start would be the wrong trade.
  // Part 3 (161-167): the inbox, images and panels, read-only, for the app and the dashboard.
  const interfaces = interfacesWiring(daemon, config);
  // The relay (Month 10) serves its phones through this same server, so it is
  // built when either is on; only ws.enabled opens the LAN listener.
  let relay: RelayClient | undefined;
  if (config.ws.enabled || config.relay.enabled) {
    // Team invites (Month 4 Days 15-16): the devices already authorized here
    // were added by the machine owner, so sync() makes them admins; the seat
    // limit comes from the licence on every check.
    const team = new TeamManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      seatLimit: () => daemon.seatLimit(),
    });
    team.sync(listDevices(config.workspace_root));
    // On-call (Month 7): beside team.json; routes team approvals to whoever is on call.
    const onCall = new OnCallStore({ stateDir: path.join(config.workspace_root, '.vigyl'), team });
    ws = new VigylWebSocketServer(daemon, {
      port: config.ws.port,
      host: config.ws.host,
      workspaceRoot: config.workspace_root,
      listen: config.ws.enabled,
      team,
      onCall,
      relay: { grantFor: (deviceId) => relay?.grantFor(deviceId) },
      ...interfaces.ws,
      // For /server: which interfaces are actually up right now.
      interfaces: () => ({
        telegram: telegram.running(),
        slack: slack !== undefined,
        dashboard: { enabled: dashboard !== undefined, terminal: dashboard !== undefined && config.dashboard.terminal },
      }),
    });
    try {
      await ws.start();
      // Approvals a chat may only deny are approved in the app (channels/policy.ts).
      const server = ws;
      daemon.setAppApprovalRoute({
        approvers: () => server.appApprovers(),
        push: (result, requestedBy) => server.pushApproval(result, requestedBy),
        deviceAddresses: () => server.deviceAddresses(),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error('WebSocket server could not start', { reason });
      console.error(chalk.yellow(`\n⚠ WebSocket server did not start: ${reason}`));
      console.error(chalk.gray((telegram.enabled ? '  Telegram still works.' : '  The other interfaces still work.') + String.fromCharCode(10)));
      ws = undefined;
    }
  }

  // The relay: dial out, reconnect with backoff, never fatal. A refused
  // licence or an unreachable relay is logged and retried; Telegram still works.
  if (config.relay.enabled && ws) {
    const stateDir = path.join(config.workspace_root, '.vigyl');
    try {
      const key = loadOrCreateRelayKey(stateDir);
      relay = new RelayClient({
        url: config.relay.url,
        stateDir,
        server: ws,
        key,
        credentials: billingCredentialSource({
          billingUrl: config.billing.url,
          stateDir,
          serverId: loadOrCreateServerId(stateDir),
          clientKey: key.publicKey,
        }),
      });
      relay.start();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error('Relay could not start', { reason });
      console.error(chalk.yellow(`⚠ Relay did not start: ${reason}`));
      relay = undefined;
    }
  }

  // The local read-only dashboard. Like the WebSocket, a failure to bind (port
  // in use) is logged and survived: startDashboard never throws.
  if (config.dashboard.enabled) {
    const workspaceRoot = config.workspace_root;
    dashboard = await startDashboard({
      port: config.dashboard.port,
      stateDir: path.join(workspaceRoot, '.vigyl'),
      // Part 2: the open war rooms at /warroom, read-only.
      warRooms: daemon.warRooms,
      // Part 3: /why and /why/<id> (trace records) and /llm (model cost and latency), token session only.
      why: daemon.traces,
      // Part 3 feature 191: /trail/<ref>, the reasoning trail behind an audit entry, token session only.
      trails: daemon.trails,
      llmUsage: () => new LlmUsageLedger({ stateDir: path.join(workspaceRoot, '.vigyl'), prices: config.llm?.budget?.prices }).report(configuredModels(config)),
      // Part 3 features 179-180: /purchases (budget and receipts) and /usage (metered usage), read-only.
      purchases: () => daemon.purchasesView(),
      usage: () => meterUsage({ stateDir: path.join(workspaceRoot, '.vigyl'), workspaceRoot }),
      // Month 16: the workflow editor at /workflows (validated JSON; dry run only).
      ...(config.workflows?.enabled === false ? {} : { workflows: daemon.workflowEditor() }),
      // Month 16: /recordings and the player, and the terminal's own session
      // recordings (recordings.terminal), only when recordings.enabled.
      ...(() => {
        const recordings = daemon.recordings;
        if (recordings === undefined) return {};
        return { recordings, terminalOptions: { recorder: { open: (owner: string) => recordings.beginTerminal(owner) } } };
      })(),
      // Part 2: /health (snapshot, service map, uptime, forecasts), for the token session only.
      health: daemon.health,
      // Part 3 feature 123: a tool's MCP App page at /mcp-app, sandboxed, token session only.
      mcpApps: { page: (tool: string) => daemon.mcpAppPage(tool) },
      // Part 3: /memory (every layer and team) and /infra (the infrastructure graph), token session only.
      knowledge: { memory: () => daemon.memoryScopes(), infraGraph: () => daemon.infraGraph() },
      ...interfaces.dashboard,
      source: {
        recentCommands: (limit) => daemon.recentCommands(limit),
        readLog: (commandId) => daemon.readLog(commandId),
        // A SAML user's own history (owner saml:<email>), newest first.
        commandsFor: (owner, limit) => daemon.commandHistory(owner, limit).map((entry) => ({ owner, entry })),
        devices: () => listDevices(workspaceRoot),
        // The terminal page, only when dashboard.terminal is on: the same entry
        // points Telegram and Slack use, so billing, history and the approval
        // store apply unchanged. Without it the terminal routes answer 404.
        ...(config.dashboard.terminal
          ? {
              terminal: {
                handleCommand: (text, onProgress, options) => daemon.handleCommand(text, onProgress, options),
                approve: (approvalId, onProgress, options) => daemon.approve(approvalId, onProgress, options),
                deny: (approvalId, options) => daemon.deny(approvalId, options),
              },
            }
          : {}),
      },
      // SAML (Month 8): built when saml.enabled and the IdP files read; the
      // Enterprise plan is checked on every request, so a lapsed licence turns
      // it off without a restart. setupDashboardSaml logs why it is off.
      ...(() => {
        const saml = setupDashboardSaml(config.saml, () => daemon.billingStatus().plan);
        return saml === undefined ? {} : { saml };
      })(),
      // Team usage (Month 8): /team, Enterprise only, for the token login and
      // saml.admin_emails. Read-only views of team.json, oncall.json and
      // webhooks.json; the plan is checked on every request.
      teamUsage: (() => {
        const stateDir = path.join(workspaceRoot, '.vigyl');
        const team = new TeamManager({ stateDir, seatLimit: () => daemon.seatLimit() });
        const onCall = new OnCallStore({ stateDir, team });
        const hooks = new WebhookStore(workspaceRoot);
        return {
          plan: () => daemon.billingStatus().plan,
          adminEmails: config.saml.admin_emails,
          team,
          onCall,
          webhooks: () => hooks.list(),
          approvals: () => daemon.stats,
          // Month 16: analytics from the audit log and incidents, read on each request.
          analytics: () =>
            computeAnalytics({
              audit: new AuditLog({ stateDir }).entries(),
              incidents: new IncidentStore({ stateDir }).list(),
              now: Date.now(),
              minutesPerHeal: config.analytics?.minutes_per_heal ?? 0,
              label: (owner) =>
                ownerLabel(owner, { devices: listDevices(workspaceRoot), members: team.members(), webhooks: hooks.list() }),
            }),
        };
      })(),
    });
    if (dashboard === undefined) {
      console.error(chalk.yellow(`⚠ Dashboard did not start on port ${config.dashboard.port} (see the log).`));
    }
  } else if (config.saml.enabled) {
    logger.warn('SAML is enabled but the dashboard is off (dashboard.enabled); there is nothing to sign in to');
  }

  // Slack (Month 5), beside Telegram. Like the WebSocket, a failure to start
  // (bad token, Slack down) is logged and survived: Telegram still works.
  if (config.slack.enabled) {
    const candidate = new SlackInterface(slackOptionsFromConfig(config.slack), daemon);
    try {
      await candidate.start();
      // Month 14: in the registry, so its commands go through dispatch (start() again is a no-op).
      await daemon.channels.register(new SlackChannel(candidate, daemon.channels.decider));
      slack = candidate;
      if (config.slack.notify_channel_id !== '') {
        daemon.onSelfHeal((event) => {
          void candidate.notify(selfHealNotice(event)).catch(() => undefined);
        });
        // Log watcher alerts (Month 7, analyze.watch): the same channel.
        daemon.onLogAlert((alert) => {
          void candidate.notify(':rotating_light: ' + alert.message).catch(() => undefined);
        });
        // PagerDuty escalations (Month 7, escalation.pagerduty): the same line, here too.
        daemon.onEscalation((summary) => {
          void candidate.notify(':rotating_light: ' + summary).catch(() => undefined);
        });
        // Month 11 proposals (deploy regressions, Kubernetes incidents): the text; approving is in Telegram.
        daemon.onProposal((proposal) => {
          void candidate.notify(':rotating_light: ' + proposal.title + ': ' + proposal.text).catch(() => undefined);
        });
        // Month 16: a workflow's notify.slack step posts to the same channel.
        daemon.setAutomationSlack((text) => candidate.notify(text));
      }
    } catch (err) {
      await candidate.stop().catch(() => undefined);
      const reason = redactSecrets(err instanceof Error ? err.message : String(err));
      logger.error('Slack could not start', { reason });
      const nl = String.fromCharCode(10);
      console.error(chalk.yellow(nl + '⚠ Slack did not start: ' + reason));
      console.error(chalk.gray('  Check it with: vigyl slack status --check' + nl));
    }
  }

  // Discord and Teams (Month 14), off unless enabled. The daemon's channel
  // registry starts them (a failure is logged and survived) and stops them.
  if (config.discord?.enabled === true) {
    // Not awaited: the Gateway may take up to 30 s to be ready, and the rest of startup need not wait.
    void daemon.channels
      .register(new DiscordChannel(discordOptionsFromConfig(config.discord), daemon.channels.decider))
      .catch((err: unknown) => logger.error('Discord could not be registered', { reason: redactSecrets(String(err)) }));
  }
  const googleChat = config.webhooks.enabled ? googleChatFromEnv(daemon.channels.decider) : undefined;
  if (googleChat) await daemon.channels.register(googleChat);
  let teams: TeamsChannel | undefined;
  if (config.teams?.enabled === true) {
    teams = new TeamsChannel(teamsOptionsFromConfig(config.teams), daemon.channels.decider);
    await daemon.channels.register(teams);
    if (!config.webhooks.enabled) {
      logger.warn('teams is enabled but webhooks.enabled is off: nothing receives POST ' + TEAMS_MESSAGES_PATH);
    }
  }

  // Incoming webhooks (Month 6): off unless webhooks.enabled. The same entry
  // points as the dashboard terminal, so the approval store, billing and
  // history apply; a failure to bind is logged and survived.
  let webhooks: WebhookServer | undefined;
  daemon.setCiApprovalRoute({
    approvers: ownerApprovers,
    requestApproval: askOwner,
  });
  // Month 14: WhatsApp and email intake are routes on the webhook listener;
  // each verifies its own sender. A bad setting is logged and survived.
  const rawRoutes: RawWebhookRoute[] = [];
  let whatsapp: WhatsappChannel | undefined;
  const whatsappConfig = config.whatsapp ?? WhatsappConfigSchema.parse({});
  const emailConfig = config.email_intake ?? EmailIntakeConfigSchema.parse({});
  try {
    if (whatsappConfig.enabled) {
      // The daemon's own risk view (Month 14 channels) decides Deny-only for destructive requests.
      const channel = new WhatsappChannel({
        ...whatsappOptionsFromConfig(whatsappConfig, daemon, config.channels),
        approvalRisk: (id) => daemon.approvalRisk(id),
      });
      await channel.start();
      rawRoutes.push(channel.route());
      daemon.alerts.on((alert) => {
        void channel.sendAlert(alert.level + ': ' + alert.title + (alert.text === '' ? '' : ' - ' + alert.text));
      });
      whatsapp = channel;
    }
    if (emailConfig.enabled) {
      const readOnly = emailConfig.run_requests ? investigationRequest(daemon) : undefined;
      rawRoutes.push(new EmailIntake(emailIntakeOptionsFromConfig(emailConfig, daemon.incidents, readOnly)).route());
    }
  } catch (err) {
    logger.error('WhatsApp or email intake could not start', { reason: err instanceof Error ? err.message : String(err) });
  }
  if (rawRoutes.length > 0 && !config.webhooks.enabled) {
    console.error(chalk.yellow('⚠ WhatsApp and email intake need webhooks.enabled: they are routes on the webhook listener.'));
  }
  if (config.webhooks.enabled) {
    webhooks = await startWebhookServer({
      host: config.webhooks.host,
      port: config.webhooks.port,
      workspaceRoot: config.workspace_root,
      daemon: {
        handleCommand: (text, onProgress, options) => daemon.handleCommand(text, onProgress, options),
        approve: (approvalId, onProgress, options) => daemon.approve(approvalId, onProgress, options),
        deny: (approvalId, options) => daemon.deny(approvalId, options),
      },
      // Month 12: github/gitlab webhooks feed CI heal (ci_heal.enabled), which asks in the private chats.
      ci: (input) => daemon.handleCiWebhook(input),
      routes: {
        ...(teams ? { [TEAMS_MESSAGES_PATH]: teams.handleHttp } : {}),
        ...(googleChat ? { [GOOGLE_CHAT_PATH]: googleChat.handleHttp } : {}),
      },
      rawRoutes,
    });
    if (webhooks === undefined) {
      console.error(chalk.yellow(`⚠ Webhook server did not start on ${config.webhooks.host}:${config.webhooks.port} (see the log).`));
    }
  }

  // The REST API (Month 9): off unless api.enabled. Requests run through
  // handleCommand as api:<keyId>; a key can never approve, so anything that
  // needs approval goes to the owner's private Telegram chats, which are the
  // approval's delegates and get the usual buttons.
  let api: ApiServer | undefined;
  if (config.api.enabled) {
    // Part 3 feature 136: a key or a short-lived token from POST /v1/tokens.
    const apiKeyStore = new ApiKeyStore(config.workspace_root);
    const agentKeyStore = new AgentKeyStore(config.workspace_root);
    const apiCredentials = new ApiCredentials(apiKeyStore, new TokenService({
      keys: apiKeyStore,
      issuer: () => agentKeyStore.issuer(),
      onIssued: (event) => audit(path.join(config.workspace_root, '.vigyl'), {
        type: 'agent_identity',
        actor: event.keyId === undefined ? 'system' : 'api:' + event.keyId,
        target: event.tokenId,
        outcome: 'success',
        detail: { step: 'token_' + event.step, scopes: [...event.scopes], expiresAt: event.expiresAt, ...(event.task === undefined ? {} : { task: event.task }) },
      }),
    }));
    api = await startApiServer({
      host: config.api.host,
      port: config.api.port,
      requestsPerMinute: config.api.requests_per_minute,
      keys: apiCredentials,
      tokens: apiCredentials,
      daemon: {
        handleCommand: (text, onProgress, options) => daemon.handleCommand(text, onProgress, options),
      },
      status: () => {
        const status = daemon.status;
        return {
          version: status.version,
          ...(status.startedAt === undefined ? {} : { startedAt: status.startedAt }),
          busy: status.busy,
          pendingApprovals: status.pendingApprovals,
          plan: daemon.billingStatus().plan,
          agents: daemon.agentState.state,
        };
      },
      metrics: () => daemon.metrics(),
      approvers: ownerApprovers,
      requestApproval: askOwner,
      // Part 2 (106, 107): the shell integration and the browser extension. Runs nothing.
      explain: (request) => daemon.explainFailure(request),
      // Part 3: the A2A card and endpoint, only with a2a.enabled. A remote agent is an API key: it cannot approve.
      ...(config.a2a?.enabled === true
        ? {
          a2a: {
            enabled: () => true,
            card: () => {
              const a2a = config.a2a;
              const publicUrl = normalisePublicUrl(a2a?.public_url);
              if (publicUrl === undefined) return undefined;
              return buildAgentCard({
                publicUrl,
                version: DAEMON_VERSION,
                ...(a2a?.name === undefined ? {} : { name: a2a.name }),
                ...(a2a?.description === undefined ? {} : { description: a2a.description }),
              });
            },
            audit: (input) => auditEvent(path.join(config.workspace_root, '.vigyl'), input),
          },
        }
        : {}),
    });
    if (api === undefined) {
      console.error(chalk.yellow(`⚠ API server did not start on ${config.api.host}:${config.api.port} (see the log).`));
    }
  }

  // Part 3 feature 128: the MCP gateway, off unless mcp_gateway.enabled. Loopback
  // only; keys with mcp:gateway; approvals go to the owner like the API's do.
  let gateway: McpGateway | undefined;
  if (config.mcp_gateway?.enabled === true) {
    const settings = config.mcp_gateway;
    gateway = await startMcpGateway({
      daemon: {
        gatewayTools: () => daemon.gatewayTools(),
        gatewayToolCall: (call, owner, delegates) => daemon.gatewayToolCall(call, owner, delegates),
      },
      workspaceRoot: config.workspace_root,
      host: settings.host,
      port: settings.port,
      requestsPerMinute: settings.requests_per_minute,
      approvers: ownerApprovers,
      requestApproval: askOwner,
      approvalWaitMs: (settings.approval_wait_seconds > 0 ? settings.approval_wait_seconds : config.hitl.timeout_seconds) * 1000,
    });
    if (gateway === undefined) {
      console.error(chalk.yellow(`⚠ MCP gateway did not start on ${settings.host}:${settings.port} (see the log).`));
    }
  }

  // The detached child writes its own record: `vigyl start` writes one for the
  // child pid it spawned, but in foreground mode nobody else knows we exist.
  writePidRecord(
    {
      pid: process.pid,
      startedAt: Date.now(),
      workspaceRoot: config.workspace_root,
      version: '2.0.2',
    },
    cwd,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { signal });

    void (async () => {
      try {
        // Telegram and Slack are channels now: daemon.stop() stops them first.
        telegram.stop();
        stopRedTeam();
        if (relay) await relay.stop();
        if (ws) await ws.stop();
        if (dashboard) await dashboard.stop();
        if (webhooks) await webhooks.stop();
        if (whatsapp) await whatsapp.stop();
        if (api) await api.stop();
        if (gateway) await gateway.stop();
        await daemon.stop();
      } catch (err) {
        logger.warn('Error during shutdown', {
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        removePidFile(cwd);
        // node-pty keeps a libuv handle open after its child exits, so the
        // event loop will not drain on its own. Exit explicitly.
        process.exit(0);
      }
    })();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { reason: err.message, stack: err.stack });
    shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { reason: String(reason) });
  });

  // Telegram off and nothing else listening: it runs, but nobody can ask it anything. Said once.
  if (!telegram.enabled && daemon.channels.list().length === 0 && !ws && !dashboard && !api && !webhooks) {
    logger.warn('No interface is on: Telegram is off and the app, dashboard, Slack and API are not enabled');
    console.error(chalk.yellow('⚠ No interface is on. Enable ws (the app), dashboard, slack or api, or set a Telegram bot token.'));
  }

  console.log(chalk.green('\n✓ Vigyl is running'));
  console.log(chalk.gray(`  Workspace: ${config.workspace_root}`));
  if (telegram.enabled) {
    console.log(chalk.gray('  Message your Telegram bot to control this server.'));
  } else {
    console.log(chalk.gray('  Telegram: off (no bot token). Use the app, the dashboard, Slack or the API.'));
  }
  if (relay) {
    console.log(chalk.gray(`  Relay: ${config.relay.url} (end-to-end encrypted; check: vigyl relay status)`));
  }
  if (ws && config.ws.enabled) {
    console.log(
      chalk.gray(`  WebSocket: ws://${config.ws.host}:${config.ws.port} (${ws.deviceCount} device(s))`),
    );
    if (ws.deviceCount === 0) {
      console.log(chalk.yellow('  No authorized devices yet — run: vigyl device add'));
    }
  }
  if (dashboard) {
    console.log(chalk.gray(`  Dashboard: http://127.0.0.1:${dashboard.port} (run: vigyl dashboard)` +
      (config.dashboard.terminal ? ', terminal on' : ', terminal off (dashboard.terminal)')));
  }
  if (webhooks) {
    console.log(chalk.gray(`  Webhooks: http://${config.webhooks.host}:${config.webhooks.port}/webhook/<id> (vigyl webhook list)`));
  }
  if (api) {
    console.log(chalk.gray(`  API: http://${config.api.host}:${config.api.port}/v1 (vigyl api status)`));
  }
  if (slack) {
    console.log(chalk.gray(`  Slack: connected (${config.slack.allowed_user_ids.length} allowed member(s))`));
  }
  console.log(chalk.gray('  Ctrl-C to stop.\n'));

  // Resolves only on shutdown; the signal handlers call process.exit.
  return new Promise<number>(() => {
    /* intentionally never resolves */
  });
}
