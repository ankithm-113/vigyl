import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createWordPressApi, newerVersion, registerWordPressTools } from './index';
import type { Runner } from './index';

const USER = 'vigyl-bot';
const APP_PASSWORD = fakeSecret('wpapp');
const servers: FakeServer[] = [];
const dirs: string[] = [];
const seen: string[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

async function setup(site: FakeRoute[] = [], wporg: FakeRoute[] = [], extra: Record<string, string> = {}, run?: Runner) {
  const fake = await startFake('', site);
  const org = await startFake('', wporg);
  servers.push(fake, org);
  const env = { WP_URL: fake.baseUrl, WP_ALLOW_PRIVATE_HTTP: 'true', WP_USER: USER, WP_APP_PASSWORD: APP_PASSWORD, ...extra };
  const api = { ...createWordPressApi(env, { baseUrl: org.baseUrl }), ...(run ? { run } : {}) };
  const tools = captureTools((server) => registerWordPressTools(server, api), seen);
  return { fake, org, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const basic = 'Basic ' + Buffer.from(USER + ':' + APP_PASSWORD).toString('base64');

describe('WordPress server', () => {
  it('declares risks: reads only, an update and a backup are writes', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.wp_update_plugin, 'write');
    assert.equal(TOOL_RISKS.wp_backup, 'write');
    assert.equal(TOOL_RISKS.woo_order_counts, 'read');
  });

  it('refuses plain http without the opt-in and sends nothing', async () => {
    const fake = await startFake('', []);
    servers.push(fake);
    const api = createWordPressApi({ WP_URL: fake.baseUrl, WP_USER: USER, WP_APP_PASSWORD: APP_PASSWORD });
    const tools = captureTools((server) => registerWordPressTools(server, api));
    assert.match(errorText(await tools.get('wp_site_health')!.call({})), /WP_ALLOW_PRIVATE_HTTP=true/);
    assert.equal(fake.requests.length, 0);
  });

  it('reads site health with Basic auth, and tolerates a failing check', async () => {
    const { fake, call } = await setup([
      { body: { name: 'Shop', url: 'https://shop.example', namespaces: ['wp/v2', 'wc/v3', 'backup-plugin/v1'] } },
      { body: { test: 'background_updates', status: 'good', label: 'Background updates are working' } },
      { status: 500, body: {} },
      { body: { status: 'good', label: 'HTTPS' } },
      { body: { status: 'recommended', label: 'Could not reach WordPress.org' } },
      { body: { status: 'good', label: 'Auth header' } },
    ], [], { WP_BACKUP_ROUTE: '/backup-plugin/v1/backup' });
    const data = payload(await call('wp_site_health', {}));
    assert.equal(fake.requests[0]!.headers.authorization, basic);
    assert.equal(fake.requests[0]!.path, '/wp-json/');
    assert.equal(fake.requests[1]!.path, '/wp-json/wp-site-health/v1/tests/background-updates');
    assert.equal(data.woocommerce, true);
    assert.equal(data.backup_route_present, true);
    assert.equal(data.checks[1].status, 'unavailable');
    assert.equal(data.checks[3].status, 'recommended');
  });

  it('lists plugins and finds updates in the WordPress.org directory, sending only the slug there', async () => {
    const { org, call } = await setup(
      [{ body: [
        { plugin: 'akismet/akismet', name: 'Akismet', version: '5.3', status: 'active' },
        { plugin: 'premium-thing/premium', name: 'Premium', version: '1.0', status: 'inactive' },
      ] }],
      [
        (req) => ({ body: req.query.get('request[slug]') === 'akismet' ? { version: '5.3.5' } : {} }),
        { status: 404, body: { error: 'Plugin not found.' } },
      ],
    );
    const data = payload(await call('wp_plugins', {}));
    assert.equal(data.total, 2);
    assert.equal(data.updates_available, 1);
    const akismet = data.plugins.find((p: { slug: string }) => p.slug === 'akismet');
    assert.equal(akismet.latest, '5.3.5');
    assert.equal(akismet.update_available, true);
    assert.equal(data.plugins.find((p: { slug: string }) => p.slug === 'premium-thing').latest, 'unknown');
    for (const req of org.requests) assert.equal(req.headers.authorization, undefined);
  });

  it('counts users across pages and never returns a name', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: 'person' + i }));
    const { fake, call } = await setup([{ body: page(100) }, { body: page(7) }]);
    const data = payload(await call('wp_users_count', {}));
    assert.deepEqual(data, { count: 107, capped: false });
    assert.equal(fake.requests[1]!.query.get('page'), '2');
    assert.equal(fake.requests[0]!.query.get('_fields'), 'id');
  });

  it('reads WooCommerce order counts and stock, with analytics optional', async () => {
    const { call } = await setup([
      { body: [{ slug: 'processing', name: 'Processing', total: 4 }, { slug: 'completed', name: 'Completed', total: 90 }] },
      { body: [{ id: 3, name: 'Mug', sku: 'MUG', stock_quantity: 0 }] },
      { status: 404, body: { code: 'rest_no_route', message: 'No route' } },
    ]);
    assert.equal(payload(await call('woo_order_counts', {}))[1].total, 90);
    const stock = payload(await call('woo_stock', {}));
    assert.equal(stock.out_of_stock[0].name, 'Mug');
    assert.match(stock.low_stock, /unavailable/);
  });

  it('updates a plugin only through WP-CLI in WP_PATH, and explains when it is not set', async () => {
    const wp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-wp-')));
    dirs.push(wp);
    fs.writeFileSync(path.join(wp, 'wp-load.php'), '');
    const calls: Array<{ bin: string; args: readonly string[]; cwd: string }> = [];
    const run: Runner = async (bin, args, cwd) => {
      calls.push({ bin, args, cwd });
      return { code: 0, stdout: '[{"name":"akismet","old_version":"5.3","new_version":"5.3.5","status":"Updated"}]', stderr: '' };
    };
    const without = await setup([], [], {}, run);
    assert.match(errorText(await without.call('wp_update_plugin', { slug: 'akismet' })), /REST API cannot update plugin code/);
    const { call } = await setup([], [], { WP_PATH: wp }, run);
    assert.match(errorText(await call('wp_update_plugin', { slug: '--path=/etc' })), /Invalid slug/);
    assert.match(errorText(await call('wp_update_plugin', { slug: '../x' })), /Invalid slug/);
    const data = payload(await call('wp_update_plugin', { slug: 'akismet' }));
    assert.equal(data.updated[0].new_version, '5.3.5');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { bin: 'wp', args: ['plugin', 'update', 'akismet', '--format=json', '--path=' + wp], cwd: wp });
  });

  it('backs up only through a configured route the site actually has', async () => {
    const none = await setup();
    assert.match(errorText(await none.call('wp_backup', {})), /No backup route is configured/);
    const missing = await setup([{ body: { namespaces: ['wp/v2'] } }], [], { WP_BACKUP_ROUTE: '/backup-plugin/v1/backup' });
    assert.match(errorText(await missing.call('wp_backup', {})), /does not offer/);
    const bad = await setup([], [], { WP_BACKUP_ROUTE: 'https://elsewhere.example/x' });
    assert.match(errorText(await bad.call('wp_backup', {})), /must look like/);
    const { fake, call } = await setup([{ body: { namespaces: ['backup-plugin/v1'] } }, { body: { job: 'b1', api_token: fakeSecret('tok') } }], [], { WP_BACKUP_ROUTE: '/backup-plugin/v1/backup' });
    const data = payload(await call('wp_backup', {}));
    assert.equal(fake.requests[1]!.method, 'POST');
    assert.equal(fake.requests[1]!.path, '/wp-json/backup-plugin/v1/backup');
    assert.equal(data.reply.api_token, '[redacted]');
  });

  it('compares versions and never shows the application password', () => {
    assert.equal(newerVersion('5.3.5', '5.3'), true);
    assert.equal(newerVersion('5.3', '5.3.0'), false);
    assert.equal(newerVersion('1.10', '1.9'), true);
    for (const text of seen) assert.ok(!text.includes(APP_PASSWORD));
  });
});
