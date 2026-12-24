import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { AuditLog, VigylConfigSchema } from '@vigylx/daemon';
import { analyticsReport, parseDays } from './analytics';

const NL = String.fromCharCode(10);
let workspace: string;

function config(minutesPerHeal?: number) {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    ...(minutesPerHeal === undefined ? {} : { analytics: { minutes_per_heal: minutesPerHeal } }),
  });
}

function quiet(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function seedHeals(count: number): void {
  const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
  for (let i = 0; i < count; i++) {
    log.append({ type: 'command_run', actor: '42', target: 'npm test', outcome: 'success', detail: { status: 'completed', attempts: 2 } });
  }
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-analytics-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl analytics', () => {
  it('prints "not enough data" for an empty server and no time saved', (t) => {
    quiet(t);
    let text = '';
    assert.equal(analyticsReport({}, { loadConfig: () => config(), write: (chunk) => (text += chunk) }), 0);
    assert.ok(text.includes('MTTR (incident opened to resolved): not enough data (0 data points; 5 needed)'));
    assert.equal(/saved/i.test(text), false);
  });

  it('reports the self-heal rate from the audit log, as JSON too', (t) => {
    quiet(t);
    seedHeals(5);
    let text = '';
    assert.equal(analyticsReport({ json: true }, { loadConfig: () => config(), write: (chunk) => (text += chunk) }), 0);
    const json = JSON.parse(text) as { selfHeal: { points: number; rate: number }; perPerson: Array<Record<string, unknown>>; timeSaved?: unknown };
    assert.equal(json.selfHeal.points, 5);
    assert.equal(json.selfHeal.rate, 1);
    assert.equal(json.timeSaved, undefined);
    assert.equal(json.perPerson[0]?.['owner'], undefined);
    assert.equal(json.perPerson[0]?.['label'], 'Telegram chat 42');
  });

  it('shows time saved only as the labelled assumption', (t) => {
    quiet(t);
    seedHeals(2);
    let text = '';
    assert.equal(analyticsReport({}, { loadConfig: () => config(10), write: (chunk) => (text += chunk) }), 0);
    assert.ok(text.includes('Estimated time saved (an assumption, not a measurement): 2 successful heals x 10 min each'));
  });

  it('refuses a bad --days', (t) => {
    const read = quiet(t);
    assert.equal(parseDays('0'), undefined);
    assert.equal(parseDays('7.5'), undefined);
    assert.equal(parseDays('9999'), undefined);
    assert.equal(parseDays('7'), 7);
    assert.equal(analyticsReport({ days: 'soon' }, { loadConfig: () => config() }), 1);
    assert.match(read(), /--days/);
  });
});
