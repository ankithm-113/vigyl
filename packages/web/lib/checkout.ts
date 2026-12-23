/**
 * The data behind /checkout: one plain HTML form per paid plan, posted
 * straight to the billing server's POST /checkout. The billing server
 * validates the plan, email and billing period, and answers 303 to Stripe or
 * 400 with its own pricing page (including when annual billing is not offered
 * for a plan). The client reads the query only to highlight a card.
 */
import { billingBaseUrl, billingUrl } from './config';

export const PAID_PLANS = ['pro', 'team'] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export const BILLING_PERIODS = ['monthly', 'annual'] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];

/** The email limit the form enforces; RFC 5321 caps an address at 254. */
export const EMAIL_MAX_LENGTH = 254;

export interface CheckoutForm {
  plan: PaidPlan;
  action: string;
  method: 'post';
  encType: 'application/x-www-form-urlencoded';
  /** Hidden fields, sent as they are. */
  hidden: { name: 'plan'; value: PaidPlan }[];
  billing: { name: 'billing'; options: { value: BillingPeriod; checked: boolean }[] };
  email: {
    name: 'email';
    type: 'email';
    required: true;
    maxLength: number;
    autoComplete: 'email';
  };
  highlighted: boolean;
}

/**
 * ?plan= only chooses which card is highlighted. Anything but exactly "pro"
 * or "team" highlights none, and the raw value is never rendered.
 */
export function highlightedPlan(raw: string | string[] | undefined): PaidPlan | null {
  if (typeof raw !== 'string') return null;
  return (PAID_PLANS as readonly string[]).includes(raw) ? (raw as PaidPlan) : null;
}

export function checkoutForms(rawPlan: string | string[] | undefined, base: string = billingBaseUrl()): CheckoutForm[] {
  const highlighted = highlightedPlan(rawPlan);
  const action = billingUrl('/checkout', base);
  return PAID_PLANS.map((plan) => ({
    plan,
    action,
    method: 'post',
    encType: 'application/x-www-form-urlencoded',
    hidden: [{ name: 'plan', value: plan }],
    billing: {
      name: 'billing',
      options: BILLING_PERIODS.map((value) => ({ value, checked: value === 'monthly' })),
    },
    email: { name: 'email', type: 'email', required: true, maxLength: EMAIL_MAX_LENGTH, autoComplete: 'email' },
    highlighted: plan === highlighted,
  }));
}
