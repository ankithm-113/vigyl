# WordPress, WooCommerce and Shopify

For small business owners who are not DevOps people: is the site healthy,
do plugins need updates, how are orders and stock, and (with your approval)
update a plugin or start a backup.

- `vigyl-mcp-wordpress` covers WordPress and, on the same site, WooCommerce.
- `vigyl-mcp-shopify` reads a Shopify shop. It is **read only** in this version.

**Uptime and SSL** are already built in: add the site to the built-in health
checks for uptime pings ([BUILT-IN-HEALTH.md](../BUILT-IN-HEALTH.md)) and to
cert watch for certificate expiry ([CERT-WATCH.md](../CERT-WATCH.md)).

## WordPress tools

| Tool | Risk | What it does |
|---|---|---|
| `wp_site_health` | read | Site name, whether WooCommerce and the backup route are active, Site Health checks (background updates, loopback, HTTPS, WordPress.org reachability) |
| `wp_plugins` | read | Plugins, versions, active or not, and which have a newer version on WordPress.org |
| `wp_users_count` | read | How many users the site has. Only the count: never names or emails |
| `woo_order_counts` | read | Orders per status (processing, completed, refunded, ...) |
| `woo_stock` | read | Out-of-stock products, and low-stock ones when WooCommerce Analytics is on |
| `wp_update_plugin` | write | Update one plugin with WP-CLI on this machine |
| `wp_backup` | write | Start a backup through your backup plugin's REST route |

Update availability comes from the public WordPress.org plugin directory
(`api.wordpress.org`), which only ever receives plugin slugs. Premium or
custom plugins that are not in the directory show `latest: unknown`.

### Application password (least privilege)

Create a separate WordPress user for Vigyl and give it an **application
password** (Users, Profile, Application Passwords). Reading plugins and Site
Health needs an administrator; WooCommerce reports need a shop manager or
administrator. Revoke the application password to cut Vigyl off at once.

### Updating plugins

The WordPress REST API cannot update a plugin's code, so `wp_update_plugin`
runs [WP-CLI](https://wp-cli.org) (`wp plugin update <slug>`) on the machine
Vigyl runs on, in the install you name in `WP_PATH` (an absolute path to the
directory holding `wp-load.php`). Without `WP_PATH` the tool explains this
and does nothing. An update can break a site: run `wp_backup` (or your host's
backup) first.

### Backups

`wp_backup` POSTs to the REST route of a backup plugin that you name in
`WP_BACKUP_ROUTE` (for example `/my-backup-plugin/v1/backup`; check your
plugin's documentation for its route). It runs only when the site advertises
that route's namespace, so a removed plugin is reported instead of called.
Keys in the plugin's reply that look like secrets are replaced with
`[redacted]`.

### Address

`WP_URL` is the site's address. It must be `https://`. Plain `http://` is
accepted only when you set `WP_ALLOW_PRIVATE_HTTP=true` **and** the address is
a private IP (a site on your own network, such as `http://192.168.1.30`). Over
plain http the application password crosses your network unencrypted, so use
it only on a network you trust.

```json
{
  "name": "wordpress",
  "command": "vigyl-mcp-wordpress",
  "env": {
    "WP_URL": "https://shop.example.com",
    "WP_USER": "vigyl",
    "WP_APP_PASSWORD": "${WP_APP_PASSWORD}",
    "WP_PATH": "/var/www/html",
    "WP_BACKUP_ROUTE": "/my-backup-plugin/v1/backup"
  }
}
```

## Shopify tools

| Tool | Risk | What it does |
|---|---|---|
| `shopify_shop` | read | Name, domain and TLS, plan, currency, time zone, setup and checkout state |
| `shopify_order_counts` | read | Orders in the last N days (max 90), and how many are unfulfilled, unpaid or refunded. Counts only |
| `shopify_apps` | read | Installed apps (needs `read_apps`; reported as unavailable otherwise) |

Create a **custom app** in the Shopify admin (Settings, Apps and sales
channels, Develop apps) with only `read_orders` and, if you want the app list,
`read_apps`, and install it to get an Admin API access token. `SHOPIFY_SHOP`
is the shop's `myshopify.com` name; the token only ever goes to
`https://<shop>.myshopify.com`. The queries are fixed and never ask for
customer names, emails or addresses.

```json
{ "name": "shopify", "command": "vigyl-mcp-shopify",
  "env": { "SHOPIFY_SHOP": "my-store", "SHOPIFY_ADMIN_TOKEN": "${SHOPIFY_ADMIN_TOKEN}" } }
```

## Not proven yet

Tested against fake WordPress, WordPress.org and Shopify APIs only.
