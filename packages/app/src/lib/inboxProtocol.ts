/**
 * Part 3, feature 167: the agent inbox as the app reads it. The daemon sends
 * `/inbox` back as `{ status: 'inbox', items }` (packages/daemon inbox.ts),
 * already ranked by urgency. Only the known fields and values are kept, and
 * text is printable and capped, because it is drawn on screen and may be
 * read aloud.
 *
 * The inbox decides nothing. Approve and Deny on an item go through the
 * phone's existing paths: Approve brings up that approval's card with the
 * biometric prompt (the approval focus store, as "Approve on phone" does);
 * Deny is the ordinary deny frame. An item the phone has no card for can
 * only be opened.
 */

export const INBOX_COMMAND = '/inbox';
export const FEATURE_INBOX = 'inbox';

export type InboxKind = 'approval' | 'question' | 'decision' | 'summary';
export type InboxRisk = 'read' | 'write' | 'destructive';

export interface InboxItem {
  id: string;
  kind: InboxKind;
  title: string;
  detail: string;
  risk?: InboxRisk;
  source: string;
  createdAt: number;
  expiresAt?: number;
  urgency: number;
  approvalId?: string;
  actions: ReadonlyArray<'approve' | 'deny' | 'open'>;
}

const KINDS: readonly InboxKind[] = ['approval', 'question', 'decision', 'summary'];
const RISKS: readonly InboxRisk[] = ['read', 'write', 'destructive'];
const ACTIONS = ['approve', 'deny', 'open'] as const;
const APPROVAL_ID = new RegExp('^[A-Za-z0-9_:.-]{1,128}$');
export const MAX_INBOX_ITEMS = 100;

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  out = out.trim();
  return out.length > max ? out.slice(0, max - 3) + '...' : out;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseInboxItem(value: unknown): InboxItem | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const id = text(v.id, 200);
  const kind = KINDS.find(k => k === v.kind);
  const createdAt = finite(v.createdAt);
  const urgency = finite(v.urgency);
  if (id === '' || kind === undefined || createdAt === undefined || urgency === undefined) return null;
  const risk = RISKS.find(r => r === v.risk);
  const expiresAt = finite(v.expiresAt);
  const approvalId = typeof v.approvalId === 'string' && APPROVAL_ID.test(v.approvalId) ? v.approvalId : undefined;
  const given = Array.isArray(v.actions) ? v.actions : [];
  // Approve and Deny only on an item that names an approval; a summary only opens.
  const actions = ACTIONS.filter(a => given.includes(a) && (a === 'open' || (approvalId !== undefined && kind !== 'summary')));
  return {
    id,
    kind,
    title: text(v.title, 120),
    detail: text(v.detail, 300),
    ...(risk === undefined ? {} : { risk }),
    source: text(v.source, 40),
    createdAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    urgency,
    ...(approvalId === undefined ? {} : { approvalId }),
    actions,
  };
}

/** The items of an /inbox reply, or null when it is not one. */
export function parseInboxReply(data: unknown): InboxItem[] | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { status?: unknown; items?: unknown };
  if (d.status !== 'inbox' || !Array.isArray(d.items)) return null;
  const out: InboxItem[] = [];
  for (const raw of d.items.slice(0, MAX_INBOX_ITEMS)) {
    const item = parseInboxItem(raw);
    if (item !== null) out.push(item);
  }
  // Kept in the daemon's order (most urgent first); re-sorted only if it was not.
  return out.sort((a, b) => b.urgency - a.urgency || a.createdAt - b.createdAt);
}

/** How many items wait on a person (summaries do not). */
export function waitingCount(items: readonly InboxItem[]): number {
  return items.filter(item => item.kind !== 'summary').length;
}

/** What a tap on an inbox item may do here, given the cards this phone holds. */
export type InboxRoute =
  | { kind: 'focus'; approvalId: string; confirm: boolean }
  | { kind: 'deny'; entryId: string; approvalId: string }
  | { kind: 'unavailable'; reason: string };

/**
 * Approve: bring the card up and start the biometric prompt (never a
 * decision here). Deny: the ordinary deny frame for that card. Both need the
 * card to be on this phone, waiting.
 */
export function routeInboxAction(
  item: InboxItem,
  action: 'approve' | 'deny',
  findEntry: (approvalId: string) => { entryId: string } | null,
): InboxRoute {
  if (!item.actions.includes(action) || item.approvalId === undefined) return { kind: 'unavailable', reason: 'Nothing to ' + action + ' here.' };
  const entry = findEntry(item.approvalId);
  if (entry === null) return { kind: 'unavailable', reason: 'Approve or deny it where it was asked: this phone has no card for it.' };
  if (action === 'approve') return { kind: 'focus', approvalId: item.approvalId, confirm: true };
  return { kind: 'deny', entryId: entry.entryId, approvalId: item.approvalId };
}
