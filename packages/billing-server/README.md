# Vigyl billing server

Private service for Stripe checkout, subscription webhooks and licence validation. Requires Node 22.13 or newer.

## Configuration

Supply these environment variables through your shell or the hosting service's secret store:

Required: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM,
LICENSE_KEY_SECRET, SMTP_HOST, SMTP_USER, SMTP_PASS.

Optional: SMTP_PORT, MAIL_FROM, PUBLIC_URL, DB_PATH, PORT, STRIPE_PRICE_PRO_ANNUAL,
STRIPE_PRICE_TEAM_ANNUAL, STRIPE_PRICE_ENTERPRISE, STRIPE_PRICE_ENTERPRISE_ANNUAL,
WEB_ORIGINS, ADMIN_KEY, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET.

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

## Licence validation

POST /license/validate with JSON { "key": "vgl_..." } returns:

- 200 { "valid": true, "plan": "pro" | "team" | "enterprise", "seats": number | null,
  "validUntil": ISO date, "teamId"?: string } for an active, unexpired key (teamId only
  when set). seats is null for Enterprise only (unlimited); PRO and TEAM always get an
  integer of 1 or more, exactly as before;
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
