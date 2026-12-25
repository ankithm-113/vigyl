import type { DeviceCredentials } from './auth';
import type { Workspace } from './storage';
import type { BeforeSend, OnCallApproval, SentRequest, TerminalEvent, VIGYLWSClient } from './wsClient';
import { parseInvite, parseTeamSnapshot, TeamRequestError, type TeamActions } from './teamProtocol';
import {
  addShiftCommand, onCallCommand, removeShiftCommand, parseOnCallSnapshot, OnCallRequestError, type OnCallActions,
} from './oncallProtocol';
import { parseMetricsReply, type MetricsActions, type MetricsResult } from './metricsProtocol';
import { parseServerInfo, ServerInfoRequestError, type ServerInfoActions } from './serverInfo';
import { parseBillingStatus, type BillingActions } from './billing';
import type { PaywallState } from '../stores/paywallStore';
import type { AlertState } from '../stores/alertStore';
import { ALERTS_COMMAND, parseAlertsReply } from './alertsProtocol';
import { FEATURE_INBOX, INBOX_COMMAND, parseInboxReply, type InboxItem } from './inboxProtocol';
import { READ_COMMANDS } from './voiceAgent';
import { FEATURE_IMAGES, FEATURE_IMAGES_RELAY, checkAttachment } from './imageAttach';
import type { CommandState } from '../stores/commandStore';
import type { ConnectionState } from '../stores/connectionStore';
import { approvalKey, requestKey, type Notify } from './notifyEvents';
import { needsPlaintextConfirmation } from './lanAccess';
import type { WorkspaceState } from '../stores/workspaceStore';
import { FEATURE_LOGS, logsCommand, parseLogsReply, parseResultSummary, wantsLowBandwidth } from './lowBandwidth';
import {
  FEATURE_INCIDENTS, INCIDENT_LIST_COMMAND, incidentText, parseIncidentList, parseTimeline, timelineCommand,
  type IncidentSummary, type TimelineItem,
} from './incidentMode';
import { isStepUpRefusal, isTotpCode, parseStepUp } from './stepUp';
import { purchaseIdOf } from './purchaseCard';
import { AUTONOMY_COMMAND, parseAutonomyReply, supportsAutonomy, type AutonomyActions } from './autonomyView';

/** What an approve may carry besides the approval id. */
export interface ApproveEvidence {
  totp?: string;
}

/**
 * The one owner of the connection lifecycle.
 *
 * The guide's useWebSocket created a client per render path, keyed only on the
 * workspace id, and let any callback write to any store. The Day 4 and Days
 * 5-6 reviews listed what that breaks; this is the answer to each:
 *
 * - One client at a time. A new one is made when the active workspace changes
 *   or its host, port or device id change; the old one is detached first.
 * - Every callback checks its connection token (`beginConnection`) before
 *   touching a store, so nothing from an old client lands after a switch.
 * - Request ids are registered before the frame is sent (`beforeSend`), so a
 *   reply can never arrive for an entry that does not exist yet.
 * - Approve and deny record the decision on tap, linked to the original entry,
 *   so a submitted decision survives another approval arriving.
 * - On connection loss, commands still waiting for a reply are closed as
 *   errors (their replies went to the dead socket), but approvals still
 *   awaiting a decision are kept: the daemon holds them for this device and
 *   they can be answered after reconnecting.
 *
 * No React and no native modules, so it runs under node:test against the real
 * daemon server.
 */

interface Store<T> {
  getState(): T;
  subscribe(listener: (state: T, previous: T) => void): () => void;
}

/** What the controller needs from a client. VIGYLWSClient satisfies it. */
export type ClientLike = Pick<VIGYLWSClient, 'connect' | 'disconnect' | 'command' | 'approve' | 'deny' | 'on' | 'removeAllListeners'> &
  Partial<Pick<VIGYLWSClient, 'commandWithImage'>>;

export interface ControllerDeps {
  workspaces: Store<WorkspaceState>;
  commands: Store<CommandState>;
  connection: Store<ConnectionState>;
  createClient: (workspace: Workspace, getCredentials: (id: string) => Promise<DeviceCredentials | null>) => ClientLike;
  /**
   * Local notifications (Days 19-20). Called only for events from the
   * current connection; the notifier shows each key at most once.
   */
  notify?: Notify;
  /** The soft paywall (Days 19-21): billing_limit shows it; a server switch clears it. */
  paywall?: Store<PaywallState>;
  /** Alerts from the server (log, health, escalation): live frames, and /alerts on connect. */
  alerts?: Store<AlertState>;
}

export interface ConnectionController extends ServerInfoActions, OnCallActions, MetricsActions, AutonomyActions {
  /**
   * Send a command. Returns its request id. Throws if not connected.
   * `lowBandwidth` (part 2) asks for a summarized result when the server can.
   */
  send(text: string, options?: { lowBandwidth?: boolean }): string;
  /** Part 2: what the current connection's hello said the server offers. */
  features(): readonly string[];
  /** Part 2: fetch the full output behind a summarized result. False when it could not. */
  fullLogs(entryId: string): Promise<boolean>;
  /** Part 2: incidents (`/incident list`); null when the server does not offer them. */
  incidents(): Promise<IncidentSummary[] | null>;
  incidentTimeline(id: string): Promise<TimelineItem[] | null>;
  /**
   * `evidence.totp` (part 3, 139): a step-up code, already behind the
   * biometric. Sent once with the frame and not kept here.
   */
  approve(entryId: string, approvalId: string, evidence?: ApproveEvidence): string;
  deny(entryId: string, approvalId: string): string;
  /** Team state and admin actions (Days 17-18). Reject if not connected. */
  team: TeamActions;
  /** /billing: plan, usage and upgrade links for the paywall. */
  billing: BillingActions;
  /**
   * Month 14: the status notification's "refresh status". Read-only: asks a
   * server that offers /alerts for them again. False when not connected.
   */
  refreshAlerts(): boolean;
  /** Part 3 feature 167: the agent inbox; null when the server does not offer it. */
  inbox(): Promise<InboxItem[] | null>;
  /**
   * Part 3 feature 161: one of the voice agent's fixed read commands, and the
   * reply text to read aloud. Anything not in READ_COMMANDS is refused here.
   */
  readOnly(command: string): Promise<string | null>;
  /** Part 3 feature 164: diagnose a screenshot; the reply text. Throws on a refusal. */
  diagnoseImage(note: string, mime: string, data: string): Promise<string>;
  dispose(): void;
}

/** A panel request the daemon has not answered by then is given up on. */
export const TEAM_TIMEOUT_MS = 15_000;

export const CONNECTION_LOST = 'Connection lost before the server replied.';
export const SERVER_CHANGED = 'This approval belonged to the previous server settings and no longer applies.';

function sameEndpoint(a: Workspace | null, b: Workspace | null): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.host === b.host && a.port === b.port && a.deviceId === b.deviceId &&
    a.relay?.url === b.relay?.url && a.relay?.serverId === b.relay?.serverId;
}

export function createConnectionController(deps: ControllerDeps): ConnectionController {
  const commands = () => deps.commands.getState();
  const connection = () => deps.connection.getState();

  let client: ClientLike | null = null;
  // Set once the current connection's hello says it has /alerts.
  let alertsRefresher: (() => void) | null = null;
  // The current connection's hello features (part 2): what it may be asked.
  let features: readonly string[] = [];
  // Panel requests share the authenticated connection but are not commands:
  // their replies must not reach the command log or notifications.
  const panelRequests = new Set<string>();
  let metricsRequest: Promise<MetricsResult> | null = null;
  let token: number | null = null;
  let current: Workspace | null = null;
  let revision = -1;
  let gated = false;
  let disposed = false;
  // The command text behind each request id, for notifications: an approve
  // or deny id names the original command, not the word "approve". Bounded.
  const requestText = new Map<string, string>();
  const MAX_TRACKED = 200;

  function remember(requestId: string, text: string): void {
    requestText.set(requestId, text);
    if (requestText.size > MAX_TRACKED) {
      const oldest = requestText.keys().next().value;
      if (oldest !== undefined) requestText.delete(oldest);
    }
  }

  function notify(event: Parameters<Notify>[0]): void {
    if (!deps.notify) return;
    try {
      deps.notify(event);
    } catch {
      // A notification must never break the connection.
    }
  }

  // Commands waiting for a reply always close: their replies went to a socket
  // that is gone. Approvals awaiting a decision close only when the server
  // itself changed (found in review): they belong to that daemon and device.
  function closeUnfinished(includeApprovals = false): void {
    for (const entry of commands().commands) {
      if (entry.status === 'pending' || entry.status === 'streaming') {
        commands().setStatus(entry.id, 'error', CONNECTION_LOST);
      } else if (includeApprovals && entry.status === 'awaiting_approval') {
        commands().setStatus(entry.id, 'error', SERVER_CHANGED);
      }
    }
  }

  function teardown(): void {
    const old = client;
    client = null;
    alertsRefresher = null;
    features = [];
    metricsRequest = null;
    token = null;
    if (old) {
      // Detach first: an intentional disconnect must not be reported as a loss.
      old.removeAllListeners();
      old.disconnect();
    }
  }

  function start(workspace: Workspace): void {
    const t = connection().beginConnection(workspace.id);
    if (t === null) return;
    const c = deps.createClient(workspace, (id) => deps.workspaces.getState().getCredentials(id));
    client = c;
    token = t;
    const mine = () => !disposed && client === c && token === t;

    c.on('connected', () => {
      if (!mine()) return;
      metricsRequest = null;
      connection().setStatus(t, 'connected');
    });
    c.on('hello', (event) => {
      const serverTime = event.payload.serverTime;
      if (mine() && typeof serverTime === 'number') connection().setServerTime(t, serverTime);
      if (mine()) features = [...(event.payload.features ?? [])];
      // Only a server that says it has /alerts is asked: an older daemon
      // would treat the text as a command and count it.
      if (mine() && deps.alerts && event.payload.features?.includes('alerts')) {
        alertsRefresher = () => {
          if (mine()) fetchAlerts(workspace.id, mine);
        };
        fetchAlerts(workspace.id, mine);
      }
    });
    c.on('alert', (event) => {
      if (mine()) deps.alerts?.getState().add(workspace.id, { id: event.id, ...event.payload });
    });
    c.on('disconnected', () => {
      if (!mine()) return;
      connection().setStatus(t, 'reconnecting');
      closeUnfinished();
    });
    c.on('unauthorized', () => {
      if (mine()) connection().setStatus(t, 'unauthorized');
    });
    c.on('progress', (event) => {
      if (mine() && !panelRequests.has(event.id)) commands().appendOutput(event.id, event.payload.message ?? '');
    });
    c.on('success', (event) => {
      if (!mine() || panelRequests.has(event.id)) return;
      const data = event.payload.data as { status?: unknown; patches?: unknown; output?: unknown } | undefined;
      // The phone test showed only the summary: raw output arrives in the
      // final result, not in progress. Store both in a single update.
      commands().setStatus(event.id, 'success', event.payload.message,
        typeof data?.output === 'string' ? data.output : undefined);
      const summary = parseResultSummary((data as { lowBandwidth?: unknown } | undefined)?.lowBandwidth);
      if (summary) commands().markSummarized(event.id, summary);
      // Only a run that self-healed is worth interrupting the user for.
      const patches = Array.isArray(data?.patches) ? data.patches.length : 0;
      if (data?.status === 'completed' && patches > 0) {
        notify({ kind: 'healed', key: requestKey('healed', event.id), request: requestText.get(event.id) ?? 'A command', patches });
      }
    });
    c.on('error', (event) => {
      if (!mine() || panelRequests.has(event.id)) return;
      const data = event.payload.data as { status?: unknown; output?: unknown } | undefined;
      commands().setStatus(event.id, 'error', event.payload.message,
        typeof data?.output === 'string' ? data.output : undefined);
      const summary = parseResultSummary((data as { lowBandwidth?: unknown } | undefined)?.lowBandwidth);
      if (summary) commands().markSummarized(event.id, summary);
      // Errors for requests this app did not send (e.g. "Could not read that
      // message") have no command to name, and a busy refusal of an approval
      // puts the approval back on screen instead: neither notifies.
      const text = requestText.get(event.id);
      if (text !== undefined && data?.status !== 'busy' && !isStepUpRefusal(event)) {
        notify({ kind: 'error', key: requestKey('error', event.id), request: text, message: event.payload.message ?? 'Command failed' });
      }
    });
    c.on('hitl_request', (event) => {
      if (!mine()) return;
      const p = event.payload;
      let entryId = event.id;
      let attribution: OnCallApproval = {};
      if (p.onCall) {
        // The requester sent the command. Give this phone a separate entry
        // so a replay cannot reopen a decision or overwrite a local request.
        attribution = { onCall: true, requestedBy: p.requestedBy };
        entryId = 'oncall:' + p.approvalId;
        if (commands().commands.some(entry => entry.id === entryId)) return;
        commands().addCommand('On call · ' + p.requestedBy, entryId);
      } else if (panelRequests.has(event.id)) return;
      // Part 3 (139): only the daemon's own shape counts as step-up.
      const stepUp = parseStepUp(p.stepUp);
      commands().markAwaitingApproval(entryId, {
        ...attribution,
        approvalId: p.approvalId ?? '',
        message: p.message ?? '',
        reasons: p.reasons ?? [],
        ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
        ...(p.command !== undefined ? { command: p.command } : {}),
        ...(stepUp !== undefined ? { stepUp } : {}),
      });
      // Keyed by the daemon's approvalId: the same approval reached twice (a
      // busy refusal, a replay) is one notification.
      // Part 2: the server's name and the reasons make the notification precise.
      if (p.approvalId) {
        notify({
          kind: 'approval',
          key: approvalKey(p.approvalId),
          ...(p.command !== undefined ? { command: p.command } : {}),
          message: p.message ?? '',
          server: workspace.name,
          reasons: [...(p.reasons ?? [])],
          // Part 3 (179): a purchase's notification has no Approve action.
          ...(purchaseIdOf(p.command) !== null ? { purchase: true } : {}),
        });
      }
    });
    c.on('billing_limit', (event) => {
      if (mine()) deps.paywall?.getState().show(event.payload, workspace.id);
    });
    c.on('agent_state', (event) => {
      if (mine()) connection().setAgentState(t, event.payload);
    });

    // Status comes from the events above. A connect() that rejects (an
    // unauthorized refusal, or a teardown) must not overwrite a newer status.
    c.connect().catch(() => undefined);
  }

  // Alerts a phone missed while it was away. A failure leaves the live ones.
  function fetchAlerts(workspaceId: string, mine: () => boolean): void {
    let request: Promise<TerminalEvent>;
    try {
      request = panelRequest(ALERTS_COMMAND);
    } catch {
      return;
    }
    request.then((event) => {
      if (!mine() || event.type !== 'success') return;
      const alerts = parseAlertsReply(event.payload.data);
      if (alerts) deps.alerts?.getState().merge(workspaceId, alerts);
    }, () => undefined);
  }

  function sync(): void {
    if (disposed) return;
    const state = deps.workspaces.getState();
    const active = state.workspaces.find((w) => w.id === state.activeId) ?? null;
    // A saved secret changes nothing visible, so the revision is part of what
    // makes a connection: re-saving credentials must reconnect (found in
    // review: correcting a wrong secret left the client stopped).
    const sameRevision = state.credentialsRevision === revision;
    // Board task 12: no client is ever created for a non-loopback host the
    // user has not agreed to reach over plain ws://. Their go-ahead lifts it.
    const gate = active !== null && needsPlaintextConfirmation(active);
    if (sameEndpoint(active, current) && sameRevision && gate === gated) return;

    // Another server may have another plan: its paywall does not carry over.
    if (!sameEndpoint(active, current)) deps.paywall?.getState().clear();

    const sameWorkspace = active !== null && current !== null && active.id === current.id;
    const serverChanged = sameWorkspace && !sameEndpoint(active, current);
    teardown();
    current = active ? { ...active } : null;
    revision = state.credentialsRevision;
    gated = gate;

    if (sameWorkspace) {
      // Same workspace, reconnecting: replies to requests sent over the old
      // connection will never arrive. If the host, port or device changed, its
      // approvals belonged to another daemon and go too.
      closeUnfinished(serverChanged);
      if (serverChanged && active) {
        // Another daemon behind the same entry: its alerts are not these.
        deps.alerts?.getState().setWorkspace(null);
        deps.alerts?.getState().setWorkspace(active.id);
      }
    } else {
      commands().setWorkspace(active?.id ?? null);
      connection().setWorkspace(active?.id ?? null);
      deps.alerts?.getState().setWorkspace(active?.id ?? null);
    }
    if (active && !gate) start(active);
  }

  function connectedClient(): ClientLike {
    if (!client || token === null || !connection().connected) throw new Error('Not connected');
    return client;
  }

  // A reply that never comes (the socket died between sending and replying)
  // still has to end the entry, or it spins for ever.
  function watch(request: SentRequest, owner: ClientLike): string {
    request.result.catch(() => {
      // setStatus resolves approve/deny ids through their links, and ignores
      // ids the store no longer knows (e.g. after a workspace switch).
      if (client === owner) commands().setStatus(request.id, 'error', CONNECTION_LOST);
    });
    return request.id;
  }

  function decide(kind: 'approve' | 'deny', entryId: string, approvalId: string, evidence: ApproveEvidence = {}): string {
    const c = connectedClient();
    const before = commands().commands.find((e) => e.id === entryId)?.approval;
    // Part 3 (139): a code is only ever six digits; anything else sends nothing.
    const totp = kind === 'approve' ? evidence.totp : undefined;
    if (totp !== undefined && !isTotpCode(totp)) throw new Error('A step-up code is six digits.');
    const register: BeforeSend = (id) => {
      remember(id, commands().commands.find((e) => e.id === entryId)?.text ?? 'A command');
      commands().linkRequest(id, entryId);
      commands().recordApprovalDecision(id, kind === 'approve' ? 'approved' : 'denied');
    };
    const request = kind === 'approve'
      ? c.approve(approvalId, register, totp !== undefined ? { totp } : {})
      : c.deny(approvalId, register);
    // A busy daemon refuses before claiming the approval, so it is still valid:
    // put it back in front of the user instead of ending the entry as an error.
    // A step-up refusal (no, wrong or used code) leaves it waiting too: it
    // comes back with the daemon's reason on the card.
    request.result.then((event) => {
      const data = event.payload.data as { status?: unknown } | undefined;
      if (client !== c || event.type !== 'error' || !before) return;
      const { decision: _decision, notice: _notice, ...approval } = before;
      if (data?.status === 'busy') {
        commands().markAwaitingApproval(request.id, approval);
      } else if (kind === 'approve' && approval.stepUp !== undefined && isStepUpRefusal(event)) {
        commands().markAwaitingApproval(request.id, { ...approval, notice: String(event.payload.message).slice(0, 300) });
      }
    }, () => undefined);
    return watch(request, c);
  }

  async function withTimeout<T>(result: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The server did not answer.')), TEAM_TIMEOUT_MS);
    });
    try {
      return await Promise.race([result, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function panelRequest(text: string, { timeout = true } = {}): Promise<TerminalEvent> {
    const request = connectedClient().command(text, id => panelRequests.add(id));
    try {
      return await (timeout ? withTimeout(request.result) : request.result);
    } finally {
      panelRequests.delete(request.id);
    }
  }

  async function metrics(): Promise<MetricsResult> {
    connectedClient();
    // Share the actual socket request even if the UI times out or remounts.
    // Only a not_configured refusal survives until the next connection.
    if (!metricsRequest) {
      const request = panelRequest('/metrics', { timeout: false }).then(event => {
        const result = parseMetricsReply(event);
        if (result === null) throw new Error('Unexpected reply from the server.');
        return result;
      });
      metricsRequest = request;
      const clear = () => {
        if (metricsRequest === request) metricsRequest = null;
      };
      request.then(result => {
        if (result !== 'not_configured') clear();
      }, clear);
    }
    return withTimeout(metricsRequest);
  }

  function expect<T>(event: TerminalEvent, parse: (data: unknown) => T | null, RequestError = TeamRequestError): T {
    if (event.type === 'error') throw new RequestError(event.payload.message ?? 'The server refused.');
    const parsed = event.type === 'success' ? parse(event.payload.data) : null;
    if (parsed === null) throw new Error('Unexpected reply from the server.');
    return parsed;
  }

  async function schedule(command: string) {
    return expect(await panelRequest(command), parseOnCallSnapshot, OnCallRequestError);
  }

  const team: TeamActions = {
    team: async () => expect(await panelRequest('/team'), parseTeamSnapshot),
    invite: async () => expect(await panelRequest('/invite'), parseInvite),
    removeMember: async (deviceId) => {
      // The id goes into a space-separated command: only a well-formed one.
      if (!/^[0-9a-f]{24}$/.test(deviceId)) throw new TeamRequestError('Invalid device id.');
      return expect(await panelRequest('/team remove ' + deviceId), parseTeamSnapshot);
    },
  };

  const billing: BillingActions = {
    billing: async () => expect(await panelRequest('/billing'), (data) =>
      typeof data === 'object' && data !== null && (data as { status?: unknown }).status === 'billing' ? parseBillingStatus(data) : null),
  };

  async function incidentRequest(command: string): Promise<string | null> {
    const event = await panelRequest(command);
    if (event.type !== 'success') throw new Error(event.payload.message ?? 'The server refused.');
    return incidentText(event.payload.data);
  }

  const unsubscribe = deps.workspaces.subscribe(() => sync());
  sync();

  return {
    send(text, options = {}) {
      const c = connectedClient();
      const lowBandwidth = wantsLowBandwidth(options.lowBandwidth === true, features);
      const request = c.command(text, (id) => {
        remember(id, text);
        commands().addCommand(text, id);
      }, lowBandwidth ? { lowBandwidth: true } : {});
      return watch(request, c);
    },
    features: () => features,
    async fullLogs(entryId) {
      const command = logsCommand(entryId);
      if (command === null || !features.includes(FEATURE_LOGS)) return false;
      let event: TerminalEvent;
      try {
        event = await panelRequest(command);
      } catch {
        return false;
      }
      const reply = event.type === 'success' ? parseLogsReply(event.payload.data, entryId) : null;
      if (reply === null) return false;
      commands().replaceOutput(entryId, reply.output, reply.truncated);
      return true;
    },
    async incidents() {
      connectedClient();
      if (!features.includes(FEATURE_INCIDENTS)) return null;
      const text = await incidentRequest(INCIDENT_LIST_COMMAND);
      return text === null ? null : parseIncidentList(text);
    },
    async incidentTimeline(id) {
      const command = timelineCommand(id);
      connectedClient();
      if (command === null || !features.includes(FEATURE_INCIDENTS)) return null;
      const text = await incidentRequest(command);
      return text === null ? null : parseTimeline(text);
    },
    approve: (entryId, approvalId, evidence) => decide('approve', entryId, approvalId, evidence),
    deny: (entryId, approvalId) => decide('deny', entryId, approvalId),
    async autonomy(version) {
      connectedClient();
      if (!supportsAutonomy(version)) return null;
      const event = await panelRequest(AUTONOMY_COMMAND);
      if (event.type !== 'success') throw new Error(event.payload.message ?? 'The server refused.');
      const summary = parseAutonomyReply(event);
      if (summary === null) throw new Error('Unexpected reply from the server.');
      return summary;
    },
    team,
    oncall: () => schedule(onCallCommand()),
    addShift: async (deviceId, start, end) => schedule(addShiftCommand(deviceId, start, end, connection().serverNow())),
    removeShift: async id => schedule(removeShiftCommand(id)),
    metrics,
    serverInfo: async () => expect(await panelRequest('/server'), parseServerInfo, ServerInfoRequestError),
    billing,
    async inbox() {
      connectedClient();
      if (!features.includes(FEATURE_INBOX)) return null;
      const event = await panelRequest(INBOX_COMMAND);
      if (event.type !== 'success') throw new Error(event.payload.message ?? 'The server refused.');
      const items = parseInboxReply(event.payload.data);
      if (items === null) throw new Error('Unexpected reply from the server.');
      return items;
    },
    async diagnoseImage(note, mime, data) {
      const c = connectedClient();
      if (!features.includes(FEATURE_IMAGES)) throw new Error('This server does not read images (images.enabled is off).');
      const checked = checkAttachment(mime, data, features.includes(FEATURE_IMAGES_RELAY));
      if (!checked.ok) throw new Error(checked.reason);
      if (c.commandWithImage === undefined) throw new Error('This app build cannot send images.');
      const request = c.commandWithImage(note, checked.image, (id: string) => panelRequests.add(id));
      try {
        const event = await withTimeout(request.result);
        if (event.type !== 'success') throw new Error(event.payload.message ?? 'The server refused.');
        return event.payload.message ?? '';
      } finally {
        panelRequests.delete(request.id);
      }
    },
    async readOnly(command) {
      if (!(Object.values(READ_COMMANDS) as string[]).includes(command)) return null;
      const event = await panelRequest(command);
      return typeof event.payload.message === 'string' ? event.payload.message : null;
    },
    refreshAlerts() {
      if (!alertsRefresher || !client || !connection().connected) return false;
      alertsRefresher();
      return true;
    },
    dispose() {
      if (disposed) return;
      const t = token;
      disposed = true;
      unsubscribe();
      // Teardown detaches listeners, so the drop is not reported: close what was
      // waiting for a reply here, or it would spin for ever after a remount.
      closeUnfinished();
      teardown();
      if (t !== null) connection().setStatus(t, 'idle');
    },
  };
}
