# Pay-as-you-go command credits

For people who use Vigyl now and then and do not want a monthly plan: a pack of command credits, bought once.
One credit is one command. Credits are spent only after the free monthly commands run out.

## How it works

1. The buyer opens `/credits` on the billing server (or sends `POST /checkout/credits` with
   `{ "pack": "500", "email": "..." }`) and pays a one-time Stripe Checkout for that pack.
2. The signed `checkout.session.completed` webhook checks with Stripe that the one line item is the pack's own
   price, then adds the pack's credits to the buyer's **credit account**. There is one account per email; a
   second pack on the same email tops up the same account.
3. The account's key is mailed to that email after every purchase (the same key each time, so a lost key comes
   back with the next pack).
4. On the server: `vigyl license activate <key>`. The licence check answers with the free plan plus
   `"credits": { "total": N }` (bought minus refunded).

## The order a command is counted in

| Situation | What happens |
|---|---|
| A paid plan (PRO, TEAM, Enterprise, MSP) | Never counted against anything; credits are not touched |
| Free plan, inside the free monthly commands | Counted against the free quota |
| Free plan, quota used, credits left | One credit is spent |
| Free plan, quota used, no credits left | Blocked, with the usual message |

A command that Vigyl itself refused (the model's refusal, the security policy) is given back, and so is its
credit when it was paid with one.

The daemon counts its own use in `<workspace>/.vigyl/credits.json` (0600) and sends that count with each licence
check, so the billing server knows how many are unused. `vigyl status` shows the credits left, and the app's
`/billing` reply carries them as an optional `credits` field.

A credits key is meant for one server. Each server counts its own use; with several servers on one key the billing
server keeps the highest count reported, so shared use can spend more than the pack.

## Expiry policy

**Credits do not expire.** There is no expiry date anywhere in the code. The licence reply for a credits key says
valid for 30 days and is renewed by every check; that is only how long the daemon may work offline, not a limit
on the credits. Adding an expiry is the owner's decision, and would need a change here and in this page.

## Refunds

A refund in Stripe (`charge.refunded`) takes back the refunded share of the pack, but **only unused credits**:
credits already spent stay spent, the balance never goes below zero, and the shortfall is logged (counts only).
A partial refund takes its share; a later full refund takes the rest. Replayed events take nothing more.

The "unused" count is as of the last licence check the server made (at least daily while it runs).

## Billing server settings

| Variable | Example | Meaning |
|---|---|---|
| `CREDIT_PACKS` | `500:price_abc,2000:price_def` | `<credits>:<Stripe price id>` per pack. Unset: no packs, `/credits` and `/checkout/credits` are 404 |

Each pack needs its own one-time Stripe price, different from every plan and plugin price. A bad value turns
packs off with a warning; licences keep working. Prices live only in Stripe.

## Where money moves

Only in Stripe's own Checkout, when the buyer pays. The billing server records the purchase and refunds; it never
charges, refunds or pays anyone itself.
