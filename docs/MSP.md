# MSP mode

MSP mode puts **orgs above teams**: one MSP account (one sign-in) runs many client orgs, and each client org
has its own licence key, seats and branding. It is meant for consultants and small managed-service providers
who run Vigyl on their clients' servers.

## The plan

The `msp` plan is a Stripe subscription: $199 a month for 10 client orgs (the price lives in Stripe, not in
this code). A quantity of 2 gives 20 client orgs, and so on. The billing server offers it only when
`STRIPE_PRICE_MSP` is set; checkout is `POST /checkout` with `{ "plan": "msp", "email": ... }`. MSP is monthly
only.

Buying it issues an ordinary licence with plan `msp`, mailed like every other key. That key works on the MSP's
own servers as a TEAM licence (10 seats). Renewals, quantity changes and cancellation follow the subscription
exactly as for the other plans: when the msp licence lapses, every client key stops validating with it.

## The API

The MSP API is JSON under `/account/msp` on the billing server. It exists only when the customer portal is
configured (Sign in with GitHub), and the only way in is a portal session: sign in at `/account` with a GitHub
account whose **verified** email is the one the msp plan was bought with.

| Method and path | Does |
|---|---|
| `GET /account/msp` | Your MSP accounts with their client orgs, and the `csrf` token for writes |
| `POST /account/msp/orgs` | Create a client org: `{ account, display_name, logo_url?, accent_color?, seats? }` |
| `POST /account/msp/orgs/<id>` | Update it: any of `display_name`, `logo_url`, `accent_color`, `seats`, `active` |
| `POST /account/msp/orgs/<id>/rotate` | Rotate its licence key |
| `GET /account/msp/orgs/<id>/usage` | Counts for that org |

Every `POST` needs `Content-Type: application/json`, the header `X-CSRF-Token` with the token from
`GET /account/msp`, and (from a browser) the billing server's own origin. `account` is the opaque handle that
`GET /account/msp` lists; it means nothing in another session.

### Branding

| Field | Rule |
|---|---|
| `display_name` | 1-80 printable characters, no leading or trailing spaces, no control characters |
| `logo_url` | `https://` only, at most 512 characters, no user name or password; `null` removes it |
| `accent_color` | `#rrggbb` (stored lower case); `null` removes it |
| `seats` | 1-1000, default 1 |

Errors are fixed messages; a submitted value is never echoed back.

### Client licence keys

Creating an org issues its key, and rotating it issues a new one; the old key stops validating at once.
**Keys are never in an API response.** They are mailed to the email on the msp licence, the same way every
licence key from this server is sent, and only their hashes are stored. A rotation is limited to 3 an hour per
org. If the mail fails, the API says so and the key can be rotated again.

Switching an org off (`active: false`) stops its key. If the MSP lowers its quantity below the number of
orgs in use, the orgs created last stop validating first, until some are switched off or the quantity goes up.

### Usage

`GET /account/msp/orgs/<id>/usage` returns counts only: successful validations and days with one in the last
30 days, key rotations in the last 30 days, and the number of paid plugins the org bought. No commands, logs or
anything else from the client's servers ever reaches the billing server.

## On the client's server

The client's server activates its key as usual: `vigyl license activate <key>`. `POST /license/validate`
answers with plan `team`, the org's seats, and two extra fields:

```json
{ "valid": true, "plan": "team", "seats": 5, "validUntil": "...",
  "org": { "id": "org_...", "name": "Acme Ops" },
  "branding": { "display_name": "Acme Ops", "logo_url": "https://...", "accent_color": "#ff6600" } }
```

The reply names that org only: never the MSP's email, its other clients, or any subscription id.

The daemon keeps the branding with its cached licence and adds it to the app's `/billing` reply as an optional
`branding` field, while the plan is in force. A malformed branding value is dropped, never the plan. Showing it
in the app (logo and accent colour) is the app's part and comes later.

## Client health board

`GET /account/msp/board` (same sign-in) lists every client org of the session's MSP accounts with a status:

| Status | When |
|---|---|
| red | never validated, no licence check for over 72 hours, or open incidents |
| amber | no licence check for over 26 hours, or failed checks |
| green | otherwise |
| off | the org is switched off, past the MSP's org limit, or the MSP licence lapsed |

Each entry also has the last validation time, the two counts and the renewal date (the MSP licence's
`valid_until`). The counts come from the client's daemon: with every licence check of a **client org** key (at
start-up and every 6 hours) it sends an optional `health_summary`:

```json
{ "key": "...", "health_summary": { "open_incidents": 0, "failed_checks": 2 } }
```

Open incidents are those not resolved; failed checks are services whose last probe failed. Only those two
integers are read and stored: any other field (a hostname, a message) is dropped, and no hostname is ever
collected. A daemon on any other licence sends no counts.

### Monthly client report

`GET /account/msp/report?month=2026-12&format=csv` (or `format=md`) downloads one row per client org: status and
reason, last validation, the counts, validations and days seen in that month, key rotations in that month, and
the renewal date. CSV cells that a spreadsheet would run as a formula are prefixed with `'`.

## Isolation

- Every org lookup is scoped to the msp licences of the signed-in session's verified emails. An org id from
  another MSP is a plain 404, the same answer as an id that does not exist, so ids cannot be probed.
- Account handles are an HMAC keyed by the session, so one session's handle is meaningless in another.
- A client key validates only its own org, and its reply carries nothing about the MSP or other orgs.
- Admin metrics (`GET /admin/metrics`) count MSP accounts and client orgs, never names or emails.

## Not yet

- Per-org audit logs and policy live on each client's own server, as before; the billing server holds no copy.
- Client org keys do not get relay credentials yet (`/relay/credential` takes subscription licences only).
