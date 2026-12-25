/**
 * Part 3 feature 179: agent purchases.
 *
 * An agent (or a person, with /purchase) asks to buy one thing: an item, an
 * amount, a currency, a payee, a reason and optionally the incident it
 * serves. What happens, in order:
 *
 *   1. Refused unless purchases.enabled is true and a budget is set
 *      (`vigyl purchases budget`). Off by default.
 *   2. The budget is checked BEFORE anyone is asked: the per-purchase cap,
 *      then the month's cap counting what was paid, what is being paid and
 *      what is still waiting. A request over either cap is refused and
 *      recorded; no card is shown.
 *   3. Otherwise one approval card goes to the owner's paired app devices.
 *      Only an app device may approve it (it checks a biometric first): the
 *      approval's own approver check refuses every chat (Telegram, Slack,
 *      Discord, Teams, WhatsApp), API keys and the dashboard, and
 *      channels.chat_destructive_approval does not change that.
 *   4. On the app's yes the purchase is checked again (still enabled, the
 *      same payee still allowed, the budget still has room, and the record
 *      on disk is exactly what the card showed), marked approved, and only
 *      then is the provider asked to pay, with the card's own amount,
 *      currency, payee and item. A refusal or an expiry spends nothing.
 *
 * There is no amount below which a purchase skips step 3 (correction X-12):
 * the provider is called from one place, finishApproved(), which only runs
 * on a claimed approval.
 *
 * Nothing secret is stored or logged here: no card number (a request whose
 * text looks like one is refused), no bank details, no provider key. The
 * receipt keeps the provider's own reference (a PaymentIntent id) and what
 * was paid. Records live in <workspace>/.vigyl/purchases.json (0600, written
 * atomically).
 */
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner } from './hitl';
import { logger } from './logger';
import type { AuditInput } from './audit-log';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import type { Payee, PurchasesConfig } from './purchases-config';

export const PURCHASES_FILENAME = 'purchases.json';
/** The most minor units one purchase or one month's budget may name (1,000,000.00 in a two-decimal currency). */
export const MAX_MINOR = 100_000_000;
export const MAX_ITEM_CHARS = 120;
export const MAX_REASON_CHARS = 300;
/** Records kept; the oldest finished ones go first. Pending ones are never dropped. */
export const MAX_RECORDS = 2000;

const NL = String.fromCharCode(10);
const CURRENCY = new RegExp('^[a-z]{3}$');
const INCIDENT = new RegExp('^[A-Za-z0-9_.:-]{1,60}$');
const PURCHASE_ID = new RegExp('^pur_[A-Za-z0-9_-]{16}$');
const TWO_DECIMALS = new RegExp('^[0-9]{1,9}([.][0-9]{1,2})?$');
const WHOLE = new RegExp('^[0-9]{1,12}$');

/** ISO 4217 currencies with no minor unit (Stripe's list). */
export const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);

export const PURCHASE_STATUSES = ['pending', 'approved', 'paid', 'failed', 'denied', 'expired', 'refused'] as const;
export type PurchaseStatus = (typeof PURCHASE_STATUSES)[number];

const BudgetSchema = z
  .object({
    currency: z.string().regex(CURRENCY),
    monthly_minor: z.number().int().min(0).max(MAX_MINOR),
    per_purchase_minor: z.number().int().min(0).max(MAX_MINOR),
  })
  .strict();
export type PurchaseBudget = z.infer<typeof BudgetSchema>;

const ReceiptSchema = z
  .object({
    provider: z.string().min(1).max(20),
    /** The provider's own id for the payment (a PaymentIntent id, a transaction hash). */
    reference: z.string().min(1).max(200),
    status: z.string().min(1).max(40),
    amount_minor: z.number().int().min(0).max(MAX_MINOR),
    currency: z.string().regex(CURRENCY),
    payee: z.string().min(1).max(40),
    item: z.string().min(1).max(MAX_ITEM_CHARS),
    paid_at: z.string().min(1).max(40),
  })
  .strict();
export type PurchaseReceipt = z.infer<typeof ReceiptSchema>;

const PurchaseSchema = z
  .object({
    id: z.string().regex(PURCHASE_ID),
    item: z.string().min(1).max(MAX_ITEM_CHARS),
    amount_minor: z.number().int().min(1).max(MAX_MINOR),
    currency: z.string().regex(CURRENCY),
    payee: z.string().min(1).max(40),
    reason: z.string().min(1).max(MAX_REASON_CHARS),
    incident: z.string().regex(INCIDENT).nullable(),
    requested_by: z.string().min(1).max(100),
    requested_at: z.string().min(1).max(40),
    expires_at: z.string().min(1).max(40).nullable(),
    status: z.enum(PURCHASE_STATUSES),
    /** SHA-256 over what the card showed; a record changed on disk no longer matches its approval. */
    digest: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
    decided_by: z.string().max(100).nullable(),
    decided_at: z.string().max(40).nullable(),
    receipt: ReceiptSchema.nullable(),
    /** Why it was refused or failed. Never provider response bodies. */
    note: z.string().max(300).nullable(),
  })
  .strict();
export type PurchaseRecord = z.infer<typeof PurchaseSchema>;

const PurchasesFileSchema = z
  .object({
    version: z.literal(1),
    budget: BudgetSchema.nullable(),
    purchases: z.array(PurchaseSchema),
  })
  .strict();
export type PurchasesFile = z.infer<typeof PurchasesFileSchema>;

/** What a request names. Amounts are in minor units (cents). */
export interface PurchaseRequestInput {
  item: string;
  amountMinor: number;
  currency: string;
  payee: string;
  reason: string;
  incident?: string;
}

/** What the approval holds and the provider is paid from: exactly what the card showed. */
export interface PurchaseSubject {
  purchaseId: string;
  item: string;
  amountMinor: number;
  currency: string;
  payee: string;
  digest: string;
}

export interface PaymentOrder {
  purchaseId: string;
  item: string;
  amountMinor: number;
  currency: string;
  payee: Payee;
  description: string;
}

export type PaymentOutcome = { ok: true; reference: string; status: string } | { ok: false; reason: string };

/** A way to pay. Stripe (stripe-purchases.ts), x402 (x402.ts), or a fake in tests. */
export interface PaymentProvider {
  readonly name: string;
  pay(order: PaymentOrder): Promise<PaymentOutcome>;
}

export type PurchaseRequestOutcome =
  | { ok: true; purchase: PurchaseRecord; card: ApprovalRequiredResult }
  | { ok: false; reason: string; purchase?: PurchaseRecord };

// ---- money ------------------------------------------------------------------

export function isZeroDecimal(currency: string): boolean {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase());
}

/** "12.50" in usd is 1250; "500" in jpy is 500. Undefined for anything else. */
export function parseAmount(text: string, currency: string): number | undefined {
  const value = text.trim();
  if (isZeroDecimal(currency)) {
    if (!WHOLE.test(value)) return undefined;
    const whole = Number(value);
    return Number.isSafeInteger(whole) && whole <= MAX_MINOR ? whole : undefined;
  }
  if (!TWO_DECIMALS.test(value)) return undefined;
  const [whole = '0', fraction = ''] = value.split('.');
  const minor = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR ? minor : undefined;
}

export function formatAmount(minor: number, currency: string): string {
  const code = currency.toUpperCase();
  if (isZeroDecimal(currency)) return String(minor) + ' ' + code;
  const whole = Math.trunc(minor / 100);
  const cents = String(minor % 100).padStart(2, '0');
  return whole + '.' + cents + ' ' + code;
}

// ---- secrets in text --------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Whether the text holds something shaped like a payment card number: 13 to
 * 19 digits, maybe split by spaces or hyphens, passing the Luhn check. Such
 * a request is refused so the number is never written to purchases.json.
 */
export function looksLikeCardNumber(text: string): boolean {
  let run = '';
  const check = (): boolean => run.length >= 13 && run.length <= 19 && luhn(run);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch >= '0' && ch <= '9') {
      run += ch;
      continue;
    }
    const next = text[i + 1] ?? '';
    if ((ch === ' ' || ch === '-') && run !== '' && next >= '0' && next <= '9') continue;
    if (check()) return true;
    run = '';
  }
  return check();
}

function hasControl(text: string): boolean {
  for (const ch of text) if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) return true;
  return false;
}

// ---- the file ---------------------------------------------------------------

export function purchasesPath(stateDir: string): string {
  return path.join(stateDir, PURCHASES_FILENAME);
}

export function emptyPurchasesFile(): PurchasesFile {
  return { version: 1, budget: null, purchases: [] };
}

export type LoadedPurchases = { ok: true; file: PurchasesFile } | { ok: false; reason: string };

/** A missing file is an empty one; an unreadable or invalid one refuses every purchase (fail closed). */
export function loadPurchases(stateDir: string): LoadedPurchases {
  const file = purchasesPath(stateDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, file: emptyPurchasesFile() };
    return { ok: false, reason: 'purchases.json could not be read' };
  }
  try {
    const parsed = PurchasesFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return { ok: true, file: parsed.data };
  } catch {
    // Treated below as invalid.
  }
  return { ok: false, reason: 'purchases.json is not valid: no purchase can be made until it is fixed or removed' };
}

/** Atomic and owner-only. Pending records are never dropped by the cap. */
export function savePurchases(stateDir: string, data: PurchasesFile): void {
  let purchases = data.purchases;
  if (purchases.length > MAX_RECORDS) {
    const finished = purchases.filter((p) => p.status !== 'pending' && p.status !== 'approved');
    const drop = new Set(finished.slice(0, purchases.length - MAX_RECORDS).map((p) => p.id));
    purchases = purchases.filter((p) => !drop.has(p.id));
  }
  const valid = PurchasesFileSchema.parse({ ...data, purchases });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = purchasesPath(stateDir);
  const temporary = target + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(valid, null, 2) + NL, { mode: 0o600 });
  fs.renameSync(temporary, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Windows has no mode bits to set.
  }
}

/** `vigyl purchases budget`: replaces the budget. Zero caps mean nothing can be bought. */
export function setPurchaseBudget(stateDir: string, budget: PurchaseBudget): PurchasesFile {
  const loaded = loadPurchases(stateDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const parsed = BudgetSchema.parse(budget);
  if (parsed.per_purchase_minor > parsed.monthly_minor) throw new Error('The per-purchase cap cannot be above the monthly cap.');
  const next = { ...loaded.file, budget: parsed };
  savePurchases(stateDir, next);
  return next;
}

export function purchaseDigest(p: Pick<PurchaseRecord, 'id' | 'item' | 'amount_minor' | 'currency' | 'payee' | 'reason' | 'incident'>): string {
  const canonical = JSON.stringify([p.id, p.item, p.amount_minor, p.currency, p.payee, p.reason, p.incident]);
  return createHash('sha256').update(canonical).digest('hex');
}

function monthOf(iso: string | null): string {
  return (iso ?? '').slice(0, 7);
}

/**
 * What counts against this month's cap: paid and being-paid purchases, plus
 * (when `includePending`) those still waiting for the app, except `skip`.
 */
export function committedThisMonth(file: PurchasesFile, month: string, currency: string, includePending: boolean, skip?: string): number {
  let total = 0;
  for (const p of file.purchases) {
    if (p.id === skip || p.currency !== currency) continue;
    if (p.status === 'paid' || p.status === 'approved') {
      if (monthOf(p.decided_at ?? p.requested_at) === month) total += p.amount_minor;
    } else if (includePending && p.status === 'pending' && monthOf(p.requested_at) === month) {
      total += p.amount_minor;
    }
  }
  return total;
}

/** Undefined when within budget; otherwise the reason it is not. */
export function budgetRefusal(file: PurchasesFile, amountMinor: number, currency: string, month: string, includePending: boolean, skip?: string): string | undefined {
  const budget = file.budget;
  if (budget === null) return 'No purchase budget is set (vigyl purchases budget). Nothing can be bought without one.';
  if (currency !== budget.currency) return 'The budget is in ' + budget.currency.toUpperCase() + '; this purchase is in ' + currency.toUpperCase() + '.';
  if (amountMinor > budget.per_purchase_minor) {
    return formatAmount(amountMinor, currency) + ' is over the per-purchase cap of ' + formatAmount(budget.per_purchase_minor, currency) + '.';
  }
  const committed = committedThisMonth(file, month, currency, includePending, skip);
  if (committed + amountMinor > budget.monthly_minor) {
    return formatAmount(amountMinor, currency) + ' would take this month to ' + formatAmount(committed + amountMinor, currency) +
      ', over the monthly cap of ' + formatAmount(budget.monthly_minor, currency) + '.';
  }
  return undefined;
}

// ---- the service ------------------------------------------------------------

export interface PurchaseServiceOptions {
  /** Read on every request and approval, so turning purchases off stops one already waiting. */
  config: () => PurchasesConfig;
  /** The workspace's .vigyl directory. */
  stateDir: string;
  /** The configured provider, or undefined when none can pay. Never called before an approval. */
  provider: () => PaymentProvider | undefined;
  /** The owner's paired app devices (daemon.appApprovers()). The only ones who may approve. */
  appApprovers: () => readonly ApprovalDelegate[];
  /** Shows the card on those devices (AppApprovalRoute.push). */
  push?: (card: ApprovalRequiredResult, requestedBy: string) => void;
  audit?: (input: AuditInput) => void;
  now?: () => number;
}

export class PurchaseService {
  private readonly store: ApprovalStore<PurchaseSubject>;
  /** Live approval id -> purchase id. In memory only: a restart expires every waiting card. */
  private readonly approvalIds = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly options: PurchaseServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.store = new ApprovalStore<PurchaseSubject>(options.config().approval_timeout_seconds, (subject) =>
      'purchase ' + subject.purchaseId + ': ' + formatAmount(subject.amountMinor, subject.currency) + ' to ' + subject.payee);
  }

  /** Is this approval id one of ours (waiting or expired)? */
  owns(approvalId: string): boolean {
    return this.approvalIds.has(approvalId);
  }

  /** Still waiting for the app (for daemon.approvalRisk: a purchase is always destructive). */
  isPending(approvalId: string): boolean {
    return this.approvalIds.has(approvalId) && this.store.peek(approvalId) !== undefined;
  }

  /**
   * Only a paired app device still on the list may approve. A chat id (a
   * number), a prefixed owner ('slack:...', 'api:...', 'dashboard:local') or
   * no owner at all is refused, whatever channels.chat_destructive_approval says.
   */
  isAppDevice(owner: ApprovalOwner | undefined): boolean {
    if (typeof owner !== 'string' || owner === '' || owner.includes(':')) return false;
    let devices: readonly ApprovalDelegate[];
    try {
      devices = this.options.appApprovers();
    } catch {
      return false;
    }
    return devices.some((device) => {
      if (String(device.owner) !== owner) return false;
      try {
        return device.stillAllowed === undefined ? true : device.stillAllowed() === true;
      } catch {
        return false;
      }
    });
  }

  private audit(step: string, purchase: Pick<PurchaseRecord, 'id' | 'amount_minor' | 'currency' | 'payee' | 'item'>, actor: string, outcome: AuditInput['outcome'], extra: Record<string, unknown> = {}): void {
    try {
      this.options.audit?.({
        type: 'purchase',
        actor,
        target: purchase.id,
        outcome,
        detail: { step, amount_minor: purchase.amount_minor, currency: purchase.currency, payee: purchase.payee, item: purchase.item, ...extra },
      });
    } catch (err) {
      logger.warn('Purchase audit failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private validate(input: PurchaseRequestInput, config: PurchasesConfig): string | undefined {
    const item = typeof input.item === 'string' ? input.item.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (item === '' || item.length > MAX_ITEM_CHARS) return 'Name the item in 1 to ' + MAX_ITEM_CHARS + ' characters.';
    if (reason === '' || reason.length > MAX_REASON_CHARS) return 'Give the reason in 1 to ' + MAX_REASON_CHARS + ' characters.';
    if (typeof input.currency !== 'string' || !CURRENCY.test(input.currency)) return 'The currency is a three-letter code such as usd.';
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 1 || input.amountMinor > MAX_MINOR) return 'The amount must be a positive whole number of minor units.';
    if (input.incident !== undefined && !INCIDENT.test(input.incident)) return 'The incident id is 1 to 60 of A-Z, a-z, 0-9 and _.:-';
    if (!config.payees.some((payee) => payee.name === input.payee)) {
      return 'The payee "' + String(input.payee).slice(0, 40) + '" is not in purchases.payees. Only listed payees can be paid.';
    }
    for (const text of [item, reason, input.incident ?? '']) {
      if (hasControl(text)) return 'The request has control characters in it.';
      // Never let a card number reach purchases.json or the audit log.
      if (looksLikeCardNumber(text)) return 'The request contains what looks like a card number. Vigyl never takes card details: the card stays with the payment provider.';
    }
    return undefined;
  }

  /**
   * Ask to buy. Refusals (off, invalid, no budget, over a cap) are returned,
   * and recorded when the request itself was valid; nothing is shown in the
   * app for them and nothing is paid.
   */
  request(input: PurchaseRequestInput, requestedBy: string): PurchaseRequestOutcome {
    const config = this.options.config();
    if (!config.enabled) return { ok: false, reason: 'Agent purchases are off. They are turned on with purchases.enabled in vigyl.config.json (docs/AGENT-PURCHASES.md).' };
    const invalid = this.validate(input, config);
    if (invalid !== undefined) return { ok: false, reason: invalid };
    const loaded = loadPurchases(this.options.stateDir);
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
    this.sweep(loaded.file);

    const now = this.now();
    const id = 'pur_' + randomBytes(12).toString('base64url');
    const base = {
      id,
      item: input.item.trim(),
      amount_minor: input.amountMinor,
      currency: input.currency,
      payee: input.payee,
      reason: input.reason.trim(),
      incident: input.incident ?? null,
    };
    const by = String(requestedBy).slice(0, 100) || 'system';
    const record: PurchaseRecord = {
      ...base,
      requested_by: by,
      requested_at: new Date(now).toISOString(),
      expires_at: null,
      status: 'pending',
      digest: purchaseDigest(base),
      decided_by: null,
      decided_at: null,
      receipt: null,
      note: null,
    };

    // The hard caps, before anyone is asked.
    const refusal = budgetRefusal(loaded.file, record.amount_minor, record.currency, monthOf(record.requested_at), true);
    if (refusal !== undefined) {
      const refused: PurchaseRecord = { ...record, status: 'refused', note: refusal, decided_by: 'budget', decided_at: record.requested_at };
      savePurchases(this.options.stateDir, { ...loaded.file, purchases: [...loaded.file.purchases, refused] });
      this.audit('refused', refused, by, 'denied', { reason: refusal });
      return { ok: false, reason: 'Purchase refused: ' + refusal + ' Nothing was paid.', purchase: refused };
    }

    const subject: PurchaseSubject = {
      purchaseId: id,
      item: record.item,
      amountMinor: record.amount_minor,
      currency: record.currency,
      payee: record.payee,
      digest: record.digest,
    };
    const description = describePurchase(record);
    const approval = this.store.create(
      subject,
      ['it spends money: ' + formatAmount(record.amount_minor, record.currency) + ' to ' + record.payee, 'a purchase is approved only in the Vigyl app'],
      undefined,
      [],
      (claimer) => this.isAppDevice(claimer),
    );
    this.approvalIds.set(approval.id, id);
    const pending: PurchaseRecord = { ...record, expires_at: new Date(approval.expiresAt).toISOString() };
    savePurchases(this.options.stateDir, { ...loaded.file, purchases: [...loaded.file.purchases, pending] });
    this.audit('requested', pending, by, 'pending', { reason: pending.reason, ...(pending.incident === null ? {} : { incident: pending.incident }) });

    const card: ApprovalRequiredResult = {
      status: 'approval_required',
      approvalId: approval.id,
      command: 'purchase ' + id,
      description,
      // Destructive-class: a chat can never approve it.
      isDestructive: true,
      expiresAt: approval.expiresAt,
      reasons: approval.reasons,
    };
    try {
      this.options.push?.(card, by);
    } catch (err) {
      logger.warn('Could not show the purchase in the app', { reason: err instanceof Error ? err.message : String(err) });
    }
    return { ok: true, purchase: pending, card };
  }

  /**
   * The app's yes. Undefined when the id is not a purchase's (the daemon then
   * tries its other stores). Every refusal says that nothing was paid.
   */
  async approve(approvalId: string, owner: ApprovalOwner | undefined): Promise<CommandResult | undefined> {
    const purchaseId = this.approvalIds.get(approvalId);
    if (purchaseId === undefined) return undefined;
    const actor = owner === undefined ? 'unknown' : String(owner);
    const claim = this.store.claim(approvalId, owner);
    if (!claim.ok) {
      if (claim.failure === 'expired' || claim.failure === 'unknown') {
        this.approvalIds.delete(approvalId);
        this.finish(purchaseId, 'expired', actor, 'The approval expired before it was given.');
        return { status: 'rejected', reason: 'That purchase approval expired. Nothing was paid.' };
      }
      logger.warn('Purchase approval refused: not an app device', { purchaseId, got: actor });
      return { status: 'rejected', reason: 'Only the Vigyl app (with its biometric check) can approve a purchase. It is still waiting there. Nothing was paid.' };
    }
    this.approvalIds.delete(approvalId);
    return this.finishApproved(claim.approval.subject, actor);
  }

  /** The only caller of provider.pay(). Reached only from a claimed approval. */
  private async finishApproved(subject: PurchaseSubject, actor: string): Promise<CommandResult> {
    const config = this.options.config();
    const loaded = loadPurchases(this.options.stateDir);
    if (!loaded.ok) return { status: 'rejected', reason: loaded.reason + ' Nothing was paid.' };
    const file = loaded.file;
    const record = file.purchases.find((p) => p.id === subject.purchaseId);
    const refuse = (note: string): CommandResult => {
      if (record !== undefined && record.status === 'pending') this.finish(record.id, 'refused', actor, note);
      if (record !== undefined) this.audit('refused', record, actor, 'denied', { reason: note });
      return { status: 'rejected', reason: 'Purchase not made: ' + note + ' Nothing was paid.' };
    };
    if (record === undefined || record.status !== 'pending') return { status: 'rejected', reason: 'That purchase is no longer waiting. Nothing was paid.' };
    // What is paid is what the card showed: the record must still hash to it.
    if (record.digest !== subject.digest || purchaseDigest(record) !== subject.digest ||
        record.amount_minor !== subject.amountMinor || record.currency !== subject.currency || record.payee !== subject.payee || record.item !== subject.item) {
      return refuse('the purchase record changed after the card was shown.');
    }
    if (!config.enabled) return refuse('purchases were turned off after it was requested.');
    const payee = config.payees.find((p) => p.name === subject.payee);
    if (payee === undefined) return refuse('the payee is no longer in purchases.payees.');
    const over = budgetRefusal(file, subject.amountMinor, subject.currency, new Date(this.now()).toISOString().slice(0, 7), false, record.id);
    if (over !== undefined) return refuse(over);
    const provider = this.options.provider();
    if (provider === undefined) return refuse('no payment provider is configured (purchases.provider).');

    // Marked before paying: a crash while paying leaves it counted against the
    // budget and never paid twice (the provider gets the purchase id as its idempotency key).
    const decidedAt = new Date(this.now()).toISOString();
    this.update(record.id, (p) => ({ ...p, status: 'approved', decided_by: actor.slice(0, 100), decided_at: decidedAt }));
    this.audit('approved', record, actor, 'success');

    let outcome: PaymentOutcome;
    try {
      outcome = await provider.pay({
        purchaseId: subject.purchaseId,
        item: subject.item,
        amountMinor: subject.amountMinor,
        currency: subject.currency,
        payee,
        description: 'Vigyl purchase ' + subject.purchaseId + ': ' + subject.item,
      });
    } catch (err) {
      outcome = { ok: false, reason: 'the provider call failed (' + (err instanceof Error ? err.name : 'error') + ')' };
    }
    if (!outcome.ok) {
      const note = outcome.reason.slice(0, 300);
      this.update(record.id, (p) => ({ ...p, status: 'failed', note }));
      this.audit('failed', record, actor, 'failure', { provider: provider.name, reason: note });
      return { status: 'tool_result', tool: 'purchase', description: 'Purchase failed', text: 'The payment did not go through: ' + note + '. Nothing was charged by Vigyl; check ' + provider.name + ' if unsure.', isError: true };
    }
    const receipt: PurchaseReceipt = {
      provider: provider.name.slice(0, 20),
      reference: outcome.reference.slice(0, 200),
      status: outcome.status.slice(0, 40),
      amount_minor: subject.amountMinor,
      currency: subject.currency,
      payee: subject.payee,
      item: subject.item,
      paid_at: new Date(this.now()).toISOString(),
    };
    this.update(record.id, (p) => ({ ...p, status: 'paid', receipt }));
    this.audit('paid', record, actor, 'success', { provider: receipt.provider, reference: receipt.reference, status: receipt.status });
    return { status: 'tool_result', tool: 'purchase', description: 'Purchase made', text: formatReceipt(record.id, receipt), isError: false };
  }

  /** Discarding spends nothing, so the requester's chat may deny too. */
  deny(approvalId: string, owner: ApprovalOwner | undefined): boolean {
    const purchaseId = this.approvalIds.get(approvalId);
    if (purchaseId === undefined) return false;
    if (!this.store.deny(approvalId, owner)) return false;
    this.approvalIds.delete(approvalId);
    this.finish(purchaseId, 'denied', owner === undefined ? 'unknown' : String(owner), 'Denied.');
    return true;
  }

  private update(id: string, change: (p: PurchaseRecord) => PurchaseRecord): void {
    const loaded = loadPurchases(this.options.stateDir);
    if (!loaded.ok) throw new Error(loaded.reason);
    savePurchases(this.options.stateDir, { ...loaded.file, purchases: loaded.file.purchases.map((p) => (p.id === id ? change(p) : p)) });
  }

  private finish(id: string, status: 'denied' | 'expired' | 'refused', actor: string, note: string): void {
    try {
      const loaded = loadPurchases(this.options.stateDir);
      if (!loaded.ok) return;
      const record = loaded.file.purchases.find((p) => p.id === id);
      if (record === undefined || record.status !== 'pending') return;
      this.update(id, (p) => ({ ...p, status, decided_by: actor.slice(0, 100), decided_at: new Date(this.now()).toISOString(), note }));
      if (status !== 'refused') this.audit(status, record, actor, 'denied');
    } catch (err) {
      logger.warn('Could not record the purchase decision', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Waiting records whose card is gone (expired, or lost to a restart) become
   * expired. Changes `file` in place and saves when anything changed.
   */
  private sweep(file: PurchasesFile): void {
    const live = new Set<string>();
    for (const [approvalId, purchaseId] of this.approvalIds) {
      if (this.store.peek(approvalId) !== undefined) live.add(purchaseId);
      else this.approvalIds.delete(approvalId);
    }
    let changed = false;
    const at = new Date(this.now()).toISOString();
    file.purchases = file.purchases.map((p) => {
      if (p.status !== 'pending' || live.has(p.id)) return p;
      changed = true;
      this.audit('expired', p, 'system', 'denied');
      return { ...p, status: 'expired', decided_by: 'system', decided_at: at, note: 'The approval expired before it was given.' };
    });
    if (changed) savePurchases(this.options.stateDir, file);
  }

  /** Everything recorded, newest first, after expiring stale cards. */
  list(): { file?: PurchasesFile; error?: string } {
    const loaded = loadPurchases(this.options.stateDir);
    if (!loaded.ok) return { error: loaded.reason };
    this.sweep(loaded.file);
    return { file: loaded.file };
  }

  /** `/purchases`: the budget, what is waiting and the receipts. */
  command(): CommandResult {
    const listed = this.list();
    const text = listed.file === undefined ? listed.error ?? 'No purchases.' : formatPurchases(listed.file, this.options.config(), new Date(this.now()));
    return { status: 'tool_result', tool: 'purchases', description: 'Purchases', text, isError: listed.file === undefined };
  }

  /** Daemon shutdown: waiting cards are dropped; their records expire on the next read. */
  clear(): number {
    this.approvalIds.clear();
    return this.store.clear();
  }
}

export function describePurchase(p: Pick<PurchaseRecord, 'item' | 'amount_minor' | 'currency' | 'payee' | 'reason' | 'incident'>): string {
  return 'Pay ' + formatAmount(p.amount_minor, p.currency) + ' to ' + p.payee + ' for ' + p.item + '. Reason: ' + p.reason +
    (p.incident === null ? '' : ' (incident ' + p.incident + ')') + '.';
}

export function formatReceipt(id: string, receipt: PurchaseReceipt): string {
  return [
    'Receipt for ' + id,
    'Paid: ' + formatAmount(receipt.amount_minor, receipt.currency) + ' to ' + receipt.payee,
    'Item: ' + receipt.item,
    'Provider: ' + receipt.provider + ' (' + receipt.reference + ', ' + receipt.status + ')',
    'At: ' + receipt.paid_at,
  ].join(NL);
}

export function formatPurchases(file: PurchasesFile, config: PurchasesConfig, now: Date): string {
  const lines: string[] = [];
  lines.push('Agent purchases: ' + (config.enabled ? 'on (' + config.provider + ')' : 'off'));
  if (file.budget === null) lines.push('Budget: none set (nothing can be bought).');
  else {
    const month = now.toISOString().slice(0, 7);
    const spent = committedThisMonth(file, month, file.budget.currency, false);
    lines.push('Budget: ' + formatAmount(file.budget.monthly_minor, file.budget.currency) + ' a month, ' +
      formatAmount(file.budget.per_purchase_minor, file.budget.currency) + ' a purchase; ' + formatAmount(spent, file.budget.currency) + ' committed in ' + month + '.');
  }
  const recent = [...file.purchases].reverse().slice(0, 20);
  if (recent.length === 0) lines.push('No purchases yet.');
  for (const p of recent) {
    lines.push('- ' + p.id + ' ' + p.status + ': ' + formatAmount(p.amount_minor, p.currency) + ' to ' + p.payee + ' for ' + p.item +
      (p.receipt === null ? '' : ' [receipt ' + p.receipt.provider + ' ' + p.receipt.reference + ']') + (p.note === null ? '' : ' (' + p.note + ')'));
  }
  return lines.join(NL);
}

// ---- /purchase and /purchases -------------------------------------------------

export type PurchaseCommand =
  | { kind: 'list' }
  | { kind: 'request'; input: PurchaseRequestInput }
  | { kind: 'usage'; message: string };

export const PURCHASE_USAGE = 'Usage: /purchase <amount> <currency> <payee> <item> -- <reason> [incident:<id>]. Example: /purchase 12.50 usd certs-vendor wildcard certificate -- the cert expires tonight incident:INC-42';

/**
 * "/purchases" lists; "/purchase 12.50 usd <payee> <item words> -- <reason words>"
 * asks. An "incident:<id>" word in the reason names the incident.
 */
export function parsePurchaseCommand(text: string): PurchaseCommand | undefined {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '/purchases' || lower.startsWith('/purchases ')) return { kind: 'list' };
  if (lower !== '/purchase' && !lower.startsWith('/purchase ')) return undefined;
  const rest = trimmed.slice('/purchase'.length).trim();
  const split = rest.indexOf(' -- ');
  if (split === -1) return { kind: 'usage', message: PURCHASE_USAGE };
  const head = rest.slice(0, split).trim().split(' ').filter((word) => word !== '');
  const reasonWords = rest.slice(split + 4).trim().split(' ').filter((word) => word !== '');
  const [amountText, currencyText, payee, ...itemWords] = head;
  if (amountText === undefined || currencyText === undefined || payee === undefined || itemWords.length === 0) return { kind: 'usage', message: PURCHASE_USAGE };
  const currency = currencyText.toLowerCase();
  const amountMinor = parseAmount(amountText, currency);
  if (amountMinor === undefined || !CURRENCY.test(currency)) return { kind: 'usage', message: 'The amount is like 12.50 (or a whole number for a currency without cents), and the currency a code such as usd. ' + PURCHASE_USAGE };
  let incident: string | undefined;
  const reason = reasonWords.filter((word) => {
    if (word.toLowerCase().startsWith('incident:') && incident === undefined) {
      incident = word.slice('incident:'.length);
      return false;
    }
    return true;
  }).join(' ');
  return {
    kind: 'request',
    input: { item: itemWords.join(' '), amountMinor, currency, payee, reason, ...(incident === undefined || incident === '' ? {} : { incident }) },
  };
}
