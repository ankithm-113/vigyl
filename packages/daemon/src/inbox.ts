/**
 * Part 3, feature 167: the agent inbox. One feed of everything the agents
 * need from a person, ranked by urgency:
 *
 *   - approvals: every pending approval in every store, with its risk read
 *     through daemon.approvalRisk (the same reading the channel rules use);
 *   - questions: an input-required A2A or API task (an approval owned by an
 *     api: caller) and a workflow waiting on a step;
 *   - decisions: a policy suggestion, the first step of a runbook (a
 *     playbook start);
 *   - summaries: handovers and postmortems from the last inbox.summary_days.
 *
 * The inbox is a view. It answers nothing: an Approve or Deny in the app
 * sends the existing approve or deny frame with the approval id, so the
 * approval store's owner check, the biometric gate and the channel rules
 * decide exactly as they do for a card from a command. The dashboard copy is
 * read-only.
 *
 * Who sees what: an approval is listed for the viewer it belongs to (its
 * owner, a delegate still allowed to act, or anyone the approval's approver
 * check lets in) and for the local operator's dashboard session. Another
 * device's approvals are not shown to it.
 */
import type { ApprovalDelegate, ApprovalOwner, ApproverCheck } from './hitl';
import { API_OWNER_PREFIX } from './hitl';
import { escapeHtml } from './dashboard-shared';

export type InboxKind = 'approval' | 'question' | 'decision' | 'summary';
export type InboxRisk = 'read' | 'write' | 'destructive';

/** One pending approval as a store holds it, plus where it came from. */
export interface InboxApprovalInput {
  id: string;
  /** commands, tools, ci_heal, workflows, runbooks, grants, schedules, handovers, suggestions, gui, ... */
  store: string;
  what: string;
  reasons: readonly string[];
  requestedAt: number;
  expiresAt: number;
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  approvers?: ApproverCheck;
  /** A runbook step's index (0 is the playbook start). */
  step?: number;
}

export interface InboxSummaryInput {
  id: string;
  kind: 'handover' | 'postmortem';
  title: string;
  at: number;
  /** Who may read it; undefined: the operator only. */
  readableBy?: (viewer: ApprovalOwner) => boolean;
}

export interface InboxIncident {
  id: string;
  severity: string;
  status: string;
}

/** What the daemon hands the inbox. Each list is read when the inbox is built. */
export interface InboxSources {
  approvals(): readonly InboxApprovalInput[];
  /** daemon.approvalRisk: undefined (no longer pending, or unclear) counts as destructive. */
  risk(approvalId: string): InboxRisk | undefined;
  summaries?(): readonly InboxSummaryInput[];
  incidents?(): readonly InboxIncident[];
}

export interface InboxItem {
  id: string;
  kind: InboxKind;
  title: string;
  detail: string;
  /** Approvals, questions and decisions only. */
  risk?: InboxRisk;
  source: string;
  createdAt: number;
  expiresAt?: number;
  urgency: number;
  /** What the app may offer. approve/deny send the existing frames; open just shows it. */
  actions: ReadonlyArray<'approve' | 'deny' | 'open'>;
  /** Set on approvals: the id the approve and deny frames carry. */
  approvalId?: string;
}

/** The dashboard's token session: sees every item (read-only). */
export const INBOX_OPERATOR = 'dashboard:local';

const RISK_WEIGHT: Readonly<Record<InboxRisk, number>> = { destructive: 50, write: 30, read: 10 };
const KIND_WEIGHT: Readonly<Record<InboxKind, number>> = { approval: 20, question: 15, decision: 10, summary: 0 };
const SEVERITY_WEIGHT: Readonly<Record<string, number>> = { SEV1: 40, SEV2: 25, SEV3: 10, SEV4: 0 };
/** Age counts up to this many points (one per four minutes, up to an hour), so it never lifts a write above a destructive. */
const MAX_AGE_POINTS = 15;
/** An approval that expires within this window jumps up. */
export const EXPIRING_SOON_MS = 2 * 60 * 1000;

function mayView(approval: InboxApprovalInput, viewer: ApprovalOwner): boolean {
  if (String(viewer) === INBOX_OPERATOR) return true;
  if (approval.approvers !== undefined) {
    try {
      return approval.approvers(viewer) === true;
    } catch {
      return false;
    }
  }
  if (approval.owner === undefined) return true;
  if (String(approval.owner) === String(viewer)) return true;
  for (const delegate of approval.delegates ?? []) {
    if (String(delegate.owner) !== String(viewer)) continue;
    try {
      if (delegate.stillAllowed === undefined || delegate.stillAllowed() === true) return true;
    } catch {
      // fails closed
    }
  }
  return false;
}

/** Approval, question or decision, from where it came from. */
export function kindOf(approval: InboxApprovalInput): Exclude<InboxKind, 'summary'> {
  if (typeof approval.owner === 'string' && approval.owner.startsWith(API_OWNER_PREFIX)) return 'question';
  if (approval.store === 'workflows') return 'question';
  if (approval.store === 'suggestions') return 'decision';
  if (approval.store === 'runbooks' && approval.step === 0) return 'decision';
  return 'approval';
}

/** The worst open incident's weight, 0 with none. */
function incidentBoost(incidents: readonly InboxIncident[]): number {
  let best = 0;
  for (const incident of incidents) {
    if (incident.status === 'resolved') continue;
    best = Math.max(best, SEVERITY_WEIGHT[incident.severity] ?? 0);
  }
  return best;
}

export function urgencyOf(input: { kind: InboxKind; risk?: InboxRisk; createdAt: number; expiresAt?: number }, now: number, boost: number): number {
  let score = KIND_WEIGHT[input.kind];
  if (input.kind !== 'summary') {
    score += RISK_WEIGHT[input.risk ?? 'destructive'];
    // An open incident makes everything that waits on a person more urgent.
    score += boost;
    if (input.expiresAt !== undefined && input.expiresAt - now <= EXPIRING_SOON_MS) score += 20;
    // A summary waits on nobody, so its age does not lift it above anything that does.
    const ageMinutes = Math.max(0, (now - input.createdAt) / 60_000);
    score += Math.min(MAX_AGE_POINTS, Math.floor(ageMinutes / 4));
  }
  return score;
}

function printable(text: string, max: number): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f) ? ' ' : char;
  }
  out = out.trim();
  return out.length > max ? out.slice(0, max - 3) + '...' : out;
}

export interface BuildInboxOptions {
  now?: number;
  maxItems?: number;
  summaryDays?: number;
}

/** The viewer's inbox, most urgent first (ties: oldest first). */
export function buildInbox(sources: InboxSources, viewer: ApprovalOwner, options: BuildInboxOptions = {}): InboxItem[] {
  const now = options.now ?? Date.now();
  const boost = incidentBoost(sources.incidents?.() ?? []);
  const items: InboxItem[] = [];
  for (const approval of sources.approvals()) {
    if (approval.expiresAt <= now) continue;
    if (!mayView(approval, viewer)) continue;
    const kind = kindOf(approval);
    const risk = sources.risk(approval.id) ?? 'destructive';
    const item: Omit<InboxItem, 'urgency'> = {
      id: 'approval:' + approval.id,
      kind,
      title: printable(approval.what, 120) || 'An approval',
      detail: printable(approval.reasons.join('; '), 300),
      risk,
      source: approval.store,
      createdAt: approval.requestedAt,
      expiresAt: approval.expiresAt,
      actions: ['approve', 'deny'],
      approvalId: approval.id,
    };
    items.push({ ...item, urgency: urgencyOf(item, now, boost) });
  }
  const cutoff = now - (options.summaryDays ?? 7) * 86_400_000;
  for (const summary of sources.summaries?.() ?? []) {
    if (summary.at < cutoff) continue;
    const readable = String(viewer) === INBOX_OPERATOR || (summary.readableBy !== undefined && summary.readableBy(viewer));
    if (!readable) continue;
    const item: Omit<InboxItem, 'urgency'> = {
      id: summary.kind + ':' + summary.id,
      kind: 'summary',
      title: printable(summary.title, 120),
      detail: summary.kind === 'handover' ? 'Shift handover' : 'Postmortem draft',
      source: summary.kind === 'handover' ? 'handovers' : 'postmortems',
      createdAt: summary.at,
      actions: ['open'],
    };
    items.push({ ...item, urgency: urgencyOf(item, now, boost) });
  }
  items.sort((a, b) => b.urgency - a.urgency || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return items.slice(0, options.maxItems ?? 100);
}

/** The inbox in a few lines, for a chat or for the app's message. */
export function inboxText(items: readonly InboxItem[]): string {
  if (items.length === 0) return 'Nothing needs you right now.';
  const NL = String.fromCharCode(10);
  const waiting = items.filter((i) => i.kind !== 'summary').length;
  const lines = [waiting === 0 ? 'Nothing is waiting on you; ' + items.length + ' recent summaries.' : waiting + ' waiting on you:'];
  for (const item of items.slice(0, 10)) {
    lines.push('- [' + item.kind + (item.risk === undefined ? '' : ', ' + item.risk) + '] ' + item.title);
  }
  return lines.join(NL);
}

/** The dashboard's read-only copy. Approving is done in the app (or a chat, for writes). */
export function renderInboxBody(items: readonly InboxItem[], now: number = Date.now()): string {
  const rows = items.map((item) => {
    const waited = Math.max(0, Math.round((now - item.createdAt) / 60_000));
    return [
      '<div class="row">',
      '<div class="meta">' + escapeHtml(item.kind) + (item.risk === undefined ? '' : ' &middot; ' + escapeHtml(item.risk)) + ' &middot; ' + escapeHtml(item.source) + ' &middot; ' + waited + ' min</div>',
      '<div>' + escapeHtml(item.title) + '</div>',
      item.detail === '' ? '' : '<div class="meta">' + escapeHtml(item.detail) + '</div>',
      '</div>',
    ].join('');
  });
  return [
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Agent inbox</h1>',
    '<p class="note">Everything waiting on a person, most urgent first. Read-only here: approve or deny in the Vigyl app (destructive requests need its fingerprint check) or, for writes, in a chat.</p>',
    rows.length === 0 ? '<p>Nothing needs you right now.</p>' : rows.join(String.fromCharCode(10)),
  ].join(String.fromCharCode(10));
}
