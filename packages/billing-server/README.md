# Vigyl billing server

Private service for Stripe checkout, subscription webhooks and licence validation. Requires Node 22.13 or newer.

## Configuration

Supply these environment variables through your shell or the hosting service's secret store:

Required: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM,
LICENSE_KEY_SECRET, SMTP_HOST, SMTP_USER, SMTP_PASS.

Optional: SMTP_PORT, MAIL_FROM, PUBLIC_URL, DB_PATH, PORT, STRIPE_PRICE_PRO_ANNUAL,
STRIPE_PRICE_TEAM_ANNUAL, WEB_ORIGINS, ADMIN_KEY.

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

## Licence validation

POST /license/validate with JSON { "key": "vgl_..." } returns:

- 200 { "valid": true, "plan": "pro" | "team", "seats": number, "validUntil": ISO date,
  "teamId"?: string } for an active, unexpired key (teamId only when set);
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
Revenue is in the Stripe dashboard.

Ten failed attempts within a minute block all clients for one minute. A 429
response gives the remaining wait in seconds in `Retry-After`.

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
Set PUBLIC_URL to the billing server's own HTTPS URL (for example,
https://billing.vigyl.dev) so Stripe's success and cancel URLs land on these pages.

## Deploy

Use the repo root for the shared npm workspace, with the Railway config file path
/packages/billing-server/railway.json. Select Node 22.13 or newer, configure the variables
above and mount persistent storage for DB_PATH. Run a single instance against this
SQLite file. Configure the HTTPS webhook endpoint in Stripe. Email failures leave
the licence pending for resend at the next distinct checkout or paid invoice event.
