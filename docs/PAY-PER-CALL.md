# Pay-per-call API

Other people's agents can call Vigyl capabilities, such as "audit this server", and pay per call with prepaid
command credits ([CREDITS.md](CREDITS.md)).

## Read-only only

Every paid capability only reads, and nothing in a request can change that:

- The billing server sells only capabilities on a fixed read-only list (`status`, `metrics`). A product naming
  anything else turns pay-per-call off at start, with a warning.
- A paid call takes **no parameters**: a body with any field is refused (400) before a credit is touched.
- The billing server reaches the operator's daemon with `GET` only, on `/v1/paid/status` and `/v1/paid/metrics`,
  using an API key with the `paid:read` scope. That scope reaches nothing else: no commands (run or read), no other
  route, no `POST`.

So no paid call can run a write. A write would need the owner's approval; none is offered for sale.

## For callers

| Request | Answer |
|---|---|
| `GET /v1/paid/prices` | the products and their price in credits |
| `POST /v1/paid/<product>` with `Authorization: Bearer <credits key>` and an empty body (or `{}`) | 200 `{ product, credits_charged, balance, result }` |
| | 402 `{ error, price, balance }` when the balance is below the price: nothing runs |
| | 502 when the capability did not answer: the credits come back |
| `GET /v1/paid/usage` with the same Bearer key | that key's calls and credits per product, refunded calls and the balance |

Credits are checked and spent in one database transaction, so two calls at once cannot both spend the last
credits. Paid-call spending is taken off the credit total the daemon sees on its licence check, so the same credits
are never spent twice. Calls are rate-limited per key like the relay. A subscription key cannot pay: paid calls use
a credits key.

## For the operator (billing server settings)

| Variable | Example | Meaning |
|---|---|---|
| `PAID_CALL_PRODUCTS` | `audit_server:5:status,metrics_now:2:metrics` | `<product>:<credits per call>:<capability>`; capability is `status` or `metrics` |
| `PAID_CALL_DAEMON_URL` | `https://vigyl-api.example.com` | the daemon's REST API (behind TLS; plain http only to localhost) |
| `PAID_CALL_DAEMON_KEY` | from `vigyl api-key create paid --scope paid:read` | a key with only `paid:read` |

Unset or invalid: the `/v1/paid/*` routes do not exist (404).
