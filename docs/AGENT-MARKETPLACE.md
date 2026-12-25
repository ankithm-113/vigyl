# Agent marketplace

The plugin marketplace ([MARKETPLACE.md](MARKETPLACE.md)) sells code; this extends it to complete agents: a
"Postgres on-call agent", an "SSL guardian".

## A package

One JSON file:

| Field | What |
|---|---|
| `name`, `version`, `title`, `description`, `author`, `category`, `tags` | the listing |
| `agent` | a custom agent definition ([AGENTS.md](AGENTS.md)); its name is the package name |
| `plugins` | registry names of the plugins it needs |
| `runbooks` | `{ file, content }` runbooks it brings (`.md`) |
| `permissions` | one manifest covering everything, in the plugin manifest format ([PLUGIN-PERMISSIONS.md](PLUGIN-PERMISSIONS.md)) |
| `revenue` | `{ price_cents, currency, author_share }`: the declared split of each sale |
| `review` | `{ status, reviewer, reviewed_at, digest }`: Vigyl's review |

## Nothing installs or runs unreviewed

- The review must be `approved`, and its `digest` must be the package's own SHA-256 (every field but `review`).
  A package changed after review is refused.
- Its plugins go through the existing plugin path first: each must be installed with its permission manifest
  approved by a typed yes (`vigyl plugin install <name>`), and that manifest must fit inside the package's.
  Installing a package never installs a plugin.
- The agent may only name tools the package manifest declares.
- The package manifest is shown and needs its own typed yes.
- An installed packaged agent whose file is edited afterwards does not run (it is no longer the reviewed agent);
  reinstall it, or remove it from `.vigyl/agent-packages.json` to treat it as your own.

```
vigyl agent package-info postgres-oncall.json
vigyl agent install-package postgres-oncall.json
```

The agent is then an ordinary custom agent: `/agent postgres-oncall <request>`, with every approval rule as before.

## Listings, reviews and payouts (billing server)

| Request | What |
|---|---|
| `GET /marketplace/agents` | the listings, with the declared split and the average rating |
| `GET /marketplace/agents/<name>` | one listing and its latest reviews (who wrote them is not shown) |
| `POST /marketplace/agents/<name>/reviews` `{ key, rating: 1-5, text }` | one review per licence per agent; a second replaces the first; credits keys cannot review |

Listings come from `AGENT_LISTINGS_PATH`, a JSON file `{ "listings": [{ name, version, title, description, author,
category, digest, price_cents, author_share_bps, plugin? }] }`. A paid listing is sold as a paid plugin
(`plugin`), bought through the existing plugin checkout; its `author_share_bps` and price must equal that paid
plugin's, or the listing is not shown. The payouts report (`GET /admin/payouts`) then covers agent sales too.
**Payouts stay manual**: amounts owed are recorded; nothing is paid from the server.
