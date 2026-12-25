import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { groups, pages, searchIndex } from './docs';
import { search } from './docs/search';

const topics = {
  'getting-started': ['installation', 'phone-app', 'first-command', 'windows', 'arm'],
  configuration: ['config-file', 'environment'],
  agents: ['overview', 'supervisor', 'monitor', 'mcp-hub'],
  integrations: ['slack', 'datadog', 'pagerduty', 'github', 'firebase', 'database'],
  features: ['self-healing', 'approvals', 'dashboard', 'desktop', 'webhooks', 'teams', 'saml', 'audit-log', 'plans-and-licences'],
  automation: ['rest-api', 'plugins', 'custom-agents'],
  releases: ['v2-0', 'v1-9', 'v1-6', 'v1-3', 'v1-1'],
  reference: ['cli', 'troubleshooting'],
};

test('the sidebar and static page registry cover every topic once', () => {
  const expected = ['/docs/', ...Object.entries(topics).flatMap(([section, names]) =>
    names.map(name => '/docs/' + section + '/' + name + '/'))];
  assert.deepEqual(groups.flatMap(group => group.pages.map(page => page.href)), expected);
  assert.deepEqual(pages.map(page => page.href), expected);
});

test('internal references and fragment links resolve, including old footer targets', () => {
  const links = ['/docs/#config', '/docs/#requirements'];
  for (const page of pages) {
    const ids = page.sections.map(section => section.id);
    assert.equal(new Set(ids).size, ids.length, page.href);
    for (const block of page.sections.flatMap(section => section.blocks)) {
      if (typeof block !== 'string' && 'href' in block) links.push(block.href);
    }
  }
  for (const href of links) {
    if (href === '/pricing/') continue;
    const [path, anchor] = href.split('#');
    const target = pages.find(page => page.href === path);
    assert.ok(target, href);
    if (anchor) assert.ok(target.sections.some(section => section.id === anchor), href);
  }
});

test('the index includes every title and ranks exact title matches first', () => {
  assert.equal(searchIndex.length, pages.length);
  for (const page of pages) {
    assert.equal(search(searchIndex, page.title)[0]?.href, page.href);
  }
});

test('search finds headings, prose, code and reference rows with anchored results', () => {
  const find = (query: string) => search(searchIndex, query).map(result => result.href);
  assert.equal(find('SIGN the exact body')[0], '/docs/features/webhooks/#sign');
  assert.ok(find('clock').includes('/docs/reference/troubleshooting/#phone'));
  assert.ok(find('expo start').includes('/docs/getting-started/phone-app/#expo'));
  assert.ok(find('monitor.cooldown_seconds').includes('/docs/configuration/config-file/#monitor'));
  assert.deepEqual(find('    '), []);
  assert.deepEqual(find('nonexistent-expression'), []);
});

test('every documented vigyl command exists in CLI help and the reference covers them all', () => {
  const allowed = new Set('init doctor start stop status logs dashboard device license team slack webhook slm analyze oncall saml agent audit api-key api plugin help'.split(' '));
  const documented = new Set<string>();
  for (const page of pages) {
    for (const match of JSON.stringify(page).matchAll(/(^|[^a-zA-Z0-9])vigyl +([a-zA-Z0-9_-]+)/g)) {
      const command = match[2]!;
      if (command === '--version' || command === '--help') continue;
      assert.ok(allowed.has(command), page.href + ' mentions ' + match[0]);
      if (page.slug === 'cli') documented.add(command);
    }
    assert.doesNotMatch(JSON.stringify(page), /--approved|vigyl[.]dev[/]terminal/i);
  }
  assert.deepEqual(documented, allowed);
});

test('the environment reference covers the variables the daemon loader reads', () => {
  const source = readFileSync('../daemon/src/config.ts', 'utf8');
  const names = source.split("process.env['").slice(1).map(part => part.split("'")[0]);
  const environment = pages.find(page => page.slug === 'environment')!;
  const variables = environment.sections.flatMap(section => section.blocks.flatMap(block =>
    typeof block === 'object' && 'rows' in block ? block.rows.map(([name]) => name) : []));
  // VIGYL_SHELL is a runtime shell override documented in CONFIGURATION.md.
  assert.deepEqual(new Set(variables), new Set([...names, 'VIGYL_SHELL']));
});

test('the docs state the approval, webhook, terminal and plan limits', () => {
  function feature(slug: string) {
    return JSON.stringify(pages.find(page => page.slug === slug)).toLowerCase();
  }
  assert.match(feature('approvals'), /no flag or setting that skips approvals.*one deliberate exception is a webhook you set to allow-destructive/);
  for (const term of ['allow-destructive on', 'x-vigyl-signature', 'x-vigyl-timestamp', 'timestamp.body', 'off by default']) {
    assert.ok(feature('webhooks').includes(term), term);
  }
  for (const term of ['127.0.0.1', 'dashboard.terminal', 'off by default']) assert.ok(feature('dashboard').includes(term));
  for (const term of ['100 commands per month', '10 seats', 'unlimited seats', 'priority email support']) {
    assert.ok(feature('plans-and-licences').includes(term));
  }
});

test('the Month 8 pages state the desktop, SAML and platform limits', () => {
  const doc = (slug: string) => JSON.stringify(pages.find(page => page.slug === slug)).toLowerCase();
  for (const term of ['vigyl://open/terminal', 'never run a command', 'open anyway', 'smartscreen', 'no shell', 'no release']) {
    assert.ok(doc('desktop').includes(term), term);
  }
  for (const term of ['enterprise', 'off by default', 'plain http on 127.0.0.1', 'allowed_email_domains', 'session_hours', '--no-required']) {
    assert.ok(doc('saml').includes(term), term);
  }
  for (const term of ['no wsl', 'pwsh', 'powershell 5.1', 'not a service', 'install.ps1']) assert.ok(doc('windows').includes(term), term);
  for (const term of ['not been through these steps', 'npm rebuild -g node-pty', '64-bit raspberry pi os']) assert.ok(doc('arm').includes(term), term);
  assert.ok(doc('cli').includes('vigyl doctor --pty'));
});

test('the Month 9 and 10 pages state the API, plugin, agent and audit limits', () => {
  const doc = (slug: string) => JSON.stringify(pages.find(page => page.slug === slug)).toLowerCase();
  for (const term of ['off by default', '127.0.0.1 port 8475', 'can never approve', 'there is no approve endpoint', 'authorization: bearer <your-api-key>', 'too many requests', 'no cors header']) {
    assert.ok(doc('rest-api').includes(term), term);
  }
  assert.doesNotMatch(doc('rest-api'), /vgk_[a-z0-9_-]{8,}/);
  for (const term of ['--ignore-scripts', 'type yes', 'integrity', 'installs disabled', 'readonlyhint is ignored', 'trust_tools', 'never sees openai_api_key']) {
    assert.ok(doc('plugins').includes(term), term);
  }
  for (const term of ['/agent <name> <request>', 'cannot skip an approval', 'no requireapproval', 'no flag that approves in advance']) {
    assert.ok(doc('custom-agents').includes(term), term);
  }
  for (const term of ['always on', 'hash of the one before it', 'never a key', 'retention_days', 'exits 1', 'monitor.anomaly is off by default']) {
    assert.ok(doc('audit-log').includes(term), term);
  }
});
