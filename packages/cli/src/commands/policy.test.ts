import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema } from '@vigylx/daemon';
import { policyTest, policyValidate } from './policy';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
let workspace: string;

function options() {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
      }),
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function writePolicy(value: unknown): void {
  fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.vigyl', 'policy.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-m15-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const GUIDE = {
  version: 1,
  rules: [
    { id: 'no-prod-drops', match: { command: '(?i)drop' + BS + 's+(table|database)', env: 'production' }, action: 'deny', message: 'DROP is blocked in production. Use a migration.' },
    { id: 'business-hours-deploys', match: { intent: 'deploy', env: 'production' }, when: { outside: 'Mon-Fri 09:00-18:00 Asia/Kolkata' }, action: 'require_approval', approvers: ['role:admin'] },
    { id: 'readonly-for-viewers', match: { role: 'viewer' }, action: 'allow_only', risk: ['read'] },
  ],
};

describe('vigyl policy validate', () => {
  it('says there is no policy when there is none', (t) => {
    const out = output(t);
    assert.equal(policyValidate(options()), 0);
    assert.match(out(), new RegExp('No policy file'));
  });

  it('lists the rules of a valid file', (t) => {
    writePolicy(GUIDE);
    const out = output(t);
    assert.equal(policyValidate(options()), 0);
    assert.match(out(), new RegExp('3 rule'));
  });

  it('exits 1 with every problem', (t) => {
    writePolicy({ version: 1, rules: [{ id: 'a', match: { command: '(a+)+' }, action: 'deny' }, { id: 'b', match: {}, action: 'deny', unless_grant: 'prod:write' }] });
    const out = output(t);
    assert.equal(policyValidate(options()), 1);
    assert.match(out(), new RegExp('refuses every command'));
    assert.match(out(), new RegExp('exponential'));
    assert.match(out(), new RegExp('only allowed on require_approval'));
  });
});

describe('vigyl policy test', () => {
  it('shows the decision and rule id', (t) => {
    writePolicy(GUIDE);
    const out = output(t);
    assert.equal(policyTest('psql prod -c "DROP TABLE users"', {}, options()), 0);
    assert.match(out(), new RegExp('deny [(]rule no-prod-drops[)]'));
  });

  it('honours --role and --at', (t) => {
    writePolicy(GUIDE);
    const out = output(t);
    assert.equal(policyTest('./deploy.sh production', { role: 'member', intent: 'deploy', at: '2026-12-24T20:00:00Z' }, options()), 0);
    assert.match(out(), new RegExp('require_approval [(]rule business-hours-deploys[)]'));
    assert.equal(policyTest('make', { role: 'viewer' }, options()), 0);
    assert.match(out(), new RegExp('deny [(]rule readonly-for-viewers[)]'));
    assert.equal(policyTest('ls', { role: 'viewer' }, options()), 0);
    assert.match(out(), new RegExp('allow_only [(]rule readonly-for-viewers[)]'));
  });

  it('refuses a bad --role or --at', (t) => {
    writePolicy(GUIDE);
    output(t);
    assert.equal(policyTest('ls', { role: 'root' }, options()), 1);
    assert.equal(policyTest('ls', { at: 'yesterday' }, options()), 1);
  });
});
