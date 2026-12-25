# Vigyl billing server

Private service for Stripe checkout, subscription webhooks and licence validation. Requires Node 22.13 or newer.

## Configuration

Supply these environment variables through your shell or the hosting service's secret store:

Required: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM,
LICENSE_KEY_SECRET, SMTP_HOST, SMTP_USER, SMTP_PASS.

Optional: SMTP_PORT, MAIL_FROM, PUBLIC_URL, DB_PATH, PORT, STRIPE_PRICE_PRO_ANNUAL,
STRIPE_PRICE_TEAM_ANNUAL, STRIPE_PRICE_ENTERPRISE, STRIPE_PRICE_ENTERPRISE_ANNUAL,
WEB_ORIGINS, ADMIN_KEY, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, STRIPE_REFERRAL_COUPON,
RELAY_SIGNING_KEY, STRIPE_PRICE_MSP, PLUGIN_REGISTRY_PATH, CREDIT_PACKS, STUDENT_OSS_PROGRAM,
STUDENT_DOMAINS, OSS_AUTO_APPROVE, AFFILIATE_PROGRAM, AFFILIATE_SHARE_PERCENT, AFFILIATE_MONTHS, EXPERTS_PATH.

### Part 2: credits, programmes, affiliates, experts (features 109-112)

Each is off until its variables are set; a bad value turns only that feature off, with a warning.

| Variable | Default | Meaning |
|---|---|---|
| `CREDIT_PACKS` | none | `500:price_a,2000:price_b`: one-time packs of command credits ([docs/CREDITS.md](../../docs/CREDITS.md)) |
| `PAID_CALL_PRODUCTS` | none | `audit_server:5:status`: read-only pay-per-call products, paid in credits ([docs/PAY-PER-CALL.md](../../docs/PAY-PER-CALL.md)); needs `PAID_CALL_DAEMON_URL` and `PAID_CALL_DAEMON_KEY` |
| `AGENT_LISTINGS_PATH` | none | packaged-agent listings ([docs/AGENT-MARKETPLACE.md](../../docs/AGENT-MARKETPLACE.md)) |
| `SAVINGS_SHARE_BPS` | none | the savings-share plan's share of verified savings ([docs/SAVINGS-SHARE.md](../../docs/SAVINGS-SHARE.md)) |
| `STUDENT_OSS_PROGRAM` | off | `on`: free PRO for 12 months for students and maintainers ([docs/STUDENT-OSS.md](../../docs/STUDENT-OSS.md)); needs the portal |
| `STUDENT_DOMAINS` | none | extra school domains on top of .edu and .ac.<cc> |
| `OSS_AUTO_APPROVE` | on | `off`: a passing maintainer check still waits for `POST /admin/programs/<id>/approve` |
| `AFFILIATE_PROGRAM` | off | `on`: affiliate codes and dashboard ([docs/AFFILIATES.md](../../docs/AFFILIATES.md)); needs the portal |
| `AFFILIATE_SHARE_PERCENT` | 20 | 1-50, of each referred payment |
| `AFFILIATE_MONTHS` | 12 | 1-60 months after the referred checkout |
| `EXPERTS_PATH` | none | JSON expert directory ([docs/EXPERTS.md](../../docs/EXPERTS.md)); needs the portal |

New Stripe webhook events to enable for these: `charge.refunded` (credit refunds, affiliate refunds) and
`charge.succeeded` (card fingerprints for the affiliate self-referral check). New admin routes, behind
`ADMIN_KEY`: `GET /admin/programs`, `POST /admin/programs/<id>/approve|reject`, `GET /admin/affiliates`,
`POST /admin/affiliates/<id>/payouts`. **No route pays anyone**: affiliate payouts are made by hand and only
recorded here. The MSP client health board (feature 114) is in [docs/MSP.md](../../docs/MSP.md).

Prices are never in this code. Every STRIPE_PRICE_* value is a Stripe price id
(price_...); the amount, currency and interval shown on /pricing are read from
Stripe. Each id must be different, or the server refuses to start.

## Annual plans

STRIPE_PRICE_PRO_ANNUAL and STRIPE_PRICE_TEAM_ANNUAL are optional. When one is unset,
annual billing is simply not offered for that plan: /pricing shows no annual choice
for it and an annual checkout for it returns 400.

To create an annual price, open the existing PRO (or TEAM) product in the Stripe
dashboard, add a price, choose Recurring with billing period Yearly, and copy the new
price id into the variable. Keep it on the same product as the monthly price.

An annual subscription gets the same licence as a monthly one: PRO uses the
subscription quantity as seats (1 by default), TEAM always has 10 seats. The licence
is valid until the end of the paid period (a year), and each paid renewal invoice
extends it. The plan is decided by the subscription's price id, monthly or annual;
the session metadata is only a label, so a missing or edited metadata plan cannot
change it. A checkout whose price is not one of the configured ids issues no licence.

POST /checkout takes { plan, email, billing } as JSON or as a form. billing is
"monthly" or "annual" and defaults to "monthly" when absent (the mobile app sends
none). Annual sessions also carry metadata.billing = "annual".

## Enterprise

Enterprise is unlimited commands, unlimited seats, team invites and priority email
support. No uptime or SLA is promised: Vigyl runs on the customer's own servers.

It is offered only when STRIPE_PRICE_ENTERPRISE (monthly) is set. Without it /pricing
shows no Enterprise card and an Enterprise checkout returns 400 "This plan is not
available" without calling Stripe. STRIPE_PRICE_ENTERPRISE_ANNUAL adds the annual
choice and is refused at start-up without the monthly one. Create both on one
Enterprise product in the Stripe dashboard, like the other plans.

POST /checkout takes plan "enterprise" with the same billing field. As for PRO and
TEAM, the subscription's price id decides the plan, so metadata cannot turn a TEAM
price into Enterprise or the other way round. Keys are derived exactly as for the
other plans. The licence email adds "Priority email support: reply to this email."

An Enterprise licence stores seats = 0 in SQLite, meaning unlimited.

### The licences table migration

Databases created before Enterprise have CHECK(plan IN ('pro','team')) on the
licences table, which SQLite cannot alter. On start-up the server reads the table's
definition from sqlite_master; if it does not accept 'enterprise', it rebuilds the
table inside one transaction: a new table with the current definition, every row and
column copied, row counts checked, the old table dropped, the new one renamed, and
the old table's own indexes and triggers recreated. Any failure rolls everything back
and the server does not start; a table with a column this version does not know is
refused the same way rather than trimmed. The other tables are not touched. Later
starts find 'enterprise' and do nothing. Back up the database file before the first
start of this version all the same.

## MSP mode

`STRIPE_PRICE_MSP` (optional) is the monthly Stripe price of the `msp` plan: 10 client
orgs per unit of quantity ($199 a month in Stripe, not in this code). Without it the plan
is not offered and `POST /checkout` with plan "msp" returns 400. It must differ from every
other `STRIPE_PRICE_*`. An msp licence stores its client org limit in `seats`.

The MSP API is JSON under `/account/msp` and exists only with the customer portal
(`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`): a portal session whose verified emails
include the msp licence's email is the only way in. Writes need `X-CSRF-Token`. Client org
keys are derived from `LICENSE_KEY_SECRET` and the org id, stored as hashes only, and mailed
to the msp licence's email; no response ever carries one. A client key validates through
`/license/validate` with plan "team", its own seats and `org` + `branding`. The licences
table is migrated once more at start-up to accept the msp plan (the same rebuild as for
Enterprise below). See docs/MSP.md.

## Paid plugins

`PLUGIN_REGISTRY_PATH` (optional) is the path to `plugins/registry.json`. Its paid entries
(`price_cents`, `stripe_price`, `author`, `author_payout_share`) are read once at start-up;
an invalid file, or a plugin price id shared with another plugin or a plan, turns plugin
sales off with a warning and nothing else. With paid plugins configured:

- `POST /checkout/plugin` `{ plugin, key }` creates a one-time Checkout Session for the
  entry's own price, metadata `plugin=<name>`; 403 for a key that is not valid, 409 when the
  licence already has it, 404 when no paid plugin is configured.
- The signed webhook records a paid session against the licence; `/license/validate` then
  lists it in `plugins`.
- `GET /admin/payouts` (same admin key and lockout as metrics) reports, per author and
  currency, sales, gross and amount owed at each sale's recorded share. It moves no money:
  payouts are manual. See docs/MARKETPLACE.md.

## Licence validation

POST /license/validate with JSON { "key": "vgl_..." } returns:

- 200 { "valid": true, "plan": "pro" | "team" | "enterprise", "seats": number | null,
  "validUntil": ISO date, "teamId"?: string } for an active, unexpired key (teamId only
  when set). seats is null for Enterprise only (unlimited); PRO and TEAM always get an
  integer of 1 or more, exactly as before. An msp licence answers as TEAM with 10 seats; an
  MSP client org's key as TEAM with its own seats plus "org" and "branding". "plugins" (the
  paid plugins bought on that licence) is present only when there is at least one;
- 200 { "valid": false } for an unknown, revoked or expired key;
- 400 { "valid": false } for a malformed key or body.

It does not return usage counts: the daemon counts its own commands, and this
server never sees them.

WEB_ORIGINS is a comma-separated list of exact HTTPS origins (for example
https://vigyl.dev,https://www.vigyl.dev) whose pages may call this endpoint from a
browser. Entries with another scheme, a path, a query or credentials are ignored with
a warning at start-up. For a request whose Origin exactly matches a listed origin, the
response carries Access-Control-Allow-Origin set to that origin, Vary: Origin,
Access-Control-Allow-Methods: POST, Access-Control-Allow-Headers: Content-Type and
Access-Control-Max-Age: 600. OPTIONS /license/validate answers 204, with those headers
only for a listed origin. No other route sends CORS headers, and credentials are never
allowed.

Keep LICENSE_KEY_SECRET stable and securely backed up; changing it prevents re-deriving existing licence keys.
SQLite stores only the hashes, not usable keys. Back up the database separately.

## Relay credentials

`POST /relay/credential` exists only when `RELAY_SIGNING_KEY` is set (32+
characters; the relay holds the same value and nothing else does). A daemon
sends `{ key, serverId, clientKey }`: its licence key, its server id and the
public half of its Ed25519 room key. The licence is checked exactly as
`/license/validate` checks it; a valid one gets a 15-minute server credential
for a room derived here from the subscription and server id, so one licence
cannot open another's room. Refused licences get `403`, bad shapes `400`,
and the route is rate limited (10 a minute per licence, 300 a minute in
total). The key signs server credentials only: phones get theirs from their
own daemon. See docs/RELAY.md.

## Admin metrics

Set `ADMIN_KEY` in the server's secret store to at least 32 random characters
(generated with `openssl rand -base64 48`, for example) and restart the server.
A missing or short key leaves the route disabled (404). With the same key in
your shell, pass the header over HTTPS via standard input to keep it out of curl's
command-line arguments.

```sh
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -H @- https://billing.vigyl.dev/admin/metrics
```

The JSON contains a UTC timestamp and aggregate counts only, with no customer data.
It covers active and inactive licences, active licences and seats per plan, expiries
in the next seven days, new licences in the last 30 days and Stripe events in the
last 24 hours. Check `email_not_sent` for active licences that need email follow-up.
`by_plan` has `pro`, `team` and `enterprise`; Enterprise seats are unlimited, so its
`seats` is always null (its `active` count is the number of Enterprise licences).
Revenue is in the Stripe dashboard.

Ten failed attempts within a minute block all clients for one minute. A 429
response gives the remaining wait in seconds in `Retry-After`.

## Customer portal

GET /account lets a customer sign in with GitHub, see their licences and have a
key emailed again. It is off unless both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET
are set; while off, every /account and /auth path is the ordinary 404. Setting only
one of them, or a PUBLIC_URL that is not https:// (plain http is accepted only for
http://localhost and http://127.0.0.1), leaves it off with a warning at start-up.

To create the GitHub OAuth App: GitHub, Settings, Developer settings, OAuth Apps,
New OAuth App.

- Application name: Vigyl
- Homepage URL: the PUBLIC_URL value, for example https://billing.vigyl.dev
- Authorization callback URL: PUBLIC_URL followed by /auth/github/callback, for
  example https://billing.vigyl.dev/auth/github/callback
- Leave device flow off.

Copy the Client ID into GITHUB_CLIENT_ID, generate a client secret and put it in
GITHUB_CLIENT_SECRET, then restart the server. The app asks for read:user and
user:email, only to read the account's email addresses.

What it does:

- Sign-in is a POST form (a link or an image elsewhere cannot start it). The OAuth
  state is 32 random bytes, kept in an HttpOnly cookie and, hashed, in SQLite for
  ten minutes, and works once.
- After sign-in only the emails GitHub marks verified are kept. The GitHub token is
  used for that one request and never stored. The session is 32 random bytes in an
  HttpOnly, Secure, SameSite=Lax cookie for one hour; SQLite keeps its hash, the
  verified emails and a CSRF token.
- The account page lists each licence bought with one of those emails (matched
  without regard to case): plan, seats, valid-until date, active or not, and "Team"
  for a team licence (seats show "Unlimited" for Enterprise). It never shows a key, its hash, or a subscription, customer
  or team id. With no match it says so and lists the verified emails.
- "Email my key again" re-derives the key from LICENSE_KEY_SECRET and sends the same
  email as after checkout, to the email stored on the licence only. At most three
  re-sends per licence per hour (a failed send counts). Keys are never displayed.
- Every form needs the session's CSRF token, and a POST whose Origin is not
  PUBLIC_URL's is refused. Pages are no-store with Referrer-Policy: no-referrer, so
  the callback URL and its code never leave in a Referer header.

## Referrals

A customer with an active licence shares a link; a new customer who subscribes
through it gets 20% off, and once that new subscription's first invoice is paid the
referrer's Stripe customer balance is credited one month of the referrer's own plan.

Referrals are off unless STRIPE_REFERRAL_COUPON is set to a Stripe coupon id
(letters, digits, _ and -; anything else is ignored with a warning). While off,
/r/... is the ordinary 404, a ref field on /checkout is ignored and the portal shows
no referral section. On start-up the server reads the coupon from Stripe and logs a
warning if it cannot be read or is not 20% off, repeating, 3 months; it starts
either way, but referral checkouts fail until the coupon exists.

### Stripe setup (owner)

1. Stripe dashboard, Product catalogue, Coupons, New.
2. Type: Percentage discount, 20. Duration: Multiple months (API: duration
   repeating), 3 months (duration_in_months 3). Leave "Apply to specific products"
   empty, or list the PRO, TEAM and Enterprise products. Do not add a promotion code
   to it: the server applies the coupon itself.
3. Optionally set the ID yourself (for example vigyl-referral-20), then create it.
4. Put the coupon id in STRIPE_REFERRAL_COUPON and restart the server.
5. The webhook needs no new event types: checkout.session.completed, invoice.paid
   and customer.subscription.deleted are already sent.

How Stripe applies that coupon (Stripe's coupon docs): a repeating coupon applies to
every invoice in the duration_in_months window that starts when it is applied. On a
monthly plan that is the first 3 monthly invoices. On an annual plan the first
invoice is the year's payment, inside the window, so it is 20% off; the next one is
a year later, outside the window, so it is full price. The same coupon therefore
gives exactly "20% off the first year's payment" for annual, and no second coupon is
needed. Our code never computes a discount: the coupon does.

### Promotion codes (WAITLIST40) and referrals do not stack in one checkout

A Stripe Checkout Session takes at most one discount ("Checkout Sessions currently
support up to one coupon or promotion code"), and it does not accept a preset
`discounts` entry together with `allow_promotion_codes`. So:

- a checkout without a referral is unchanged: it shows Stripe's promotion-code
  field, so WAITLIST40 can be entered;
- a checkout with a valid referral carries the referral coupon and has no
  promotion-code field. /pricing says so when opened with ?ref= and links to the
  plain /pricing for anyone who prefers a promotion code instead.

Adding the referral coupon to the subscription after checkout (so both sit in the
subscription's discounts array) was considered and not built: discounts added
after checkout apply from the next invoice, so the referred customer's first
payment, and on an annual plan the only discounted payment, would miss the 20%.

### Links and checkout

- The portal shows, inside each current licence, its code (ref_ and 8 characters
  from a-z and 0-9, one per subscription, made on first view), the link
  PUBLIC_URL/r/<code> and counts: referred, credited, pending, not credited.
  Nothing else exposes a code or its numbers; there is no stats endpoint and no
  licence key is ever accepted for one.
- GET /r/<code> checks the format only and answers 303 to this server's own
  /pricing?ref=<code>: no database read or write, no cookie, no outside target. It
  is limited to 120 requests a minute in one window for all clients (429 with
  Retry-After).
- /pricing?ref= puts the code in every plan form as a hidden field, and a refused
  form keeps it. POST /checkout (JSON or form) takes an optional ref. The code
  counts only when it exists, belongs to a subscription whose licence is active
  now, and the buyer's email is not the referrer's; otherwise the checkout goes
  ahead without a discount and the reply is the same, so no request learns which
  codes exist. A discount in the request is never used. A referral checkout's
  cancel link returns to /pricing?ref=.

### Crediting

- checkout.session.completed attaches the new subscription to the code (one code
  per referred subscription; a replay or second checkout cannot re-attach it).
- Only the subscription's first invoice (invoice.paid with billing_reason
  subscription_create) decides: amount_paid above zero qualifies it, zero ends it
  (not credited, reason unpaid). Stripe does not order events, so a first invoice
  that arrives before the checkout is kept and read when the checkout arrives.
- Then the referrer must still be current here and active in Stripe (else reason
  cancelled), must not share the buyer's email (any case) or Stripe customer id
  (reason self), and must have had fewer than 12 credits in the last 365 days
  (reason cap; the referral is still recorded). A referred subscription cancelled
  before its first payment ends with reason cancelled. reason refund is reserved:
  a refund after the credit does not take the credit back.
- The amount is the referrer's current plan price from Stripe: the monthly price,
  or the annual price divided by 12 rounded down to the smallest currency unit
  (unit price, not times seats). It is a negative customer balance transaction
  (a credit that Stripe uses up on the next invoices), with the idempotency key
  vigyl-referral-<row id>-<referred subscription> and the same key in its metadata.
- The referral rows change inside the webhook event's transaction and its event
  dedupe; the Stripe call runs after that commit (it cannot run inside a SQLite
  transaction). If Stripe fails the referral stays pending, and the referred
  subscription's next paid invoice retries it with the same key. Stripe forgets
  idempotency keys after a day, so a retry first looks for a balance transaction
  carrying the key and records it instead of creating a second. Credits for one
  referrer run one at a time, so two at once cannot both pass the cap.
- An exact event replay does nothing, and later invoices never credit again.

Tables (created on start, nothing existing is changed): referral_codes,
referrals (status pending, credited or not_credited with a reason), first_invoices.

## Local run

From the repository root, with workspace dependencies already installed:

```sh
npm run build -w @vigylx/billing-server
npm run start -w @vigylx/billing-server
```

Use Stripe test-mode credentials and an SMTP test inbox. Start the Stripe CLI listener and
set STRIPE_WEBHOOK_SECRET to the signing secret provided by it before starting the server:

```sh
stripe listen --forward-to localhost:3001/webhooks/stripe
```

Configure Stripe to send checkout.session.completed, invoice.paid,
customer.subscription.updated and customer.subscription.deleted.
The health endpoint is GET /health.

## Pages

GET / (redirects to /pricing), GET /pricing and GET /activated are served by the
billing server itself. Pricing uses the configured Stripe prices, monthly and any
annual ones, with a ten-minute cache; paid plans submit a same-origin form to
POST /checkout, with a monthly (default) or annual choice when an annual price is set.
The Enterprise card appears only when STRIPE_PRICE_ENTERPRISE is set.
Set PUBLIC_URL to the billing server's own HTTPS URL (for example,
https://billing.vigyl.dev) so Stripe's success and cancel URLs land on these pages.

## Deploy

Use the repo root for the shared npm workspace, with the Railway config file path
/packages/billing-server/railway.json. Select Node 22.13 or newer, configure the variables
above and mount persistent storage for DB_PATH. Run a single instance against this
SQLite file. Configure the HTTPS webhook endpoint in Stripe. Email failures leave
the licence pending for resend at the next distinct checkout or paid invoice event.
