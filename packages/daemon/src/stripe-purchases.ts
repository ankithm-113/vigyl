/**
 * Part 3 feature 179: paying an approved purchase with Stripe.
 *
 * One PaymentIntent per purchase, on the operator's saved customer and
 * payment method, created and confirmed in the same call, and only ever
 * called by PurchaseService after the app approved that exact purchase.
 * The money goes to the payee's connected account (transfer_data.destination).
 * The purchase id is the idempotency key, so a retry after a timeout can
 * never charge twice.
 *
 * The secret key comes from .env (VIGYL_PURCHASES_STRIPE_KEY, through
 * config.ts) and is only ever put in the Authorization header. It is never
 * logged, never stored, and never part of an error: a refusal reports
 * Stripe's error code or type and the HTTP status, never the response body.
 *
 * No dependency on the stripe package: one form-encoded POST with fetch.
 * Tests pass a fake fetch; nothing here is called by a test against Stripe.
 */
import type { PaymentOrder, PaymentOutcome, PaymentProvider } from './purchases';
import type { PurchasesConfig } from './purchases-config';
import { X402Provider } from './x402';

export const STRIPE_API_BASE = 'https://api.stripe.com';
export const STRIPE_TIMEOUT_MS = 30_000;

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

export interface StripePurchaseOptions {
  secretKey: string;
  customer: string;
  paymentMethod: string;
  fetch?: FetchLike;
  apiBase?: string;
  timeoutMs?: number;
}

const SAFE_CODE = new RegExp('^[a-z0-9_]{1,60}$');

/**
 * The provider purchases.provider names, or undefined when it cannot pay:
 * off, 'none', Stripe without its customer, payment method or .env key.
 * x402 has no signer here, so it refuses every payment (x402.ts).
 */
export function purchaseProviderFor(config: PurchasesConfig | undefined): PaymentProvider | undefined {
  if (config === undefined || !config.enabled) return undefined;
  if (config.provider === 'stripe') {
    const stripe = config.stripe;
    if (stripe === undefined || stripe.secret_key === undefined) return undefined;
    return new StripePurchaseProvider({ secretKey: stripe.secret_key, customer: stripe.customer, paymentMethod: stripe.payment_method });
  }
  if (config.provider === 'x402') return new X402Provider({ quotes: () => undefined });
  return undefined;
}

/** The PaymentIntent form body. Exported for tests: the amount, currency and destination are the order's. */
export function paymentIntentBody(order: PaymentOrder, customer: string, paymentMethod: string): URLSearchParams {
  const body = new URLSearchParams();
  body.set('amount', String(order.amountMinor));
  body.set('currency', order.currency);
  body.set('customer', customer);
  body.set('payment_method', paymentMethod);
  body.set('confirm', 'true');
  body.set('off_session', 'true');
  body.set('description', order.description.slice(0, 300));
  body.set('metadata[vigyl_purchase]', order.purchaseId);
  body.set('metadata[vigyl_payee]', order.payee.name);
  if (order.payee.stripe_account !== undefined) body.set('transfer_data[destination]', order.payee.stripe_account);
  return body;
}

export class StripePurchaseProvider implements PaymentProvider {
  readonly name = 'stripe';
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: StripePurchaseOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async pay(order: PaymentOrder): Promise<PaymentOutcome> {
    if (order.payee.stripe_account === undefined) {
      return { ok: false, reason: 'payee ' + order.payee.name + ' has no stripe_account in purchases.payees' };
    }
    const controller = new AbortController();
    // Not unref'd: the request below waits on it.
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? STRIPE_TIMEOUT_MS);
    try {
      const response = await this.fetchFn((this.options.apiBase ?? STRIPE_API_BASE) + '/v1/payment_intents', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.options.secretKey,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': 'vigyl-purchase-' + order.purchaseId,
        },
        body: paymentIntentBody(order, this.options.customer, this.options.paymentMethod).toString(),
        signal: controller.signal,
      });
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = undefined;
      }
      const body = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
      if (!response.ok) {
        const error = (body['error'] !== null && typeof body['error'] === 'object' ? body['error'] : {}) as Record<string, unknown>;
        const code = [error['code'], error['decline_code'], error['type']].find((value) => typeof value === 'string' && SAFE_CODE.test(value));
        return { ok: false, reason: 'Stripe refused the payment (HTTP ' + response.status + (code === undefined ? '' : ', ' + String(code)) + ')' };
      }
      const id = body['id'];
      const status = body['status'];
      if (typeof id !== 'string' || typeof status !== 'string') return { ok: false, reason: 'Stripe answered without a PaymentIntent id' };
      if (status === 'succeeded' || status === 'processing') return { ok: true, reference: id.slice(0, 200), status };
      // requires_action and the rest: not charged; the operator finishes or cancels it in Stripe.
      return { ok: false, reason: 'Stripe left PaymentIntent ' + id.slice(0, 80) + ' in status ' + (SAFE_CODE.test(status) ? status : 'unknown') + '; finish or cancel it in the Stripe dashboard' };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return { ok: false, reason: aborted ? 'Stripe did not answer in time; check the Stripe dashboard before asking again' : 'Stripe could not be reached' };
    } finally {
      clearTimeout(timer);
    }
  }
}
