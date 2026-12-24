# Plugin marketplace

The plugin registry (`plugins/registry.json`, see [PLUGINS.md](PLUGINS.md)) can list paid plugins next to
free ones. Free plugins are unchanged and always allowed. A paid plugin is bought once per licence; its author
is owed a share of each sale, **80% by default**, and Nulldesk keeps the rest.

**No money moves automatically.** The billing server records sales and reports what each author is owed;
paying authors is a manual step by the maintainer, and the payout method is the maintainer's to choose.

## A paid registry entry

Four optional fields, all or none (the registry refuses half a sale):

```json
{
  "name": "loki-pro",
  "...": "the usual fields: package, version, integrity, command, bin, env, homepage",
  "price_cents": 1500,
  "stripe_price": "price_...",
  "author": "your-github-login",
  "author_payout_share": 0.8
}
```

| Field | Rule |
|---|---|
| `price_cents` | Whole cents, 1 to 1,000,000; shown at install |
| `stripe_price` | The one-time Stripe price the billing server sells it at |
| `author` | The GitHub login payouts are reported under |
| `author_payout_share` | 0 to 1, default 0.8 |

A paid plugin goes through the same review, pinning and sha512 integrity check as any other: paying for it
never skips the check.

## Buying and installing

```bash
vigyl plugin info loki-pro       # shows the price and the author's share
vigyl plugin buy loki-pro        # prints a Stripe Checkout link for this server's licence
vigyl plugin install loki-pro    # after paying
```

`vigyl plugin install` of a paid plugin asks the billing server, with this server's licence key, whether the
licence has bought it (`POST /license/validate` lists bought plugins in a `plugins` field). If it has not, the
install stops and says how to buy. If the billing server cannot be reached, the install stops too: it never
guesses. A free plugin never asks.

Purchases follow the licence, not the machine: the same key on another server sees the same plugins. An MSP
client org buys for itself, and its purchases survive key rotation.

This check is a licence gate in open-source code running on your own server, not DRM: the point is to make
paying the author the normal path, not to make copying impossible.

## On the billing server

- `PLUGIN_REGISTRY_PATH` points at the registry file. The server reads its paid entries once at start-up.
  An invalid registry, or a paid plugin whose price id is shared with another plugin or any `STRIPE_PRICE_*`,
  turns plugin sales off with a warning; licences keep working.
- `POST /checkout/plugin` with `{ plugin, key }` creates a one-time Checkout Session for the entry's own
  `stripe_price`, with metadata `plugin=<name>` and the licence it is for. Nothing in the request can set the
  price. A licence that already has the plugin gets 409. The route is rate limited per key and in total.
- The signed `checkout.session.completed` webhook records the sale when the session is paid: the plugin, the
  licence, the amount actually paid, the currency, and the author and share copied from the registry at that
  moment (a later registry change never rewrites what is owed). Unsigned or wrongly signed events are refused
  as before.
- `GET /admin/payouts` (the admin key, the same lockout as `/admin/metrics`) reports per author and currency:
  sales, gross and amount owed. Each sale is rounded down to a whole cent on its own. It shows no emails, keys
  or licence ids, and it pays nothing.

Refunds are handled in the Stripe dashboard; the report does not subtract them yet, so check refunds there
before paying an author.
