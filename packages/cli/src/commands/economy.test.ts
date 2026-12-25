import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { loadPurchases, packageDigest, parseAgentPackage, type VigylConfig } from '@vigylx/daemon';
import { agentPackageInstall, purchasesBudget, purchasesList, usageCommand } from './economy';
import { closedTerminal, setPromptTerminal } from '../prompt';

let workspace: string;
const out: string[] = [];
const write = (text: string): void => {
  out.push(text);
};

function options() {
  return { loadConfig: () => ({ workspace_root: workspace } as unknown as VigylConfig), write, configPath: path.join(workspace, 'vigyl.config.json') };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-economy-'));
  out.length = 0;
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl purchases', () => {
  it('sets the budget and lists it; purchases stay off without the config block', () => {
    assert.equal(purchasesBudget({ currency: 'usd', monthly: '50.00', perPurchase: '20' }, options()), 0);
    const loaded = loadPurchases(path.join(workspace, '.vigyl'));
    assert.ok(loaded.ok);
    if (loaded.ok) assert.deepEqual(loaded.file.budget, { currency: 'usd', monthly_minor: 5000, per_purchase_minor: 2000 });
    assert.equal(purchasesList(options()), 0);
    assert.match(out.join(' '), /Agent purchases: off/);
  });

  it('refuses a per-purchase cap above the monthly one, and bad amounts', () => {
    assert.equal(purchasesBudget({ currency: 'usd', monthly: '5', perPurchase: '20' }, options()), 1);
    assert.equal(purchasesBudget({ currency: 'dollars', monthly: '5', perPurchase: '1' }, options()), 1);
    assert.equal(purchasesBudget({ currency: 'usd', monthly: 'lots', perPurchase: '1' }, options()), 1);
  });
});

describe('vigyl usage', () => {
  it('prints the report and exports one signed with the licence key, without the key in it', () => {
    assert.equal(usageCommand({}, options()), 0);
    assert.match(out.join(' '), /Actions: 0/);
    assert.equal(usageCommand({ export: path.join(workspace, 'u.json') }, options()), 1, 'no licence key, no signature');
    const key = 'vgl_' + 'u'.repeat(43);
    fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vigyl', 'license.key'), key);
    assert.equal(usageCommand({ export: path.join(workspace, 'u.json') }, options()), 0);
    const text = fs.readFileSync(path.join(workspace, 'u.json'), 'utf8');
    assert.equal(text.includes(key), false);
    assert.equal(JSON.parse(text).signature.alg, 'HMAC-SHA256');
  });
});

describe('vigyl agent install-package', () => {
  it('installs nothing without a typed yes', async () => {
    const base = parseAgentPackage({
      name: 'ssl-guardian', version: '1.0.0', title: 'SSL guardian', description: 'Watches certificates.', author: 'A', category: 'security',
      agent: { name: 'ssl-guardian', description: 'Certificates.', systemPrompt: 'Watch certificates.', tools: [] },
      permissions: { tools: {}, env: [], network: 'none', files: 'none' },
      revenue: { price_cents: 0, author_share: 0.8 },
    });
    const pkg = { ...base, review: { status: 'approved', reviewer: 'vigyl', reviewed_at: '2026-12-25', digest: packageDigest(base) } };
    const file = path.join(workspace, 'pkg.json');
    fs.writeFileSync(file, JSON.stringify(pkg));
    assert.equal(await agentPackageInstall(file, { ...options(), prompt: async () => 'no' }), 1);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'agents', 'ssl-guardian.json')), false);
    // A closed stdin: no answer is a no.
    setPromptTerminal(closedTerminal());
    const error = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await agentPackageInstall(file, { ...options() }), 1);
    } finally {
      console.error = error;
      setPromptTerminal();
    }
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'agents', 'ssl-guardian.json')), false);
    assert.equal(await agentPackageInstall(file, { ...options(), prompt: async () => 'yes' }), 0);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'agents', 'ssl-guardian.json')), true);
  });
});
