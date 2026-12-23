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
  assert.equal(docs.size, 24);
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
