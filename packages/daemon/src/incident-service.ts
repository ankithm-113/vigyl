/**
 * Incidents as one service (Month 13): the store, the timeline, postmortems,
 * incident memory, stakeholder updates and the status page, behind the chat
 * command `/incident ...` and `/seen-before <text>` (app, Telegram, Slack,
 * dashboard) and `vigyl incident ...` in the terminal.
 *
 * None of these commands runs anything on the server or reaches the shell
 * path. The only write that leaves the machine is a status update, and that
 * waits for its owner's approval (status-updates.ts).
 */
import * as path from 'node:path';
import { AuditLog, audit } from './audit-log';
import { buildBadges, lastDeployFromAudit, writeBadges } from './status-badges';
import type { IncidentsConfig, StatusPageConfig } from './config';
import type { LlmProvider } from './llm';
import {
  IncidentError,
  IncidentStore,
  cleanIncidentText,
  formatIncident,
  formatIncidentLine,
  isIncidentSeverity,
  isIncidentStatus,
  isServiceName,
  writeFileAtomic,
  type CapturedAlert,
  type Incident,
  type IncidentDetails,
  type IncidentSeverity,
  type IncidentStatus,
  type OpenIncidentInput,
} from './incidents';
import { IncidentMemory, formatMatches, type SimilarMatch } from './incident-memory';
import { draftPostmortem, type PostmortemResult } from './incident-postmortem';
import { buildTimeline, formatTimeline, loadCapturedSlackMessages, timelineWindow, type TimelineAlert, type TimelineEntry } from './incident-timeline';
import {
  StatusUpdateSender,
  allTemplateUpdates,
  draftStatusUpdate,
  type ConfirmOutcome,
  type ProposedSend,
  type StatusUpdateDraft,
  type StatusUpdatePoster,
  type StatusUpdateTarget,
} from './status-updates';
import {
  buildStatusPageData,
  privateStringsFromConfig,
  renderStatusPage,
  scrubPrivate,
  writeStatusPage,
  type HealthSample,
  type StatusPageData,
} from './status-page';

const NL = String.fromCharCode(10);

export interface IncidentServiceOptions {
  workspaceRoot: string;
  incidents: IncidentsConfig;
  statusPage: StatusPageConfig;
  /** What the status page must never show: monitor hosts, MCP servers. */
  privateSource?: Parameters<typeof privateStringsFromConfig>[0];
  /** For postmortem drafts and update polish. Absent: templates and facts only. */
  llm?: LlmProvider;
  /** The daemon's history.json, for Slack messages already on this machine. */
  historyFile?: string;
  /** The live alert ring (the daemon's AlertFeed.recent). */
  liveAlerts?: () => readonly TimelineAlert[];
  poster?: StatusUpdatePoster;
  approvalTimeoutSeconds?: number;
  /** Part 3 (169, 171): told of every incident opened (earned trust, the signals at its start). Must not throw. */
  onOpened?: (incident: Incident) => void;
  now?: () => Date;
  /** Part 3 feature 149: layered memory clears the incident's short-term notes and fills team indexes. */
  onResolved?: (incident: Incident) => Promise<void>;
}

export class IncidentService {
  readonly stateDir: string;
  readonly store: IncidentStore;
  readonly memory: IncidentMemory;
  readonly sender: StatusUpdateSender;
  private readonly options: IncidentServiceOptions;
  private readonly now: () => Date;

  constructor(options: IncidentServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.stateDir = path.join(options.workspaceRoot, '.vigyl');
    this.store = new IncidentStore({ stateDir: this.stateDir, now: this.now });
    this.memory = new IncidentMemory({
      stateDir: this.stateDir,
      embeddings: options.incidents.memory.embeddings,
      ...(options.llm === undefined ? {} : { provider: options.llm }),
    });
    this.sender = new StatusUpdateSender({
      targets: {
        slackWebhookUrl: options.incidents.status_updates.slack_webhook_url,
        webhookUrl: options.incidents.status_updates.webhook_url,
      },
      store: this.store,
      stateDir: this.stateDir,
      ...(options.approvalTimeoutSeconds === undefined ? {} : { timeoutSeconds: options.approvalTimeoutSeconds }),
      ...(options.poster === undefined ? {} : { poster: options.poster }),
    });
  }

  open(input: Omit<OpenIncidentInput, 'severity'> & { severity?: IncidentSeverity }): Incident {
    const incident = this.store.open({ ...input, severity: input.severity ?? this.options.incidents.default_severity });
    audit(this.stateDir, {
      type: 'incident_opened',
      actor: input.owner,
      target: incident.id,
      outcome: 'success',
      detail: { severity: incident.severity, ...(incident.service === undefined ? {} : { service: incident.service }) },
    });
    try {
      this.options.onOpened?.(incident);
    } catch {
      // A listener never stops an incident from opening.
    }
    return incident;
  }

  get(id: string): Incident | undefined {
    return this.store.get(id);
  }

  list(): Incident[] {
    return this.store.list();
  }

  /** Change the status; resolving adds the incident to incident memory. */
  async setStatus(id: string, status: IncidentStatus, by: string, note?: string): Promise<Incident> {
    const before = this.require(id);
    const incident = this.store.setStatus(id, status, by, note);
    audit(this.stateDir, {
      type: 'incident_status_changed',
      actor: by,
      target: id,
      outcome: 'success',
      detail: { from: before.status, to: status },
    });
    if (status === 'resolved') {
      await this.memory.add(incident);
      await this.resolvedHook(incident);
    }
    return incident;
  }

  private async resolvedHook(incident: Incident): Promise<void> {
    try {
      await this.options.onResolved?.(incident);
    } catch {
      // Layered memory is a courtesy; resolving never fails because of it.
    }
  }

  setSeverity(id: string, severity: IncidentSeverity, by: string): Incident {
    const before = this.require(id);
    const incident = this.store.setSeverity(id, severity, by);
    audit(this.stateDir, {
      type: 'incident_status_changed',
      actor: by,
      target: id,
      outcome: 'success',
      detail: { severityFrom: before.severity, severityTo: severity },
    });
    return incident;
  }

  addNote(id: string, text: string, by: string): Incident {
    return this.store.addNote(id, text, by);
  }

  /** Symptoms, root cause, fix or public title. A resolved incident is re-indexed. */
  async setDetails(id: string, details: IncidentDetails, by: string): Promise<Incident> {
    const incident = this.store.setDetails(id, details, by);
    if (incident.status === 'resolved') {
      await this.memory.add(incident);
      await this.resolvedHook(incident);
    }
    return incident;
  }

  recordAlert(alert: CapturedAlert): string[] {
    return this.store.recordAlert(alert);
  }

  timeline(id: string): TimelineEntry[] {
    const incident = this.require(id);
    const lead = this.options.incidents.timeline_lead_minutes;
    const window = timelineWindow(incident, lead, this.now());
    const auditEntries = new AuditLog({ stateDir: this.stateDir }).list({ since: window.from, until: window.to });
    return buildTimeline(incident, {
      audit: auditEntries,
      alerts: this.options.liveAlerts?.() ?? [],
      slack: this.options.historyFile === undefined ? [] : loadCapturedSlackMessages(this.options.historyFile),
      leadMinutes: lead,
      now: this.now(),
    });
  }

  /** Draft the postmortem and write it (0600) to .vigyl/postmortems/<id>.md or `out`. */
  async postmortem(id: string, options: { useModel?: boolean; out?: string } = {}): Promise<PostmortemResult & { file: string }> {
    const incident = this.require(id);
    const result = await draftPostmortem(incident, this.timeline(id), {
      ...(options.useModel === false || this.options.llm === undefined ? {} : { llm: this.options.llm }),
      now: this.now(),
    });
    const file = options.out ?? path.join(this.stateDir, 'postmortems', incident.id + '.md');
    writeFileAtomic(file, result.markdown);
    return { ...result, file };
  }

  similar(text: string, limit?: number): Promise<SimilarMatch[]> {
    return this.memory.search(text, limit);
  }

  updates(id: string): StatusUpdateDraft[] {
    return allTemplateUpdates(this.require(id), this.options.incidents.status_updates.next_update_minutes, this.now());
  }

  /** A draft with the same private strings the status page hides replaced: it may go to a wider audience. */
  async draft(id: string, phase: IncidentStatus, polish = false): Promise<StatusUpdateDraft> {
    const draft = await draftStatusUpdate(this.require(id), phase, {
      ...(polish && this.options.llm !== undefined ? { llm: this.options.llm } : {}),
      nextUpdateMinutes: this.options.incidents.status_updates.next_update_minutes,
      now: this.now(),
    });
    return { ...draft, text: scrubPrivate(draft.text, this.privateStrings()) };
  }

  private privateStrings(): ReturnType<typeof privateStringsFromConfig> {
    return privateStringsFromConfig({ workspace_root: this.options.workspaceRoot, ...(this.options.privateSource ?? {}) });
  }

  /** Hold an update for its owner's approval; nothing is sent here. */
  async proposeSend(
    id: string,
    phase: IncidentStatus,
    target: StatusUpdateTarget,
    owner: string | number | undefined,
    polish = false,
  ): Promise<{ draft: StatusUpdateDraft; proposal: ProposedSend } | { error: string }> {
    const draft = await this.draft(id, phase, polish);
    const proposal = this.sender.propose({ incidentId: id, phase, target, text: draft.text }, owner);
    return 'error' in proposal ? proposal : { draft, proposal };
  }

  confirmSend(approvalId: string, owner: string | number | undefined): Promise<ConfirmOutcome> {
    return this.sender.confirm(approvalId, owner);
  }

  denySend(approvalId: string, owner: string | number | undefined): boolean {
    return this.sender.deny(approvalId, owner);
  }

  /** Build and write the static page and status.json. */
  buildStatusPage(options: { health?: readonly HealthSample[]; lastDeployAt?: string } = {}): { dir: string; data: StatusPageData; badgesDir: string } {
    const secrets = this.privateStrings();
    const data = buildStatusPageData(this.list(), this.options.statusPage, {
      now: this.now(),
      privateStrings: secrets,
      ...(options.health === undefined ? {} : { health: options.health }),
    });
    const dir = writeStatusPage(this.stateDir, renderStatusPage(data));
    // Part 2 feature 108: badges from the same scrubbed data; a deploy shows only its date.
    let lastDeployAt = options.lastDeployAt;
    if (lastDeployAt === undefined) {
      try {
        lastDeployAt = lastDeployFromAudit(new AuditLog({ stateDir: this.stateDir }).list({ type: 'command_run' }));
      } catch {
        lastDeployAt = undefined;
      }
    }
    const badgesDir = writeBadges(this.stateDir, buildBadges(data, { privateStrings: secrets, ...(lastDeployAt === undefined ? {} : { lastDeployAt }) }));
    return { dir, data, badgesDir };
  }

  private require(id: string): Incident {
    const incident = this.store.get(id);
    if (incident === undefined) throw new IncidentError('No incident ' + cleanIncidentText(id, 40) + '. Try /incident list.');
    return incident;
  }
}

// ---------------------------------------------------------------------------
// The chat command
// ---------------------------------------------------------------------------

const COMMAND = new RegExp('^/(incident|seen-before|seen_before)(@[A-Za-z0-9_]+)?( |$)', 'i');

/** True for `/incident ...` and `/seen-before ...` (Telegram spells it /seen_before). */
export function isIncidentCommand(text: string): boolean {
  return COMMAND.test(text.trim());
}

export interface IncidentCommandOutcome {
  ok: boolean;
  /** One line for a heading. */
  title: string;
  text: string;
}

export const INCIDENT_HELP = [
  '/incident open [SEV1-4] [service=<name>] <title>',
  '/incident list',
  '/incident show <id>',
  '/incident status <id> <investigating|identified|monitoring|resolved> [note]',
  '/incident severity <id> <SEV1-4>',
  '/incident note <id> <text>',
  '/incident symptoms|cause|fix|public <id> <text>',
  '/incident timeline <id>',
  '/incident updates <id>  (all four drafts)',
  '/incident update <id> <phase> [polish]',
  '/incident send <id> <phase> <slack|webhook> [polish]  (shows the text, then asks)',
  '/incident approve <approval id>   /incident deny <approval id>',
  '/seen-before <what you are seeing>',
].join(NL);

function words(text: string): string[] {
  return text.trim().split(' ').filter((word) => word !== '');
}

function rest(text: string, skip: number): string {
  return words(text).slice(skip).join(' ');
}

function ok(title: string, text: string): IncidentCommandOutcome {
  return { ok: true, title, text };
}

function refuse(text: string): IncidentCommandOutcome {
  return { ok: false, title: 'Incident', text };
}

/** Run one chat command. Never throws for a user mistake: it answers with how to fix it. */
export async function runIncidentCommand(
  service: IncidentService,
  text: string,
  owner: string | number | undefined,
): Promise<IncidentCommandOutcome> {
  const by = owner === undefined ? 'system' : String(owner);
  const parts = words(text);
  const head = (parts[0] ?? '').toLowerCase().split('@')[0] ?? '';
  try {
    if (head === '/seen-before' || head === '/seen_before') {
      const query = rest(text, 1);
      if (query === '') return refuse('Usage: /seen-before <what you are seeing>');
      return ok('Seen before?', formatMatches(await service.similar(query)));
    }
    const sub = (parts[1] ?? 'help').toLowerCase();
    const id = (parts[2] ?? '').toLowerCase();
    switch (sub) {
      case 'help':
        return ok('Incident commands', INCIDENT_HELP);
      case 'open': {
        let index = 2;
        let severity: IncidentSeverity | undefined;
        let serviceName: string | undefined;
        for (; index < parts.length; index++) {
          const word = parts[index] ?? '';
          if (severity === undefined && isIncidentSeverity(word.toUpperCase())) severity = word.toUpperCase() as IncidentSeverity;
          else if (serviceName === undefined && word.toLowerCase().startsWith('service=')) serviceName = word.slice('service='.length);
          else break;
        }
        if (serviceName !== undefined && !isServiceName(serviceName)) return refuse('A service name is letters, digits, dot, dash or underscore.');
        const title = parts.slice(index).join(' ');
        if (title === '') return refuse('Usage: /incident open [SEV1-4] [service=<name>] <title>');
        const incident = service.open({
          title,
          owner: by,
          ...(severity === undefined ? {} : { severity }),
          ...(serviceName === undefined ? {} : { service: serviceName }),
        });
        return ok('Incident opened', formatIncident(incident) + NL + NL + 'Update it with /incident status ' + incident.id + ' <status> [note]');
      }
      case 'list': {
        const incidents = service.list().slice(0, 20);
        return ok('Incidents', incidents.length === 0 ? 'No incidents yet.' : incidents.map(formatIncidentLine).join(NL));
      }
      case 'show': {
        const incident = service.get(id);
        return incident === undefined ? refuse('No incident ' + id + '.') : ok('Incident', formatIncident(incident));
      }
      case 'status': {
        const status = (parts[3] ?? '').toLowerCase();
        if (!isIncidentStatus(status)) return refuse('Usage: /incident status <id> <investigating|identified|monitoring|resolved> [note]');
        const note = rest(text, 4);
        const incident = await service.setStatus(id, status, by, note === '' ? undefined : note);
        return ok('Incident ' + incident.status, formatIncident(incident) + (status === 'resolved' ? NL + 'Added to incident memory.' : ''));
      }
      case 'severity': {
        const severity = (parts[3] ?? '').toUpperCase();
        if (!isIncidentSeverity(severity)) return refuse('Usage: /incident severity <id> <SEV1-4>');
        return ok('Severity changed', formatIncident(service.setSeverity(id, severity, by)));
      }
      case 'note':
        return ok('Note added', formatIncident(service.addNote(id, rest(text, 3), by)));
      case 'symptoms':
      case 'cause':
      case 'fix':
      case 'public': {
        const value = rest(text, 3);
        if (value === '') return refuse('Usage: /incident ' + sub + ' <id> <text>');
        const key = sub === 'cause' ? 'rootCause' : sub === 'public' ? 'publicTitle' : sub;
        return ok('Incident updated', formatIncident(await service.setDetails(id, { [key]: value }, by)));
      }
      case 'timeline':
        return ok('Timeline ' + id, formatTimeline(service.timeline(id)));
      case 'updates':
        return ok(
          'Status update drafts',
          service.updates(id).map((draft) => draft.text).join(NL + NL) + NL + NL + 'Send one with /incident send ' + id + ' <phase> <slack|webhook>',
        );
      case 'update': {
        const phase = (parts[3] ?? '').toLowerCase();
        if (!isIncidentStatus(phase)) return refuse('Usage: /incident update <id> <investigating|identified|monitoring|resolved> [polish]');
        const draft = await service.draft(id, phase, (parts[4] ?? '').toLowerCase() === 'polish');
        return ok('Status update draft', (draft.label === undefined ? '' : draft.label + NL) + draft.text);
      }
      case 'send': {
        const phase = (parts[3] ?? '').toLowerCase();
        const target = (parts[4] ?? '').toLowerCase();
        if (!isIncidentStatus(phase) || (target !== 'slack' && target !== 'webhook')) {
          return refuse('Usage: /incident send <id> <phase> <slack|webhook> [polish]');
        }
        const result = await service.proposeSend(id, phase, target, owner, (parts[5] ?? '').toLowerCase() === 'polish');
        if ('error' in result) return refuse(result.error);
        return ok(
          'Approve this status update?',
          [
            'This will be posted to ' + target + ' exactly as shown:',
            '',
            ...(result.draft.label === undefined ? [] : [result.draft.label]),
            result.proposal.text,
            '',
            'Send it: /incident approve ' + result.proposal.approvalId,
            'Drop it: /incident deny ' + result.proposal.approvalId,
            'Expires ' + new Date(result.proposal.expiresAt).toISOString().slice(11, 16) + ' UTC.',
          ].join(NL),
        );
      }
      case 'approve': {
        const outcome = await service.confirmSend(parts[2] ?? '', owner);
        return outcome.ok ? ok('Status update sent', 'Sent the ' + outcome.send.phase + ' update to ' + outcome.send.target + '.') : refuse(outcome.reason);
      }
      case 'deny':
        return service.denySend(parts[2] ?? '', owner) ? ok('Status update dropped', 'Nothing was sent.') : refuse('No such pending update of yours.');
      default:
        return refuse('Unknown incident command.' + NL + INCIDENT_HELP);
    }
  } catch (err) {
    if (err instanceof IncidentError) return refuse(err.message);
    throw err;
  }
}
