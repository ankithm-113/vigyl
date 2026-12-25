# Agent payment standards: what is stable, what is draft

Checked on 2026-12-25 for part 3 features 179-183, as correction X-11 asks: check each standard's current state
before building on it. Vigyl builds only on the parts marked stable here; anything draft stays behind an interface
with a fake in the tests.

## x402

| | |
|---|---|
| Home | https://github.com/x402-foundation/x402 (the Coinbase repo, https://github.com/coinbase/x402, now says it is a development fork of this one) |
| Docs | https://docs.x402.org |
| Core spec | `specs/x402-specification-v2.md`, **Protocol Version 2** (v1 is still published as `specs/x402-specification-v1.md`) |
| HTTP transport | `specs/transports-v2/http.md`: HTTP 402 with a base64 `PAYMENT-REQUIRED` header; the client retries with `PAYMENT-SIGNATURE`; the server answers with `PAYMENT-RESPONSE` |
| Schemes | `specs/schemes/exact` (per chain: EVM, SVM and many more), `upto`, `batch-settlement`, `auth-capture`, `clearing` |
| Releases | SDKs released continuously (for example `pypi-x402@v2.32.0`, npm `x402@1.x`); the core v2 spec was last changed 2026-12-16 |
| Compatibility promise | the README says x402 aims for backwards compatibility for non-major version changes and will not drop networks except for security |

**Treated as stable:** the v2 `PaymentRequired` object, the HTTP header names and flow, and the `exact` scheme.
**Treated as moving:** `upto`, `batch-settlement`, `auth-capture`, `clearing`, extensions and the payment-flow
models (`extra.paymentFlow`): Vigyl does not use them.

What Vigyl built (`packages/daemon/src/x402.ts`):

- reading a 402 into a purchase request: `exact` scheme only, USDC only (6 decimals, so the amount must be whole
  cents), and only a `payTo` that is a listed payee's `x402_pay_to`;
- the paid retry with `PAYMENT-SIGNATURE`, and reading the settlement from `PAYMENT-RESPONSE`.

What Vigyl did **not** build: signing. An x402 payment payload is a signature by a wallet key. Vigyl does not hold
wallet keys (the same rule as card numbers: payment secrets never live in the daemon), so `X402Signer` is an
interface with no implementation shipped, and `X402Provider` refuses every payment without one. In practice
`purchases.provider: "x402"` is a documented stub until someone plugs in a signer they trust, and even then every
payment needs the app's approval like any other purchase.

## AP2 (Agent Payments Protocol)

| | |
|---|---|
| Home | https://github.com/google-agentic-commerce/AP2 |
| Site | https://ap2-protocol.org |
| Version | tags `v0.1.0` and `v0.2.0` (the v0.2.0 tag commit is dated 2026-04-28); no GitHub release, no PyPI package yet ("will be published at a later time") |
| Shape | a mandate chain: a Checkout Mandate (shared with the merchant) and a Payment Mandate (shared with the credential provider, networks and processor), each with an Open and a Closed stage, for human-present and human-not-present flows |
| Standardisation | continuing in FIDO's Agentic Authentication and Payments working groups |
| Payment methods | cards first; e-wallets, push payments (UPI, PIX) and digital currencies are on the roadmap |

**Treated as draft:** all of it. A 0.x version, no published package and a spec still moving into a standards
body. Vigyl builds nothing against AP2. The purchase flow is already shaped so a mandate could sit behind the
`PaymentProvider` interface later: an exact amount, currency, payee and item approved by a person, with a receipt.
Check again before building an AP2 provider.

## Stripe

Not an agent standard, but what feature 179 pays with today: a PaymentIntent on the operator's saved customer and
payment method, created and confirmed in one call only after the approval
(https://docs.stripe.com/api/payment_intents/create). Stable API; no SDK is used (one form POST), and tests use a
fake `fetch`.

## When to look again

Before turning on `purchases.provider: "x402"` for real, and before any AP2 work. Record what changed here.
