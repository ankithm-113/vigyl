/**
 * Part 3 feature 179: an x402 client behind the purchase provider interface.
 *
 * Built against x402 protocol version 2 (specs/x402-specification-v2.md and
 * specs/transports-v2/http.md in github.com/x402-foundation/x402; see
 * docs/AGENT-PAYMENTS-STATUS.md): a server answers HTTP 402 with a base64
 * PAYMENT-REQUIRED header holding { x402Version: 2, resource, accepts[] };
 * the client retries with a base64 PAYMENT-SIGNATURE header holding the
 * payment payload, and the server answers with PAYMENT-RESPONSE.
 *
 * What is built: reading a 402 into a purchase request (only the `exact`
 * scheme, only a payTo that is a listed payee, only USDC, whose 6 decimals
 * map exactly to cents), and the paid retry. What is NOT built: signing.
 * A payment payload is a signature from a wallet key; Vigyl does not hold
 * wallet keys, so the signer is an interface with no implementation shipped.
 * Without one, X402Provider.pay() refuses, which makes x402 a documented stub
 * in practice. The retry happens only from PurchaseService after the app
 * approved the purchase, like any other provider.
 */
import type { Payee } from './purchases-config';
import type { PaymentOrder, PaymentOutcome, PaymentProvider, PurchaseRequestInput } from './purchases';

export const X402_VERSION = 2;
export const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
export const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';
/** Servers should keep the header under this (transports-v2/http.md). */
export const MAX_HEADER_BYTES = 8190;

export interface X402Requirement {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface X402PaymentRequired {
  x402Version: number;
  resource: { url: string; description?: string };
  accepts: X402Requirement[];
}

const ATOMIC = new RegExp('^[0-9]{1,30}$');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Decodes and checks a PAYMENT-REQUIRED header. Undefined for anything that is not a v2 payment request. */
export function parsePaymentRequired(header: string | undefined): X402PaymentRequired | undefined {
  if (typeof header !== 'string' || header.length === 0 || header.length > MAX_HEADER_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed['x402Version'] !== X402_VERSION || !isRecord(parsed['resource']) || !Array.isArray(parsed['accepts'])) return undefined;
  const url = parsed['resource']['url'];
  if (typeof url !== 'string' || !url.startsWith('https://')) return undefined;
  const accepts: X402Requirement[] = [];
  for (const entry of parsed['accepts'].slice(0, 20)) {
    if (!isRecord(entry)) continue;
    const { scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra } = entry;
    if (typeof scheme !== 'string' || typeof network !== 'string' || typeof amount !== 'string' || !ATOMIC.test(amount) ||
        typeof asset !== 'string' || typeof payTo !== 'string' || typeof maxTimeoutSeconds !== 'number') continue;
    accepts.push({ scheme, network, amount, asset, payTo, maxTimeoutSeconds, ...(isRecord(extra) ? { extra } : {}) });
  }
  const description = parsed['resource']['description'];
  return { x402Version: X402_VERSION, resource: { url, ...(typeof description === 'string' ? { description: description.slice(0, 200) } : {}) }, accepts };
}

export interface X402Quote {
  requirement: X402Requirement;
  payee: Payee;
  amountMinor: number;
  currency: 'usd';
  resourceUrl: string;
}

/**
 * The one requirement Vigyl can pay: scheme exact, asset named USDC, a payTo
 * that is a listed payee's x402_pay_to, an amount that is a whole number of
 * cents. A reason string when there is none.
 */
export function chooseRequirement(required: X402PaymentRequired, payees: readonly Payee[]): X402Quote | string {
  for (const requirement of required.accepts) {
    if (requirement.scheme !== 'exact') continue;
    const name = requirement.extra?.['name'];
    if (typeof name !== 'string' || name.toUpperCase() !== 'USDC') continue;
    const payee = payees.find((p) => p.x402_pay_to !== undefined && p.x402_pay_to === requirement.payTo);
    if (payee === undefined) continue;
    // USDC has 6 decimals: 10000 atomic units are one cent.
    const atomic = BigInt(requirement.amount);
    if (atomic === BigInt(0) || atomic % BigInt(10000) !== BigInt(0)) continue;
    const cents = atomic / BigInt(10000);
    if (cents > BigInt(100_000_000)) continue;
    return { requirement, payee, amountMinor: Number(cents), currency: 'usd', resourceUrl: required.resource.url };
  }
  return 'No payment option in that 402 is one Vigyl can pay: it needs the exact scheme, USDC, whole cents and a payTo listed in purchases.payees.';
}

/** A purchase request for a quote. The approval card then shows the amount, payee and item like any other. */
export function quoteToRequest(quote: X402Quote, item: string, reason: string, incident?: string): PurchaseRequestInput {
  return { item, amountMinor: quote.amountMinor, currency: quote.currency, payee: quote.payee.name, reason, ...(incident === undefined ? {} : { incident }) };
}

/** Produces a PaymentPayload for a requirement. Vigyl ships none: it would need a wallet key. */
export interface X402Signer {
  sign(requirement: X402Requirement, resourceUrl: string): Promise<Record<string, unknown>>;
}

export type X402Fetch = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) =>
  Promise<{ status: number; headers: { get(name: string): string | null } }>;

export interface X402ProviderOptions {
  /** purchase id -> the quote it was requested from. */
  quotes: (purchaseId: string) => X402Quote | undefined;
  signer?: X402Signer;
  fetch?: X402Fetch;
  timeoutMs?: number;
}

export class X402Provider implements PaymentProvider {
  readonly name = 'x402';

  constructor(private readonly options: X402ProviderOptions) {}

  async pay(order: PaymentOrder): Promise<PaymentOutcome> {
    const signer = this.options.signer;
    if (signer === undefined) {
      return { ok: false, reason: 'x402 needs a wallet signer, and Vigyl ships none (docs/AGENT-PAYMENTS-STATUS.md)' };
    }
    const quote = this.options.quotes(order.purchaseId);
    // The approved order decides: the quote must still say the same thing.
    if (quote === undefined || quote.amountMinor !== order.amountMinor || quote.currency !== order.currency || quote.payee.name !== order.payee.name) {
      return { ok: false, reason: 'the x402 quote no longer matches the approved purchase' };
    }
    const payload = await signer.sign(quote.requirement, quote.resourceUrl);
    const encoded = Buffer.from(JSON.stringify({ x402Version: X402_VERSION, accepted: quote.requirement, payload }), 'utf8').toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    try {
      const response = await (this.options.fetch ?? ((url, init) => fetch(url, init)))(quote.resourceUrl, {
        method: 'GET',
        headers: { [PAYMENT_SIGNATURE_HEADER]: encoded },
        signal: controller.signal,
      });
      const settlement = response.headers.get(PAYMENT_RESPONSE_HEADER);
      let reference = 'x402';
      if (settlement !== null) {
        try {
          const parsed: unknown = JSON.parse(Buffer.from(settlement, 'base64').toString('utf8'));
          if (isRecord(parsed) && typeof parsed['transaction'] === 'string') reference = parsed['transaction'].slice(0, 200);
          if (isRecord(parsed) && parsed['success'] === false) return { ok: false, reason: 'the x402 server says settlement failed' };
        } catch {
          // An unreadable settlement header is reported by status below.
        }
      }
      if (response.status < 200 || response.status >= 300) return { ok: false, reason: 'the x402 server answered HTTP ' + response.status };
      return { ok: true, reference, status: 'settled' };
    } catch {
      return { ok: false, reason: 'the x402 server could not be reached' };
    } finally {
      clearTimeout(timer);
    }
  }
}
