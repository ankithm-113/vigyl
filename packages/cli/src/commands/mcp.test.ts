import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { findVigylRoot, mcpScaffold, renderTemplate, scaffoldNames, validMcpName } from './mcp';

/** The real templates, so a placeholder the scaffolder does not fill fails here. */
const TEMPLATES = path.resolve(__dirname, '..', '..', '..', 'mcp-servers', 'templates');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A minimal checkout: the root package.json, mcp-servers with one server, and the templates. */
function fakeCheckout(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-scaffold-'));
  dirs.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'vigyl', workspaces: ['packages/*'] }));
  const pkg = path.join(root, 'packages', 'mcp-servers');
  fs.mkdirSync(path.join(pkg, 'src', 'github'), { recursive: true });
  fs.mkdirSync(path.join(pkg, 'src', 'shared'));
  fs.writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: '@vigylx/mcp-servers', bin: { 'vigyl-mcp-github': 'dist/github/index.js' } }, null, 2) +
      String.fromCharCode(10),
  );
  fs.cpSync(TEMPLATES, path.join(pkg, 'templates'), { recursive: true });
  return root;
}

function quiet<T>(fn: () => T): T {
  const log = console.log;
  const error = console.error;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    return fn();
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe('mcp scaffold names', () => {
  it('accepts 2-32 lowercase letters, digits and single dashes, starting with a letter', () => {
    for (const ok of ['demo', 'k8', 'grafana-cloud', 'a'.repeat(32)]) assert.ok(validMcpName(ok), ok);
    for (const bad of ['', 'a', 'a'.repeat(33), 'Demo', '9lives', '-demo', 'demo-', 'de--mo', 'de_mo', '../x', 'a/b', 'a.b', 'de mo']) {
      assert.ok(!validMcpName(bad), bad);
    }
  });

  it('derives the identifiers', () => {
    assert.deepEqual(scaffoldNames('grafana-cloud'), {
      name: 'grafana-cloud',
      snake: 'grafana_cloud',
      pascal: 'GrafanaCloud',
      env: 'GRAFANA_CLOUD',
      title: 'Grafana Cloud',
    });
  });

  it('fills every placeholder in the real templates', () => {
    for (const file of fs.readdirSync(TEMPLATES)) {
      const out = renderTemplate(fs.readFileSync(path.join(TEMPLATES, file), 'utf8'), scaffoldNames('k8-demo'));
      assert.ok(!/__[A-Z]+__/.test(out), file);
      assert.ok(out.includes('K8Demo'), file);
    }
  });
});

describe('vigyl mcp scaffold', () => {
  it('finds the checkout root from a subdirectory, and nothing outside one', () => {
    const root = fakeCheckout();
    assert.equal(findVigylRoot(path.join(root, 'packages', 'mcp-servers', 'src')), root);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-not-a-checkout-'));
    dirs.push(outside);
    assert.equal(findVigylRoot(outside), undefined);
    assert.equal(quiet(() => mcpScaffold('demo', { cwd: outside })), 1);
  });

  it('writes the server, its test and the bin entry', () => {
    const root = fakeCheckout();
    const pkgDir = path.join(root, 'packages', 'mcp-servers');
    assert.equal(quiet(() => mcpScaffold('demo', { cwd: root })), 0);

    const server = fs.readFileSync(path.join(pkgDir, 'src', 'demo', 'index.ts'), 'utf8');
    assert.match(server, /export const TOOL_RISKS/);
    assert.match(server, /registerDemoTools/);
    assert.match(server, /DEMO_TOKEN/);
    assert.ok(fs.existsSync(path.join(pkgDir, 'src', 'demo', 'index.test.ts')));

    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    assert.deepEqual(pkg.bin, { 'vigyl-mcp-github': 'dist/github/index.js', 'vigyl-mcp-demo': 'dist/demo/index.js' });
  });

  it('refuses bad names, reserved names, existing servers and existing bins', () => {
    const root = fakeCheckout();
    for (const name of ['../escape', 'Demo', 'x', 'shared', 'templates', 'github']) {
      assert.equal(quiet(() => mcpScaffold(name, { cwd: root })), 1, name);
    }
    assert.ok(!fs.existsSync(path.join(root, 'packages', 'escape')));

    const pkgFile = path.join(root, 'packages', 'mcp-servers', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { bin: Record<string, string> };
    pkg.bin['vigyl-mcp-taken'] = 'dist/taken/index.js';
    fs.writeFileSync(pkgFile, JSON.stringify(pkg));
    assert.equal(quiet(() => mcpScaffold('taken', { cwd: root })), 1);
    assert.ok(!fs.existsSync(path.join(root, 'packages', 'mcp-servers', 'src', 'taken')));
  });
});
