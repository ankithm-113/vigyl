#!/usr/bin/env node
/**
 * Shopify MCP server (part 2 feature 118): shop status, recent order counts
 * and installed apps from the Admin GraphQL API. Read only in this version.
 *
 * The host is always https://<SHOPIFY_SHOP>.myshopify.com, where the shop is
 * checked to be a plain myshopify.com name, so the access token can only go
 * to Shopify. Queries are fixed strings with variables; the model never
 * writes GraphQL here. Customer names, emails and addresses are never asked for.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, createJsonApi, graphql, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-shopify';
const VERSION = SERVER_VERSION;

export const SHOPIFY_API_VERSION = '2025-07';
export const MAX_ORDER_DAYS = 90;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  shopify_shop: 'read',
  shopify_order_counts: 'read',
  shopify_apps: 'read',
});

const SHOP_LABEL = new RegExp('^[a-z0-9][a-z0-9-]{0,59}$');
const SUFFIX = '.myshopify.com';

/** "my-store" or "my-store.myshopify.com" to the full domain, or '' when it is not a myshopify.com shop. */
export function shopDomain(raw: string | undefined): string {
  let text = (raw ?? '').trim().toLowerCase();
  if (text.startsWith('https://')) text = text.slice(8);
  while (text.endsWith('/')) text = text.slice(0, -1);
  const label = text.endsWith(SUFFIX) ? text.slice(0, -SUFFIX.length) : text;
  return SHOP_LABEL.test(label) ? label + SUFFIX : '';
}

export interface ShopifyApi {
  api: JsonApi;
  configError: string;
}

export function createShopifyApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): ShopifyApi {
  const token = env.SHOPIFY_ADMIN_TOKEN?.trim() ?? '';
  const domain = shopDomain(env.SHOPIFY_SHOP);
  const configError = !env.SHOPIFY_SHOP?.trim() ? 'SHOPIFY_SHOP is not set.'
    : !domain ? "SHOPIFY_SHOP must be your shop's myshopify.com name (for example my-store or my-store.myshopify.com)." : '';
  const api = createJsonApi({
    vendor: 'Shopify',
    base: 'https://' + (domain || 'invalid' + SUFFIX) + '/admin/api/' + SHOPIFY_API_VERSION,
    credentials: [{ name: 'SHOPIFY_ADMIN_TOKEN', value: token }],
    headers: { 'X-Shopify-Access-Token': token },
    authHint: 'Check SHOPIFY_ADMIN_TOKEN (an Admin API access token of a custom app).',
    hooks,
  });
  return { api, configError };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Obj;

const SHOP_QUERY = 'query Shop { shop { name myshopifyDomain currencyCode ianaTimezone setupRequired checkoutApiSupported ' +
  'primaryDomain { host sslEnabled } plan { displayName partnerDevelopment shopifyPlus } } }';

const COUNTS_QUERY = 'query Counts($all: String!, $unfulfilled: String!, $unpaid: String!, $refunded: String!) { ' +
  'all: ordersCount(query: $all) { count precision } ' +
  'unfulfilled: ordersCount(query: $unfulfilled) { count precision } ' +
  'unpaid: ordersCount(query: $unpaid) { count precision } ' +
  'refunded: ordersCount(query: $refunded) { count precision } }';

const APPS_QUERY = 'query Apps { appInstallations(first: 50) { nodes { app { title handle developerName } } } }';

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function registerShopifyTools(server: McpServer, shopify: ShopifyApi, now: () => number = Date.now): void {
  const tool = toolRegistrar(server, 'Shopify', TOOL_RISKS);
  const run = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    if (shopify.configError) throw new VendorError(shopify.configError);
    return graphql<T>(shopify.api, '/graphql.json', query, variables);
  };
  const count = (value: unknown) => ({ count: num(obj(value).count), precision: str(obj(value).precision, 20) });

  tool('shopify_shop', {
    title: 'Shopify shop status',
    description: 'The shop: name, domain and whether it has TLS, plan, currency, time zone, and whether setup or checkout need attention.',
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const data = await run<{ shop?: unknown }>(SHOP_QUERY);
    const s = obj(data.shop);
    const domain = obj(s.primaryDomain);
    const plan = obj(s.plan);
    return dataResult('shopify shop', {
      name: str(s.name, 200),
      myshopify_domain: str(s.myshopifyDomain, 200),
      primary_domain: str(domain.host, 200),
      ssl: bool(domain.sslEnabled),
      plan: str(plan.displayName, 60),
      development_store: bool(plan.partnerDevelopment),
      plus: bool(plan.shopifyPlus),
      currency: str(s.currencyCode, 10),
      timezone: str(s.ianaTimezone, 60),
      setup_required: bool(s.setupRequired),
      checkout_api_supported: bool(s.checkoutApiSupported),
    });
  });

  tool('shopify_order_counts', {
    title: 'Shopify recent order counts',
    description: 'How many orders were placed in the last N days (default 7, max 90), and how many of those are unfulfilled, unpaid or refunded. Counts only.',
    schema: z.object({ days: z.number().int().min(1).max(MAX_ORDER_DAYS).default(7) }),
    invalid: 'Invalid days: 1-' + MAX_ORDER_DAYS + '.',
  }, async ({ days }) => {
    const since = 'created_at:>=' + day(now() - days * 86_400_000);
    const data = await run<Obj>(COUNTS_QUERY, {
      all: since,
      unfulfilled: since + ' fulfillment_status:unfulfilled',
      unpaid: since + ' financial_status:pending',
      refunded: since + ' financial_status:refunded',
    });
    return dataResult('shopify order counts', {
      since: since.slice('created_at:>='.length),
      orders: count(data.all),
      unfulfilled: count(data.unfulfilled),
      unpaid: count(data.unpaid),
      refunded: count(data.refunded),
    });
  });

  tool('shopify_apps', {
    title: 'Shopify installed apps',
    description: 'The apps installed on the shop (title, handle, developer), up to 50. Needs the read_apps scope; reported as unavailable otherwise.',
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const data = await run<{ appInstallations?: unknown }>(APPS_QUERY);
    const nodes = obj(data.appInstallations).nodes;
    const apps = (Array.isArray(nodes) ? nodes : []).slice(0, 50).map((n) => obj(obj(n).app)).map((a) => ({
      title: str(a.title, 200), handle: str(a.handle, 100), developer: str(a.developerName, 200),
    }));
    return dataResult('shopify apps', { total: apps.length, apps });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerShopifyTools(server, createShopifyApi()));
}
