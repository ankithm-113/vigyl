#!/usr/bin/env node
/**
 * WordPress and WooCommerce MCP server (part 2 feature 118): site health,
 * plugins with updates, a user count (never names or emails), WooCommerce
 * order counts and stock, plus an approved plugin update and backup.
 *
 * The site is reached over its REST API with an application password (Basic
 * auth) at WP_URL, under the self-hosted URL rule (shared/self-hosted.ts).
 * Update availability comes from the public api.wordpress.org plugin
 * directory, a fixed host that receives only plugin slugs.
 *
 * The WordPress REST API cannot update a plugin's code, so wp_update_plugin
 * runs WP-CLI (`wp plugin update <slug>`) on this machine, in the install the
 * operator names in WP_PATH. A backup is a POST to a backup plugin's REST
 * route the operator names in WP_BACKUP_ROUTE, used only when the site
 * advertises that route's namespace.
 */
import { SERVER_VERSION } from '../shared/version';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, createJsonApi, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { basicAuth } from '../shared/http-json';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';
import { CLI_CHANGE_TIMEOUT_MS, CliError, childEnv, cliFailure, redactByKey, runCli } from '../shared/workspace-cli';
import type { CliRun } from '../shared/workspace-cli';

const SERVER_NAME = 'vigyl-wordpress';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

export const WPORG_API = 'https://api.wordpress.org';
export const MAX_PLUGINS_CHECKED = 60;
export const MAX_USER_PAGES = 20;
export const HEALTH_TESTS = ['background-updates', 'loopback-requests', 'https-status', 'dotorg-communication', 'authorization-header'] as const;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  wp_site_health: 'read',
  wp_plugins: 'read',
  wp_users_count: 'read',
  woo_order_counts: 'read',
  woo_stock: 'read',
  wp_update_plugin: 'write',
  wp_backup: 'write',
});

const SLUG = new RegExp('^[a-z0-9][a-z0-9_-]{0,99}$');
const ROUTE = new RegExp('^/[a-z0-9][a-z0-9-]{0,63}/v[0-9]{1,2}(/[a-z0-9_-]{1,64}){1,4}$');

export type Runner = (bin: string, args: readonly string[], cwd: string) => Promise<CliRun>;

export interface WordPressApi {
  site: JsonApi;
  wporg: JsonApi;
  env: NodeJS.ProcessEnv;
  run?: Runner;
}

export function createWordPressApi(env: NodeJS.ProcessEnv = process.env, wporgHooks: TestHooks = {}): WordPressApi {
  const user = env.WP_USER?.trim() ?? '';
  const password = env.WP_APP_PASSWORD?.trim() ?? '';
  const site = createSelfHostedApi({
    vendor: 'WordPress',
    url: selfHostedUrl('WP_URL', env.WP_URL, privateHttpAllowed(env, 'WP_ALLOW_PRIVATE_HTTP'), 'WP_ALLOW_PRIVATE_HTTP'),
    apiPath: '/wp-json',
    credentials: [{ name: 'WP_USER', value: user }, { name: 'WP_APP_PASSWORD', value: password }],
    headers: { Authorization: basicAuth(user, password) },
    authHint: 'Check WP_USER and WP_APP_PASSWORD (an application password from Users, Profile).',
  });
  const wporg = createJsonApi({ vendor: 'WordPress.org', base: WPORG_API, credentials: [], headers: {}, authHint: '', hooks: wporgHooks });
  return { site, wporg, env };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** a.b.c version compare; non-numeric parts compare as 0. */
export function newerVersion(latest: string, current: string): boolean {
  const parts = (v: string) => v.split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const a = parts(latest);
  const b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** WP_PATH must be an absolute WordPress install directory; it is the operator's, never the model's. */
export function wordpressPath(env: NodeJS.ProcessEnv): string {
  const raw = env.WP_PATH?.trim() ?? '';
  if (!raw) {
    throw new VendorError('Updating a plugin needs WP-CLI on this machine: the WordPress REST API cannot update plugin code. Set WP_PATH to the WordPress directory and install wp (https://wp-cli.org).');
  }
  if (!path.isAbsolute(raw)) throw new VendorError('WP_PATH must be an absolute path.');
  let real: string;
  try {
    real = fs.realpathSync(raw);
  } catch {
    throw new VendorError('WP_PATH does not exist.');
  }
  if (!fs.statSync(real).isDirectory() || !fs.existsSync(path.join(real, 'wp-load.php'))) {
    throw new VendorError('WP_PATH is not a WordPress directory (no wp-load.php).');
  }
  return real;
}

async function siteIndex(api: WordPressApi): Promise<{ index: Obj; namespaces: string[] }> {
  const index = obj(await api.site<unknown>('GET', '/'));
  const namespaces = list(index.namespaces).filter((n): n is string => typeof n === 'string').slice(0, 200);
  return { index, namespaces };
}

export function registerWordPressTools(server: McpServer, api: WordPressApi): void {
  const tool = toolRegistrar(server, 'WordPress', TOOL_RISKS);
  const none = z.object({});

  tool('wp_site_health', {
    title: 'WordPress site health',
    description: 'Site name and address, whether WooCommerce and the backup route are active, and the Site Health checks for updates, loopback, HTTPS and WordPress.org reachability.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const { index, namespaces } = await siteIndex(api);
    const checks: Obj[] = [];
    for (const test of HEALTH_TESTS) {
      try {
        const res = obj(await api.site<unknown>('GET', '/wp-site-health/v1/tests/' + test));
        checks.push({ test, status: str(res.status, 20), label: str(res.label, 200) });
      } catch (error) {
        checks.push({ test, status: 'unavailable', note: error instanceof VendorError ? error.message.split(NL)[0] : 'failed' });
      }
    }
    const route = api.env.WP_BACKUP_ROUTE?.trim() ?? '';
    return dataResult('wordpress site health', {
      name: str(index.name, 200),
      url: str(index.url, 300),
      timezone: str(index.timezone_string, 60),
      woocommerce: namespaces.includes('wc/v3'),
      backup_route_configured: route !== '',
      backup_route_present: route !== '' && namespaces.some((ns) => route.startsWith('/' + ns + '/')),
      checks,
      uptime_and_ssl: 'Use the built-in uptime checks and cert watch for those (docs/BUILT-IN-HEALTH.md, docs/CERT-WATCH.md).',
    });
  });

  tool('wp_plugins', {
    title: 'WordPress plugins and updates',
    description: 'Installed plugins (name, version, active or not) and which have a newer version in the WordPress.org directory.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const plugins = list(await api.site<unknown>('GET', '/wp/v2/plugins', { query: { context: 'edit' } })).slice(0, MAX_PLUGINS_CHECKED).map(obj);
    const rows = await Promise.all(plugins.map(async (p) => {
      const file = str(p.plugin, 200) ?? '';
      const slug = file.split('/')[0] ?? '';
      const version = str(p.version, 40) ?? '';
      let latest: string | undefined;
      if (SLUG.test(slug)) {
        try {
          const info = obj(await api.wporg<unknown>('GET', '/plugins/info/1.2/', { query: { action: 'plugin_information', 'request[slug]': slug } }));
          latest = str(info.version, 40);
        } catch { /* not in the directory (premium or custom): unknown */ }
      }
      return {
        slug,
        name: str(p.name, 200),
        version,
        status: str(p.status, 20),
        latest: latest ?? 'unknown',
        update_available: latest !== undefined && version !== '' && newerVersion(latest, version),
      };
    }));
    return dataResult('wordpress plugins', {
      total: rows.length,
      updates_available: rows.filter((r) => r.update_available).length,
      plugins: rows,
    });
  });

  tool('wp_users_count', {
    title: 'WordPress user count',
    description: 'How many user accounts the site has. Only the count: never names or emails.',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    let count = 0;
    let page = 1;
    for (; page <= MAX_USER_PAGES; page++) {
      const users = list(await api.site<unknown>('GET', '/wp/v2/users', { query: { per_page: 100, page, context: 'edit', _fields: 'id' } }));
      count += users.length;
      if (users.length < 100) break;
    }
    return dataResult('wordpress users', { count, capped: page > MAX_USER_PAGES });
  });

  tool('woo_order_counts', {
    title: 'WooCommerce orders by status',
    description: 'How many orders the shop has in each status (pending, processing, completed, refunded and so on).',
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const rows = list(await api.site<unknown>('GET', '/wc/v3/reports/orders/totals')).slice(0, 30).map(obj);
    return dataResult('woocommerce order counts', rows.map((r) => ({ status: str(r.slug, 40), name: str(r.name, 60), total: num(r.total) })));
  });

  tool('woo_stock', {
    title: 'WooCommerce low and out of stock',
    description: 'Products that are out of stock, and those under their low-stock threshold (needs WooCommerce Analytics; reported as unavailable otherwise).',
    schema: z.object({ limit: z.number().int().min(1).max(100).default(50) }),
    invalid: 'Invalid limit: 1-100.',
  }, async ({ limit }) => {
    const view = (p: Obj) => ({ id: num(p.id), name: str(p.name, 200), sku: str(p.sku, 64), stock: num(p.stock_quantity) });
    const out = list(await api.site<unknown>('GET', '/wc/v3/products', {
      query: { stock_status: 'outofstock', per_page: limit, _fields: 'id,name,sku,stock_quantity' },
    })).map(obj).map(view);
    let low: unknown = 'unavailable (WooCommerce Analytics is off or not reachable)';
    try {
      low = list(await api.site<unknown>('GET', '/wc-analytics/reports/stock', { query: { type: 'lowstock', per_page: limit } })).map(obj).map(view);
    } catch { /* analytics off */ }
    return dataResult('woocommerce stock', { out_of_stock: out, low_stock: low });
  });

  tool('wp_update_plugin', {
    title: 'Update one WordPress plugin',
    description: 'Update one plugin to its latest version with WP-CLI (`wp plugin update <slug>`) in the WordPress install at WP_PATH on this machine. ' +
      'An update can break a site: take a backup first. Requires approval.',
    schema: z.object({ slug: z.string().regex(SLUG) }),
    invalid: 'Invalid slug: the plugin folder name, for example akismet.',
  }, async ({ slug }) => {
    const dir = wordpressPath(api.env);
    const runner: Runner = api.run ?? ((bin, args, cwd) => runCli(bin, args, { cwd, env: childEnv(api.env), timeoutMs: CLI_CHANGE_TIMEOUT_MS }));
    let run: CliRun;
    try {
      run = await runner('wp', ['plugin', 'update', slug, '--format=json', '--path=' + dir], dir);
    } catch (error) {
      throw new VendorError(error instanceof CliError ? error.message : 'wp could not be run.');
    }
    if (run.code !== 0) throw new VendorError(cliFailure('wp', run));
    let rows: unknown = [];
    try {
      const start = run.stdout.indexOf('[');
      rows = start >= 0 ? JSON.parse(run.stdout.slice(start)) : [];
    } catch { /* not JSON: show the text */ }
    const view = list(rows).slice(0, 5).map(obj).map((r) => ({ name: str(r.name, 100), old_version: str(r.old_version, 40), new_version: str(r.new_version, 40), status: str(r.status, 40) }));
    return dataResult('wordpress plugin update', view.length > 0 ? { slug, updated: view } : { slug, output: run.stdout.slice(0, 2000) });
  });

  tool('wp_backup', {
    title: 'Back up the WordPress site',
    description: "Start a backup through the backup plugin's REST route named in WP_BACKUP_ROUTE, when the site has that route. Requires approval.",
    schema: none,
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const route = api.env.WP_BACKUP_ROUTE?.trim() ?? '';
    if (!route) throw new VendorError('No backup route is configured: set WP_BACKUP_ROUTE to your backup plugin\'s REST route (see docs/integrations/WORDPRESS.md).');
    if (!ROUTE.test(route)) throw new VendorError('WP_BACKUP_ROUTE must look like /plugin-namespace/v1/backup.');
    const { namespaces } = await siteIndex(api);
    if (!namespaces.some((ns) => route.startsWith('/' + ns + '/'))) {
      throw new VendorError('The site does not offer the WP_BACKUP_ROUTE namespace: is the backup plugin installed and active?');
    }
    const reply = await api.site<unknown>('POST', route, { body: {} });
    return dataResult('wordpress backup', { started: true, reply: redactByKey(reply) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerWordPressTools(server, createWordPressApi()));
}
