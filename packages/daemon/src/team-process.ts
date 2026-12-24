/**
 * Team and incident process (part 2, features 91, 92, 94, 95, 96) behind one
 * object, so the daemon needs a handful of lines for all of them:
 *
 *   /handover ...    shift handover notes (handover.ts)
 *   /warroom ...     the shared incident view (warroom.ts)
 *   /scorecard [id]  blameless scorecards and 90-day trends (scorecards.ts)
 *   /impact <id>     the customer-impact estimate (impact.ts)
 *   /slo             SLOs and error budgets (slo.ts)
 *
 * None of these runs a shell command or a write tool. The only things that
 * leave the machine are the read-only metric queries (impact, Prometheus
 * SLIs) and a handover, which waits for its sender's approval. Feature 93
 * (two-person approvals) lives in hitl.ts and two-person.ts.
 */
import * as path from 'node:path';
import type { AuditEntry, AuditInput } from './audit-log';
import { AuditLog } from './audit-log';
import { probeService, type ServiceTarget } from './health';
import type { ApprovalDelegate, ApprovalOwner, PendingApproval } from './hitl';
import { cleanIncidentText, isIncidentId, type IncidentStore } from './incidents';
import type { LlmProvider } from './llm';
import type { McpTool, McpToolCall } from './mcp-guy';
import { toolGate } from './mcp-guy';
import { extractJson } from './k8s-playbooks';
import { latestNumber } from './deploy-watch';
import { OnCallStore } from './oncall';
import { TeamManager } from './team';
import {
  HandoverConfigSchema,
  HandoverService,
  parseHandoverCommand,
  type AlertLike,
  type HandoverConfig,
  type HandoverOutcome,
  type HandoverSend,
  type PendingSummary,
} from './handover';
import { WarRoomError, WarRoomService, formatWarRoom, parseWarRoomCommand, type WarRoomView } from './warroom';
import { formatScorecard, formatTrends, readFollowUps, scorecard, scorecardsFrom } from './scorecards';
import { estimateFromHub, formatImpact, type ImpactConfig } from './impact';
import {
  SloConfigSchema,
  appendSample,
  deployBudgetCheck,
  evaluateSlos,
  formatSloReport,
  loadSlos,
  pruneSamples,
  windowMs,
  writeSloStatusCache,
  type DeployBudgetCheck,
  type SloConfig,
  type SloStatus,
} from './slo';

const NL = String.fromCharCode(10);
const SLO_EVAL_MIN_MS = 5 * 60_000;
const PRUNE_EVERY = 500;

export type TeamProcessResult =
  | { kind: 'text'; ok: boolean; title: string; text: string }
  | { kind: 'approval'; approval: PendingApproval<HandoverSend>; title: string; text: string };

export interface TeamProcessHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

export interface TeamProcessOptions {
  stateDir: string;
  settings: {
    slo?: SloConfig | undefined;
    handover?: HandoverConfig | undefined;
    impact?: ImpactConfig | undefined;
    services: readonly ServiceTarget[];
    triggers: readonly string[];
  };
  incidents: IncidentStore;
  hub: TeamProcessHub;
  alerts: () => readonly AlertLike[];
  pending: () => readonly PendingSummary[];
  isAdmin: (owner: ApprovalOwner) => boolean;
  /** One short line to the team's devices (never the facts of a handover). */
  notify: (text: string) => void;
  audit: (input: AuditInput) => void;
  llm?: LlmProvider;
  approvalTimeoutSeconds?: number;
  now?: () => Date;
  /** Test seam: the probe for uptime SLIs. */
  probe?: (target: ServiceTarget) => Promise<{ up: boolean }>;
}

const SCORECARD = new RegExp('^/(scorecard|scorecards)(@[A-Za-z0-9_]+)?( |$)', 'i');
const IMPACT = new RegExp('^/impact(@[A-Za-z0-9_]+)?( |$)', 'i');
const SLO = new RegExp('^/(slo|slos)(@[A-Za-z0-9_]+)?( |$)', 'i');

export class TeamProcess {
  readonly warRooms: WarRoomService;
  readonly handovers: HandoverService;
  private readonly sloSettings: SloConfig;
  private readonly now: () => Date;
  private readonly team: TeamManager;
  private readonly onCall: OnCallStore;
  private statuses: SloStatus[] = [];
  private lastEval = 0;
  private samples = 0;
  private handoverTimer: ReturnType<typeof setInterval> | undefined;
  private sloTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: TeamProcessOptions) {
    this.now = options.now ?? (() => new Date());
    this.sloSettings = options.settings.slo ?? SloConfigSchema.parse({});
    // Read-only views of team.json and oncall.json, like the daemon's team roles.
    this.team = new TeamManager({ stateDir: options.stateDir, seatLimit: () => null });
    this.onCall = new OnCallStore({ stateDir: options.stateDir, team: this.team });
    this.warRooms = new WarRoomService({ stateDir: options.stateDir, incidents: options.incidents, nameOf: (owner) => this.nameOf(owner), now: this.now });
    const audit = (input: AuditInput): void => {
      try {
        options.audit(input);
      } catch {
        // The audit log never stops the work.
      }
    };
    this.handovers = new HandoverService({
      stateDir: options.stateDir,
      settings: options.settings.handover ?? HandoverConfigSchema.parse({}),
      shifts: () => this.safe(() => this.onCall.shifts(), []),
      person: (deviceId) => ({ deviceId, name: this.nameOf(deviceId) }),
      incidents: () => this.safe(() => options.incidents.list(), []),
      audit: () => this.safe(() => new AuditLog({ stateDir: options.stateDir }).entries(), [] as AuditEntry[]),
      pending: options.pending,
      alerts: options.alerts,
      isAdmin: options.isAdmin,
      notify: (deviceId, text) => options.notify(this.nameOf(deviceId) + ': ' + text),
      audit_event: (event) =>
        audit({ type: 'handover', actor: event.actor, target: event.handoverId, outcome: event.step === 'send_refused' ? 'denied' : event.step === 'send_requested' ? 'pending' : 'success', detail: { step: event.step, ...(event.detail ?? {}) } }),
      ...(options.llm === undefined ? {} : { llm: options.llm }),
      ...(options.approvalTimeoutSeconds === undefined ? {} : { approvalTimeoutSeconds: options.approvalTimeoutSeconds }),
      now: this.now,
    });
  }

  private safe<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch {
      return fallback;
    }
  }

  /** A team name for a device id, else the key itself. */
  nameOf(owner: string): string {
    const member = this.safe(() => this.team.members(), []).find((m) => m.deviceId === owner);
    return member?.name ?? owner;
  }

  start(): void {
    const handover = this.options.settings.handover ?? HandoverConfigSchema.parse({});
    if (handover.enabled && this.handoverTimer === undefined) {
      this.handoverTimer = setInterval(() => void this.handovers.tick().catch(() => undefined), handover.check_seconds * 1000);
      this.handoverTimer.unref?.();
    }
    if (this.sloTimer === undefined) {
      this.sloTimer = setInterval(() => void this.sloTick().catch(() => undefined), this.sloSettings.sample_seconds * 1000);
      this.sloTimer.unref?.();
    }
  }

  stop(): void {
    if (this.handoverTimer !== undefined) clearInterval(this.handoverTimer);
    if (this.sloTimer !== undefined) clearInterval(this.sloTimer);
    this.handoverTimer = undefined;
    this.sloTimer = undefined;
  }

  // -------------------------------------------------------------------------
  // SLOs
  // -------------------------------------------------------------------------

  /** One uptime sample per uptime SLO's service, then (at most every 5 min) a fresh evaluation. */
  async sloTick(): Promise<void> {
    const load = loadSlos(this.options.stateDir);
    if (load.slos.length === 0) return;
    const now = this.now().getTime();
    const probe = this.options.probe ?? ((target: ServiceTarget) => probeService(target));
    this.samples += 1;
    for (const slo of load.slos) {
      if (slo.sli.source !== 'uptime') continue;
      const target = this.options.settings.services.find((service) => service.name === slo.service);
      if (target === undefined) continue;
      const status = await probe(target).catch(() => ({ up: false }));
      appendSample(this.options.stateDir, slo.service, { t: now, up: status.up });
      if (this.samples % PRUNE_EVERY === 0) pruneSamples(this.options.stateDir, slo.service, now, windowMs(slo.window));
    }
    if (now - this.lastEval >= SLO_EVAL_MIN_MS) await this.refreshSlos();
  }

  /** A read-only Prometheus instant query's number. */
  private async promScalar(query: string): Promise<number | undefined> {
    const tool = this.options.hub.findTool('prom_query');
    if (tool === undefined) return undefined;
    const call: McpToolCall = { tool: 'prom_query', serverId: tool.serverId, args: { query }, description: 'SLO reading (read-only)' };
    if (toolGate(tool, call, this.options.settings.triggers).needsApproval) return undefined;
    const result = await this.options.hub.callTool(call);
    if (result.isError) return undefined;
    return latestNumber(extractJson(result.text));
  }

  async refreshSlos(): Promise<SloStatus[]> {
    const hasProm = this.options.hub.findTool('prom_query') !== undefined;
    const { statuses } = await evaluateSlos({
      stateDir: this.options.stateDir,
      settings: this.sloSettings,
      ...(hasProm ? { promScalar: (query: string) => this.promScalar(query) } : {}),
      now: this.now,
    });
    this.statuses = statuses;
    this.lastEval = this.now().getTime();
    try {
      writeSloStatusCache(this.options.stateDir, statuses);
    } catch {
      // The cache is for `vigyl slo`; the daemon's copy is what deploys use.
    }
    return statuses;
  }

  /** What the error budgets add to a deploy, from the last evaluation. */
  deployBudget(): DeployBudgetCheck {
    return deployBudgetCheck(this.statuses, this.sloSettings);
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  isCommand(text: string): boolean {
    const trimmed = text.trim();
    return parseHandoverCommand(trimmed) !== undefined || parseWarRoomCommand(trimmed) !== undefined || SCORECARD.test(trimmed) || IMPACT.test(trimmed) || SLO.test(trimmed);
  }

  async command(text: string, owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[] = []): Promise<TeamProcessResult> {
    const trimmed = text.trim();
    const by = owner === undefined ? 'system' : String(owner);
    const handover = parseHandoverCommand(trimmed);
    if (handover !== undefined) return this.handoverCommand(handover, owner, delegates);
    const warroom = parseWarRoomCommand(trimmed);
    if (warroom !== undefined) {
      try {
        switch (warroom.action) {
          case 'usage':
            return { kind: 'text', ok: false, title: 'War room', text: warroom.message };
          case 'list': {
            const views = this.warRooms.views();
            return { kind: 'text', ok: true, title: 'War rooms', text: views.length === 0 ? 'No war room is open. Open one with /warroom <incident id>.' : views.map(formatWarRoom).join(NL + NL) };
          }
          case 'open':
            return this.viewResult(this.warRooms.open(warroom.incidentId, by));
          case 'claim':
            return this.viewResult(this.warRooms.claim(warroom.incidentId, warroom.task, by));
          case 'release':
            return this.viewResult(this.warRooms.release(warroom.incidentId, warroom.n, by));
          case 'status':
            return this.viewResult(this.warRooms.setStatus(warroom.incidentId, warroom.text, by));
          case 'close':
            return this.viewResult(this.warRooms.close(warroom.incidentId, by));
        }
      } catch (err) {
        if (err instanceof WarRoomError) return { kind: 'text', ok: false, title: 'War room', text: err.message };
        throw err;
      }
    }
    if (SCORECARD.test(trimmed)) return this.scorecardCommand(trimmed);
    if (IMPACT.test(trimmed)) return this.impactCommand(trimmed);
    if (SLO.test(trimmed)) {
      const statuses = await this.refreshSlos();
      const load = loadSlos(this.options.stateDir);
      const head = load.status === 'invalid' ? 'slos.json has problems: ' + load.errors.join('; ') + NL : '';
      return { kind: 'text', ok: load.status !== 'invalid', title: 'SLOs', text: head + formatSloReport(statuses) };
    }
    return { kind: 'text', ok: false, title: 'Team', text: 'Unknown command.' };
  }

  private viewResult(view: WarRoomView): TeamProcessResult {
    return { kind: 'text', ok: true, title: 'War room ' + view.incidentId, text: formatWarRoom(view) };
  }

  private handoverCommand(command: NonNullable<ReturnType<typeof parseHandoverCommand>>, owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[]): TeamProcessResult {
    const asResult = (outcome: HandoverOutcome): TeamProcessResult => outcome;
    switch (command.action) {
      case 'usage':
        return { kind: 'text', ok: false, title: 'Handover', text: command.message };
      case 'list':
        return asResult(this.handovers.listFor(owner));
      case 'show':
        return asResult(this.handovers.show(command.id, owner));
      case 'edit':
        return asResult(this.handovers.edit(command.id, command.notes, owner));
      case 'send':
        return asResult(this.handovers.requestSend(command.id, owner, delegates));
      case 'approve': {
        const claim = this.handovers.approvals.claim(command.approvalId, owner);
        if (!claim.ok) return { kind: 'text', ok: false, title: 'Handover', text: 'That send request is not waiting any more, or is not yours to approve.' };
        return asResult(this.handovers.finishSend(claim, owner));
      }
      case 'deny':
        return this.handovers.denySend(command.approvalId, owner)
          ? { kind: 'text', ok: true, title: 'Handover', text: 'Send request withdrawn; the handover stays a draft.' }
          : { kind: 'text', ok: false, title: 'Handover', text: 'That send request is not waiting any more, or is not yours.' };
    }
  }

  private scorecardCommand(text: string): TeamProcessResult {
    const id = text.split(' ').filter((word) => word !== '')[1];
    const now = this.now().getTime();
    if (id === undefined) {
      const { trends } = scorecardsFrom(this.options.stateDir, this.options.incidents.list(), now);
      return { kind: 'text', ok: true, title: 'Scorecards', text: formatTrends(trends) };
    }
    if (!isIncidentId(id)) return { kind: 'text', ok: false, title: 'Scorecard', text: 'Usage: /scorecard [incident id]' };
    const incident = this.options.incidents.get(id);
    if (incident === undefined) return { kind: 'text', ok: false, title: 'Scorecard', text: 'No incident ' + cleanIncidentText(id, 40) + '.' };
    const followUps = readFollowUps(this.options.stateDir, id);
    return { kind: 'text', ok: true, title: 'Scorecard ' + id, text: formatScorecard(scorecard(incident, followUps === undefined ? {} : { followUps })) };
  }

  private async impactCommand(text: string): Promise<TeamProcessResult> {
    const id = text.split(' ').filter((word) => word !== '')[1];
    if (id === undefined || !isIncidentId(id)) return { kind: 'text', ok: false, title: 'Impact', text: 'Usage: /impact <incident id>' };
    const incident = this.options.incidents.get(id);
    if (incident === undefined) return { kind: 'text', ok: false, title: 'Impact', text: 'No incident ' + cleanIncidentText(id, 40) + '.' };
    const config = this.options.settings.impact;
    if (config === undefined) return { kind: 'text', ok: false, title: 'Impact', text: 'Customer impact for ' + id + ': not enough data. No metrics are configured (impact in vigyl.config.json, docs/IMPACT.md).' };
    const from = Math.floor(Date.parse(incident.startedAt) / 1000);
    const end = incident.resolvedAt === undefined ? this.now().getTime() : Date.parse(incident.resolvedAt);
    const estimate = await estimateFromHub(this.options.hub, config, { from, to: Math.floor(end / 1000) }, this.options.settings.triggers);
    return { kind: 'text', ok: true, title: 'Impact ' + id, text: formatImpact(estimate, id) };
  }
}

export function teamProcessStateDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl');
}
