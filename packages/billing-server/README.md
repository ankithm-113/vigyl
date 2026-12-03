# Vigyl billing server

Private service for Stripe checkout, subscription webhooks and licence validation. Requires Node 22.13 or newer.

## Configuration

Supply these environment variables through your shell or the hosting service's secret store:

Required: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM,
LICENSE_KEY_SECRET, SMTP_HOST, SMTP_USER, SMTP_PASS.

Optional: SMTP_PORT, MAIL_FROM, PUBLIC_URL, DB_PATH, PORT.

Keep LICENSE_KEY_SECRET stable and securely backed up; changing it prevents re-deriving existing licence keys.
SQLite stores only the hashes, not usable keys. Back up the database separately.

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
billing server itself. Pricing uses the configured Stripe prices with a ten-minute
cache; paid plans submit a same-origin form to POST /checkout.
Set PUBLIC_URL to the billing server's own HTTPS URL (for example,
https://billing.vigyl.dev) so Stripe's success and cancel URLs land on these pages.

## Deploy

Use the repo root for the shared npm workspace, with the Railway config file path
/packages/billing-server/railway.json. Select Node 22.13 or newer, configure the variables
above and mount persistent storage for DB_PATH. Run a single instance against this
SQLite file. Configure the HTTPS webhook endpoint in Stripe. Email failures leave
the licence pending for resend at the next distinct checkout or paid invoice event.
