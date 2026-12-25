# Agent purchases

An agent may need to buy something in an emergency: extra capacity, a certificate, a domain renewal. Vigyl lets it
**ask**. A person approves that exact purchase in the Vigyl app, or nothing is paid.

## The rules (each one is enforced in code and tested)

| Rule | Where |
|---|---|
| Off by default. Nothing can be bought until `purchases.enabled` is `true` **and** a budget is set. | `PurchaseService.request()` |
| Every purchase needs a human approval of that exact purchase: amount, currency, payee and item. There is **no threshold**: one cent asks too. A setting such as `auto_approve_below` makes the config invalid. | `purchases-config.ts` (strict schema), `PurchaseService.finishApproved()` is the only caller of the provider |
| Only the Vigyl app approves, with its biometric check. Telegram, Slack, Discord, Teams, WhatsApp, API keys and the dashboard cannot, and `channels.chat_destructive_approval` does not change that. | `PurchaseService.isAppDevice()`, the approval's own approver check |
| Budgets are hard caps checked **before** anyone is asked, and again at approval. | `budgetRefusal()` |
| A denied or expired approval spends nothing. A card lost to a restart expires. | `PurchaseService.deny()`, `sweep()` |
| What is paid is what the card showed: if the record on disk changed, the approval is refused. | `purchaseDigest()` |
| No card numbers, bank details or payment secrets are stored or logged. A request whose text looks like a card number is refused. The Stripe key lives in `.env` and is never logged, stored or put in an error. | `looksLikeCardNumber()`, `StripePurchaseProvider`, `config.ts` |

## How a purchase goes

1. Someone asks. A person in a chat: `/purchase 12.50 usd certs-vendor wildcard certificate -- the cert expires
   tonight incident:INC-42`. An agent in code: `daemon.requestPurchase({ item, amountMinor, currency, payee,
   reason, incident }, requestedBy)`. Scheduled jobs and workflows cannot use `/purchase`.
2. Checked: enabled, the payee is in `purchases.payees`, the budget's currency, the per-purchase cap, and the month's
   cap counting what was paid, what is being paid and what is still waiting. Any failure is a refusal, recorded
   with its reason; no card is shown.
3. One approval card goes to the owner's paired app devices (destructive class). A chat that asked sees the request
   and can deny it, but not approve it.
4. On the app's yes, the purchase is checked again (still enabled, payee still listed, budget still has room, record
   unchanged), marked `approved`, and only then is the provider asked to pay. The purchase id is the idempotency
   key, so a retry can never charge twice.
5. The receipt (provider, its reference such as the PaymentIntent id, amount, payee, item, time) is saved and shown.
   Every step is in the audit log as a `purchase` entry (`detail.step`: requested, refused, approved, paid, failed,
   denied, expired).

## Setting it up

1. In `vigyl.config.json`:

   ```json
   "purchases": {
     "enabled": true,
     "provider": "stripe",
     "approval_timeout_seconds": 900,
     "payees": [
       { "name": "certs-vendor", "description": "Our certificate reseller", "stripe_account": "acct_..." }
     ],
     "stripe": { "customer": "cus_...", "payment_method": "pm_..." }
   }
   ```

2. In `.env`: `VIGYL_PURCHASES_STRIPE_KEY=<a restricted Stripe key that can create PaymentIntents>`. A key in the
   config file is refused.
3. The budget: `vigyl purchases budget --currency usd --monthly 50.00 --per-purchase 20.00`. Zero caps mean nothing
   can be bought.
4. Restart the daemon. Pair the Vigyl app if you have not: purchases are approved there only.

## Seeing purchases

- `vigyl purchases` (or `--json`): the budget, what is committed this month, waiting purchases and receipts.
- `/purchases` in any chat: the same, read-only.
- The dashboard's `/purchases` page (token session).
- Records live in `<workspace>/.vigyl/purchases.json` (0600). An unreadable or invalid file refuses every purchase
  until it is fixed or removed.

## Providers

| `purchases.provider` | What it does |
|---|---|
| `none` (default) | records and asks, but nothing can be paid: an approval ends as refused |
| `stripe` | one PaymentIntent per purchase, on the saved customer and payment method, confirmed in the same call, money to the payee's connected account (`transfer_data.destination`) |
| `x402` | a stub: x402 needs a wallet signer, which Vigyl does not ship ([AGENT-PAYMENTS-STATUS.md](AGENT-PAYMENTS-STATUS.md)) |

A Stripe payment that needs the cardholder (3-D Secure) is not charged; the purchase is recorded as failed with the
PaymentIntent id, to finish or cancel in the Stripe dashboard.
