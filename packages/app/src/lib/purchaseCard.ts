/**
 * Part 3 feature 179: a purchase approval, drawn as a purchase.
 *
 * The daemon (packages/daemon purchases.ts) sends a purchase as an ordinary
 * `hitl_request` whose `command` is "purchase pur_<16>" and whose description
 * reads "Pay <amount> <CODE> to <payee> for <item>. Reason: <reason>
 * (incident <id>).". There is no structured field, so the card reads that
 * line back, and only when it reads unambiguously.
 *
 * Whether a card IS a purchase depends on the command alone, never on the
 * parse: a purchase that cannot be read is still destructive-styled, still
 * needs the biometric, and is still never approvable from a notification.
 *
 * Pure, so it runs under node:test.
 */

const PURCHASE_COMMAND = new RegExp('^purchase (pur_[A-Za-z0-9_-]{16})$');
const HEAD = new RegExp('^Pay ([0-9]{1,12}(?:[.][0-9]{2})?) ([A-Z]{3}) to ([a-z0-9-]{1,40}) for ');
const INCIDENT_TAIL = new RegExp('^(.*) [(]incident ([A-Za-z0-9_.:-]{1,60})[)]$');
const SPENDS = 'it spends money: ';
const REASON_MARK = '. Reason: ';

export interface PurchaseDetails {
  purchaseId: string;
  /** "12.50 USD", exactly as the daemon formatted it. */
  amount: string;
  currency: string;
  payee: string;
  item: string;
  reason: string;
  incident?: string;
}

/** A purchase approval, by its command. */
export function purchaseIdOf(command: string | undefined): string | null {
  if (typeof command !== 'string') return null;
  const match = PURCHASE_COMMAND.exec(command);
  return match?.[1] ?? null;
}

export function isPurchaseApproval(approval: { command?: string } | undefined): boolean {
  return purchaseIdOf(approval?.command) !== null;
}

/** The fields of a purchase card, or null when the text does not read unambiguously. */
export function parsePurchase(approval: { command?: string; message: string; reasons?: readonly string[] }): PurchaseDetails | null {
  const purchaseId = purchaseIdOf(approval.command);
  if (purchaseId === null || typeof approval.message !== 'string') return null;
  const text = approval.message;
  const head = HEAD.exec(text);
  if (head === null || !text.endsWith('.')) return null;
  const [, value = '', currency = '', payee = ''] = head;
  const rest = text.slice(head[0].length, -1);
  // An item or reason that itself holds the marker could be split either way.
  const at = rest.indexOf(REASON_MARK);
  if (at <= 0 || rest.indexOf(REASON_MARK, at + 1) !== -1) return null;
  const item = rest.slice(0, at).trim();
  let reason = rest.slice(at + REASON_MARK.length).trim();
  let incident: string | undefined;
  const tail = INCIDENT_TAIL.exec(reason);
  if (tail !== null) {
    reason = (tail[1] ?? '').trim();
    incident = tail[2];
  }
  if (item === '' || reason === '') return null;
  const amount = value + ' ' + currency;
  // The daemon's own reason line names the amount and payee again: both must agree.
  const spends = (approval.reasons ?? []).find(line => line.startsWith(SPENDS));
  if (spends !== undefined && spends !== SPENDS + amount + ' to ' + payee) return null;
  return { purchaseId, amount, currency, payee, item, reason, ...(incident === undefined ? {} : { incident }) };
}
