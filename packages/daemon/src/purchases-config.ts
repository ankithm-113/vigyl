/**
 * Part 3 feature 179: the `purchases` block of vigyl.config.json.
 *
 * Off by default. There is no setting for an amount below which a purchase
 * is approved without a person (correction X-12): the block is strict, so a
 * key such as auto_approve_below makes the whole config invalid instead of
 * being ignored. Budgets are not here: they live in .vigyl/purchases.json,
 * set with `vigyl purchases budget`, so the daemon reads them fresh on every
 * request and a config reload cannot raise them by accident.
 *
 * The Stripe secret key is never in this file. config.ts refuses
 * purchases.stripe.secret_key in vigyl.config.json and fills it from .env
 * (VIGYL_PURCHASES_STRIPE_KEY). The customer and payment method are Stripe
 * ids (cus_..., pm_...), not card details: the card itself stays in Stripe.
 */
import { z } from 'zod';

export const PURCHASES_STRIPE_KEY_ENV = 'VIGYL_PURCHASES_STRIPE_KEY';

const PAYEE_NAME = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');
const STRIPE_ACCOUNT = new RegExp('^acct_[A-Za-z0-9]{6,64}$');
const STRIPE_CUSTOMER = new RegExp('^cus_[A-Za-z0-9]{6,64}$');
const STRIPE_PAYMENT_METHOD = new RegExp('^pm_[A-Za-z0-9]{6,64}$');
// An EVM address or another chain's account string; checked loosely, matched exactly.
const X402_PAY_TO = new RegExp('^[A-Za-z0-9:_.-]{8,128}$');

export const PayeeSchema = z
  .object({
    /** How requests name the payee. */
    name: z.string().regex(PAYEE_NAME, 'payee names are 1 to 40 of a-z, 0-9 and -'),
    description: z.string().trim().min(1).max(200).optional(),
    /** The payee's Stripe connected account: the PaymentIntent's transfer destination. */
    stripe_account: z.string().regex(STRIPE_ACCOUNT).optional(),
    /** The payTo an x402 server must name for this payee. */
    x402_pay_to: z.string().regex(X402_PAY_TO).optional(),
  })
  .strict();

export type Payee = z.infer<typeof PayeeSchema>;

export const PurchasesConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** 'none' records and asks but can never pay; 'x402' needs a wallet signer Vigyl does not ship. */
    provider: z.enum(['none', 'stripe', 'x402']).default('none'),
    /** How long a purchase card waits in the app. A purchase that expires spends nothing. */
    approval_timeout_seconds: z.number().int().min(60).max(24 * 60 * 60).default(15 * 60),
    /** The only payees a purchase may name. Empty: nothing can be bought. */
    payees: z
      .array(PayeeSchema)
      .max(50)
      .default([])
      .refine((payees) => new Set(payees.map((payee) => payee.name)).size === payees.length, 'payee names must not repeat'),
    stripe: z
      .object({
        customer: z.string().regex(STRIPE_CUSTOMER, 'purchases.stripe.customer is a Stripe customer id (cus_...)'),
        payment_method: z.string().regex(STRIPE_PAYMENT_METHOD, 'purchases.stripe.payment_method is a saved payment method id (pm_...)'),
        /** From .env only (VIGYL_PURCHASES_STRIPE_KEY); config.ts refuses it in the file. */
        secret_key: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PurchasesConfig = z.infer<typeof PurchasesConfigSchema>;

/** The block as it is when vigyl.config.json has none: off. */
export function defaultPurchasesConfig(): PurchasesConfig {
  return PurchasesConfigSchema.parse({});
}
