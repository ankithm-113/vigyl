# Affiliate and reseller programme

Consultants and creators earn a share of what the customers they refer pay. It extends the referral links: the
same `/r/<code>` link and `ref` field, with an affiliate code (`aff_...`) instead of a referral code.

## Joining

Any signed-in portal user can join at `/account/affiliate` (they need not be a customer). They pick the payout
email from their GitHub-verified emails and get a code and a link (`https://<billing host>/r/<code>`).

## What is earned

- A customer who checks out with the code is attached to the affiliate when the signed
  `checkout.session.completed` webhook arrives.
- For `AFFILIATE_MONTHS` (default 12) after that checkout, every paid invoice of that subscription
  (`invoice.paid`, amount above zero) earns the affiliate `AFFILIATE_SHARE_PERCENT` (default 20%) of the amount
  paid, rounded down to a whole cent per invoice.
- The share and the end date are copied onto the referral when it is made, so changing the settings later never
  rewrites what was earned.
- The customer's checkout keeps its promotion-code field: an affiliate code is not a discount.

## Self-referral

A referral earns nothing when the customer is the affiliate:

- the same email (the checkout drops the code, and a forged session is recorded as `self`);
- a Stripe customer of the affiliate's own licences;
- the same card, when Stripe reports a card fingerprint on a charge (`charge.succeeded` or `charge.refunded`)
  for both the referred customer and one of the affiliate's own customers. Earnings already recorded for that
  referral are voided.

## Refunds

When a refunded charge names its invoice (older Stripe API versions), the refunded amount stops earning. Newer API
versions do not name the invoice on the charge; adjust such a payout by hand.

## Dashboard and payouts

`/account/affiliate` shows the code, link, number of customers referred, and per currency: earned, paid and owed.

**Payouts are manual. Nothing is ever paid automatically.** Once a month the owner reads the report, pays by hand
outside Vigyl, and records what was paid:

```sh
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -H @- https://billing.vigyl.dev/admin/affiliates
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -X POST -H @- -H 'Content-Type: application/json' \
  -d '{"amount_cents": 1180, "currency": "usd", "note": "December"}' \
  https://billing.vigyl.dev/admin/affiliates/<affiliate id>/payouts
```

Recording a payout moves no money; it only lowers "owed". Owed can go negative when earnings were voided after a
payout was recorded; settle that by hand.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AFFILIATE_PROGRAM` | off | `on` turns it on (needs the customer portal) |
| `AFFILIATE_SHARE_PERCENT` | 20 | 1-50 |
| `AFFILIATE_MONTHS` | 12 | 1-60 |

Tax forms, payout methods and an affiliate agreement are the owner's to arrange (checklist).
