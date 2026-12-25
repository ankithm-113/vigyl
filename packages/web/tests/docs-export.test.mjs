import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

// Run on freshly exported HTML, independently of the route generator.
const docs = new Map();
for (const file of readdirSync('out/docs', { recursive: true })) {
  if (!file.endsWith('index.html')) continue;
  const path = '/docs/' + file.slice(0, -'index.html'.length).replaceAll(String.fromCharCode(92), '/');
  docs.set(path, readFileSync('out/docs/' + file, 'utf8').split('<main')[1]?.split('</main>')[0] ?? '');
}

test('all exported docs pages share a complete sidebar with exactly one current page', () => {
  assert.equal(docs.size, 37);
  for (const [path, html] of docs) {
    const menu = html.match(/<nav [^>]*id="topics"[^>]*>(.*?)<[/]nav>/s)?.[1];
    assert.ok(menu, path);
    const links = [...menu.matchAll(/<a [^>]*href="([^"]+)"[^>]*>/g)];
    assert.deepEqual(links.map(link => link[1]).sort(), [...docs.keys()].sort(), path);
    assert.deepEqual(links.filter(link => link[0].includes('aria-current="page"')).map(link => link[1]), [path]);
    assert.match(html, /<h1>/);
  }
});

test('exported docs links, heading anchors and adjacent pages resolve', () => {
  for (const [path, html] of docs) {
    for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
      const { pathname, hash } = new URL(href, 'https://example.org' + path);
      if (!pathname.startsWith('/docs/')) continue;
      const target = docs.get(pathname);
      assert.ok(target, path + ' links to ' + href);
      if (hash) assert.ok(target.includes('id="' + hash.slice(1) + '"'), path + ' links to ' + href);
    }
    const order = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>/g)].slice(0, docs.size).map(match => match[1]);
    const index = order.indexOf(path);
    for (const [rel, target] of [['prev', order[index - 1]], ['next', order[index + 1]]]) {
      const link = html.match(new RegExp('<a [^>]*rel="' + rel + '"[^>]*>'))?.[0];
      assert.equal(link?.match(/href="([^"]+)"/)?.[1], target, path + ' ' + rel);
    }
  }
});

const enterprise = readFileSync('out/enterprise/index.html', 'utf8');

test('Enterprise is linked from navigation, footer and the Enterprise plan and leads to checkout', () => {
  const pricing = readFileSync('out/pricing/index.html', 'utf8');
  assert.match(pricing, /<header[^>]*>.*?href="[/]enterprise">Enterprise<[/]a>.*?<[/]header>/s);
  assert.match(pricing, /<footer[^>]*>.*?href="[/]enterprise">Enterprise<[/]a>.*?<[/]footer>/s);
  const card = pricing.match(/<article><small>Enterprise<[/]small>.*?<[/]article>/s)?.[0];
  assert.ok(card?.includes('href="/enterprise">Learn more</a>'));
  assert.ok(enterprise.includes('href="/checkout?plan=enterprise">Buy Enterprise'));
  assert.ok(enterprise.includes('href="#contact">Talk to us'));
});

test('every internal link and fragment resolves in the static export', () => {
  const pages = new Map();
  for (const file of readdirSync('out', { recursive: true })) {
    if (!file.endsWith('index.html')) continue;
    const path = '/' + file.slice(0, -'index.html'.length).replaceAll(String.fromCharCode(92), '/');
    pages.set(path, readFileSync('out/' + file, 'utf8'));
  }
  for (const [path, html] of pages) {
    for (const [, href] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      const url = new URL(href, 'https://example.org' + path);
      if (url.origin !== 'https://example.org') continue;
      const target = pages.get(url.pathname.endsWith('/') ? url.pathname : url.pathname + '/');
      assert.ok(target, path + ' links to ' + href);
      if (url.hash) assert.ok(target.includes('id="' + url.hash.slice(1) + '"'), path + ' links to ' + href);
    }
  }
});

test('the Enterprise contact form and Netlify registration accept the same fields', () => {
  for (const html of [enterprise, readFileSync('out/__forms.html', 'utf8')]) {
    const form = html.match(/<form [^>]*name="enterprise"[^>]*>.*?<[/]form>/s)?.[0];
    assert.ok(form);
    for (const attr of ['method="post"', 'action="/__forms.html"', 'data-netlify="true"', 'data-netlify-honeypot="bot-field"']) {
      assert.ok(form.split('>')[0].includes(attr), attr);
    }
    const fields = [...form.matchAll(/<(?:input|select|textarea) [^>]*name="([^"]+)"[^>]*>/g)];
    assert.deepEqual(fields.map(field => field[1]).sort(), ['bot-field', 'company', 'email', 'form-name', 'message', 'name', 'team-size']);
    const tags = Object.fromEntries(fields.map(([tag, name]) => [name, tag]));
    assert.match(tags['form-name'], /type="hidden"/);
    assert.match(tags['form-name'], /value="enterprise"/);
    assert.match(tags.email, /type="email"/);
    for (const name of ['name', 'email', 'company', 'team-size']) assert.match(tags[name], / required/);
    assert.match(tags['team-size'], /^<select /);
    const sizes = [...form.matchAll(/<option>([^<]+)<[/]option>/g)].map(match => match[1]);
    assert.deepEqual(sizes, ['1-10', '11-50', '51-200', '200+']);
    assert.match(tags.message, /^<textarea .*maxlength="2000"/i);
    assert.doesNotMatch(tags.message, / required/);
  }
  assert.match(enterprise, /<output aria-live="polite">/);
});
