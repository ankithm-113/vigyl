import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { BillingManager, ConfigError, logger } from '@vigylx/daemon';
import { analyze, type AnalyzeLogs, type LogAnalysisResult } from './analyze';

const newline = String.fromCharCode(10);
const note = 'Not run. To run one, send it to Vigyl from your phone, Slack, Telegram or the dashboard terminal; destructive ones still need approval.';
const result: LogAnalysisResult = {
  source: 'file:server log',
  linesRead: 12,
  errorCount: 3,
  warningCount: 2,
  timeRange: { first: '09:00', last: '09:05' },
  summary: 'The worker ran out of space.',
  anomalies: [{
    severity: 'high',
    description: 'Disk full',
    lines: ['Write failed', 'No space left', 'Retry failed'],
  }],
  suggestions: [
    { fix: 'Check free space.', command: 'df -h' },
    { fix: 'Review retention.', command: null },
  ],
};

function fixture(t: TestContext, analyzeLogs: AnalyzeLogs = async () => result) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vigyl-analyze-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(console, 'log', (text: string) => stdout.push(text));
  t.mock.method(console, 'error', (text: string) => stderr.push(text));
  const config = {
    workspace_root: root,
    analyze: { paths: [tmpdir()] },
    provider: 'openai' as const,
    openai: { api_key: 'unused', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 1, upgrade_url: 'https://example.com' },
  };
  async function usage() {
    const billing = new BillingManager({ stateDir: join(root, '.vigyl'), billingUrl: config.billing.url });
    await billing.init();
    return billing.getUsageSummary().used;
  }
  return {
    root, stdout, stderr, usage,
    deps: { analyzeLogs, loadConfig: () => config, stderrIsTTY: false },
    plain: () => stripVTControlCharacters(stdout.join(newline)),
  };
}

describe('vigyl analyze', () => {
  for (const options of [{}, { file: 'server log', service: 'web' }, { file: '' }, { service: ' ' }]) {
    it(`returns usage before loading config for ${JSON.stringify(options)}`, async t => {
      const { stdout, stderr, deps } = fixture(t);
      const loadConfig = t.mock.fn(deps.loadConfig);
      assert.equal(await analyze(options, { ...deps, loadConfig }), 2);
      assert.equal(loadConfig.mock.callCount(), 0);
      assert.deepEqual(stdout, []);
      assert.deepEqual(stderr, ['Usage: vigyl analyze (--file <path> | --service <name>) [--json]']);
    });
  }

  it('analyses a local file and prints two examples, numbered fixes and the warning', async t => {
    const { root, deps, plain, stderr } = fixture(t, async (source, options) => {
      assert.deepEqual(source, { kind: 'file', path: 'server log' });
      assert.equal(options.allowAnyPath, true);
      assert.deepEqual(options.allowedPaths, [root, realpathSync.native(tmpdir())]);
      assert.equal(options.llm.name, 'openai');
      assert.equal(options.llm.model, 'test-model');
      options.onProgress?.('reading');
      options.onProgress?.('analysing', 12);
      return result;
    });
    assert.equal(await analyze({ file: 'server log' }, deps), 0);
    assert.deepEqual(stderr, []);
    assert.equal(plain(), [
      'Log analysis · file:server log',
      'The worker ran out of space.',
      '12 lines · 3 errors · 2 warnings',
      '09:00 – 09:05',
      '',
      'Anomalies',
      '[high] Disk full',
      '  Write failed',
      '  No space left',
      '',
      'Suggestions',
      '1. Check free space.',
      '$ df -h',
      '2. Review retention.',
      '',
      note,
    ].join(newline));
  });

  it('passes a service name unchanged and omits empty sections and absent timestamps', async t => {
    const { deps, plain } = fixture(t, async source => {
      assert.deepEqual(source, { kind: 'service', name: 'web@2.service' });
      return {
        source: 'service:web@2.service', summary: 'Healthy.', linesRead: 20,
        errorCount: 0, warningCount: 0, timeRange: null, anomalies: [], suggestions: [],
      };
    });
    assert.equal(await analyze({ service: 'web@2.service' }, deps), 0);
    assert.equal(plain(), [
      'Log analysis · service:web@2.service', 'Healthy.', '20 lines · 0 errors · 0 warnings',
    ].join(newline));
  });

  it('includes the warning even for suggestions without commands', async t => {
    const { deps, plain } = fixture(t, async () => ({
      ...result, anomalies: [], suggestions: [{ fix: 'Review retention.', command: null }],
    }));
    assert.equal(await analyze({ file: 'server log' }, deps), 0);
    assert.ok(plain().endsWith(['Suggestions', '1. Review retention.', '', note].join(newline)));
  });

  for (const stderrIsTTY of [false, true]) {
    it(`writes only the full JSON result to stdout with stderr TTY = ${stderrIsTTY}`, async t => {
      const wasSilent = logger.silent;
      const { deps, stdout, stderr } = fixture(t, async (_, options) => {
        options.onProgress?.('reading');
        options.onProgress?.('analysing', 12);
        return result;
      });
      const loadConfig = () => {
        assert.equal(logger.silent, true);
        return deps.loadConfig();
      };
      assert.equal(await analyze({ file: 'server log', json: true }, { ...deps, loadConfig, stderrIsTTY }), 0);
      assert.deepEqual(stdout, [JSON.stringify(result)]);
      assert.deepEqual(stderr, stderrIsTTY ? ['reading...', 'analysing 12 lines...'] : []);
      assert.equal(logger.silent, wasSilent);
    });
  }

  const failures = {
    not_found: 'The log source was not found.',
    unreadable: 'Vigyl could not read the log source.',
    bad_service: 'Enter a valid systemd unit or pm2 process name.',
    no_logs: 'The log source contains no log lines.',
    not_allowed: 'Access to this log source is not allowed.',
    model_failed: 'The configured model could not analyse the logs.',
    limit_reached: 'The monthly free command limit has been reached.',
  };
  for (const [code, message] of Object.entries(failures)) {
    it(`reports ${code} on stderr and refunds the command`, async t => {
      const { deps, stdout, stderr, usage } = fixture(t, async () => {
        throw Object.assign(new Error('private details'), { code });
      });
      assert.equal(await analyze({ service: 'web', json: true }, deps), 1);
      assert.deepEqual(stdout, []);
      assert.deepEqual(stderr, [message]);
      assert.equal(await usage(), 0);
    });
  }

  it('charges one command and blocks a second analysis before calling the model', async t => {
    const { deps, usage, stderr, stdout } = fixture(t);
    const analyzeLogs = t.mock.fn(deps.analyzeLogs);
    const options = { file: 'server log', json: true };
    assert.equal(await analyze(options, { ...deps, analyzeLogs }), 0);
    assert.equal(await usage(), 1);
    assert.equal(await analyze(options, { ...deps, analyzeLogs }), 1);
    assert.equal(analyzeLogs.mock.callCount(), 1);
    assert.equal(await usage(), 1);
    assert.deepEqual(stderr, [failures.limit_reached]);
    assert.deepEqual(stdout, [JSON.stringify(result)]);
  });

  it('keeps config and unexpected error details off both streams', async t => {
    const { deps, stdout, stderr } = fixture(t, async () => { throw new Error('private details'); });
    const loadConfig = () => { throw new ConfigError('private settings'); };
    assert.equal(await analyze({ service: 'web' }, { ...deps, loadConfig }), 1);
    assert.equal(await analyze({ service: 'web' }, deps), 1);
    assert.deepEqual(stdout, []);
    assert.deepEqual(stderr, [
      'Check your Vigyl configuration with vigyl doctor.',
      'Vigyl could not complete the log analysis.',
    ]);
  });
});
