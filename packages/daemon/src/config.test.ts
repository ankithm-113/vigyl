import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  CONFIG_FILENAME,
  ConfigError,
  DEFAULT_MODEL,
  DEFAULT_OPENAI_MODEL,
  getConfig,
  isConfigLoaded,
  loadConfig,
  resetConfig,
  getDefaultConfig,
  resolveLlm,
  DeployWatchConfigSchema,
  KubernetesConfigSchema,
  telegramEnabled,
} from './config';
import { getLogLevel, setLogLevel } from './logger';

// Fake Slack tokens are assembled at run time: written out whole, they look
// real enough for GitHub's push protection to block the push.
function fakeToken(kind: string, rest: string): string {
  return kind + '-' + rest;
}

const ENV_KEYS = [
  'VIGYL_CONFIG',
  'VIGYL_WORKSPACE',
  'TELEGRAM_BOT_TOKEN',
  'VIGYL_ALLOWED_CHAT_IDS',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'VIGYL_PROVIDER',
  'VIGYL_MODEL',
  'VIGYL_LOG_LEVEL',
  'VIGYL_HITL_TIMEOUT_SECONDS',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'VIGYL_SLACK_ALLOWED_USER_IDS',
  'VIGYL_SLACK_ALLOWED_CHANNEL_IDS',
  'VIGYL_SLACK_TEAM_ID',
  'VIGYL_DASHBOARD_TERMINAL',
  'VIGYL_WEBHOOKS_ENABLED',
  'VIGYL_WEBHOOKS_PORT',
  'PAGERDUTY_ROUTING_KEY',
  'VIGYL_PURCHASES_STRIPE_KEY',
] as const;

let tmpDir: string;
let realTmpDir: string;
let configPath: string;
let savedEnv: Record<string, string | undefined>;

/** The minimum config that should validate. */
function validConfig(): Record<string, unknown> {
  return {
    workspace_root: tmpDir,
    telegram: { bot_token: '123456789:AAEhBOweik6ad9YvHRnpTHRnpTHRnpTHRnp', allowed_chat_ids: [42] },
    anthropic: { api_key: 'sk-ant-test-key-value' },
  };
}

function write(config: unknown): void {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-test-'));
  realTmpDir = fs.realpathSync.native(tmpDir);
  configPath = path.join(tmpDir, CONFIG_FILENAME);
  resetConfig();
  setLogLevel('info');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  resetConfig();
});

describe('loadConfig', () => {
  it('accepts a minimal valid config and applies every default', () => {
    write(validConfig());
    const config = loadConfig(configPath);

    assert.equal(config.anthropic?.model, DEFAULT_MODEL);
    assert.equal(config.daemon.log_level, 'info');
    assert.equal(config.daemon.log_retention_days, 7);
    assert.equal(config.hitl.timeout_seconds, 300);
    assert.deepEqual(config.hitl.require_for, [
      'production',
      'env',
      'delete',
      'migrate',
      'push',
    ]);
    assert.equal(config.self_heal.enabled, true);
    assert.equal(config.self_heal.max_retries, 3);
    assert.equal(config.self_heal.context_lines, 80);
  });

  it('billing.url must not send the licence key in clear text', () => {
    write({ ...validConfig(), billing: { url: 'http://billing.example' } });
    assert.throws(() => loadConfig(configPath), /must use https/);
    for (const url of ['https://billing.example', 'http://localhost:8787', 'http://127.0.0.1:8787']) {
      write({ ...validConfig(), billing: { url } });
      assert.equal(loadConfig(configPath).billing.url, url);
    }
    write({ ...validConfig(), billing: { upgrade_url: 'http://vigyl.example/pricing' } });
    assert.throws(() => loadConfig(configPath), /must use https/);
    write({ ...validConfig(), billing: { upgrade_url: 'javascript:alert(1)' } });
    assert.throws(() => loadConfig(configPath));
    write(validConfig());
    assert.equal(loadConfig(configPath).billing.upgrade_url, 'https://vigyl.dev/pricing');
    assert.equal(loadConfig(configPath).billing.url, 'https://billing.vigyl.dev');
    assert.equal(loadConfig(configPath).billing.free_command_limit, 100);
  });

  it('canonicalizes workspace_root to a real absolute path', () => {
    write({ ...validConfig(), workspace_root: path.join(tmpDir, 'sub', '..') });
    const config = loadConfig(configPath);

    assert.equal(config.workspace_root, realTmpDir);
    assert.ok(path.isAbsolute(config.workspace_root));
  });

  it('coerces string chat IDs to numbers and keeps negative group IDs', () => {
    write({
      ...validConfig(),
      telegram: { bot_token: '1:x', allowed_chat_ids: ['42', -1001234567890, ' 7 '] },
    });
    const config = loadConfig(configPath);

    assert.deepEqual(config.telegram.allowed_chat_ids, [42, -1001234567890, 7]);
  });

  it('lets environment variables override the file', () => {
    write(validConfig());
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-from-env';
    process.env['VIGYL_LOG_LEVEL'] = 'debug';
    process.env['VIGYL_ALLOWED_CHAT_IDS'] = '1,2, 3';

    const config = loadConfig(configPath);

    assert.equal(config.anthropic?.api_key, 'sk-ant-from-env');
    assert.equal(config.daemon.log_level, 'debug');
    assert.deepEqual(config.telegram.allowed_chat_ids, [1, 2, 3]);
  });

  it('loads from environment variables alone when no file exists', () => {
    process.env['VIGYL_WORKSPACE'] = tmpDir;
    process.env['TELEGRAM_BOT_TOKEN'] = '123:abc';
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-env-only';

    const config = loadConfig(configPath);

    assert.equal(config.workspace_root, realTmpDir);
    assert.equal(config.anthropic?.api_key, 'sk-ant-env-only');
  });

  it('applies daemon.log_level to the logger', () => {
    write({ ...validConfig(), daemon: { log_level: 'error' } });
    loadConfig(configPath);

    assert.equal(getLogLevel(), 'error');
  });
});

describe('loadConfig error reporting', () => {
  it('names the missing field and the env var that would set it', () => {
    const config = validConfig();
    delete config['anthropic'];
    write(config);

    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        // With no LLM block at all the default provider, OpenAI, is required.
        assert.match(err.message, /openai\.api_key/);
        assert.match(err.message, /OPENAI_API_KEY/);
        assert.match(err.message, /vigyl init/);
        return true;
      },
    );
  });

  it('reports every problem at once, not just the first', () => {
    // telegram.enabled: true, since a bot token is optional (Telegram off) without it.
    write({ workspace_root: path.join(tmpDir, 'does-not-exist'), telegram: { enabled: true }, anthropic: {} });

    try {
      loadConfig(configPath);
      assert.fail('expected ConfigError');
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.length >= 3, `expected >=3 problems, got ${err.problems.length}`);
      assert.ok(err.problems.some((p) => p.startsWith('workspace_root:')));
      assert.ok(err.problems.some((p) => p.includes('TELEGRAM_BOT_TOKEN')));
      assert.ok(err.problems.some((p) => p.includes('ANTHROPIC_API_KEY')));
    }
  });

  it('rejects a workspace_root that is not a directory', () => {
    const filePath = path.join(tmpDir, 'a-file.txt');
    fs.writeFileSync(filePath, 'x');
    write({ ...validConfig(), workspace_root: filePath });

    assert.throws(() => loadConfig(configPath), /not a directory|does not exist/);
  });

  it('rejects unknown keys instead of silently ignoring them', () => {
    write({ ...validConfig(), telegram_bot_token: 'flat-shape-typo' });

    assert.throws(() => loadConfig(configPath), /Unrecognized key/);
  });

  it('rejects a non-integer chat ID', () => {
    write({ ...validConfig(), telegram: { bot_token: '1:x', allowed_chat_ids: ['not-a-number'] } });

    assert.throws(() => loadConfig(configPath), /not a valid Telegram chat ID/);
  });

  it('explains malformed JSON without dumping the file', () => {
    fs.writeFileSync(configPath, '{ "workspace_root": ', 'utf-8');

    assert.throws(() => loadConfig(configPath), /is not valid JSON/);
  });

  it('tells the user to run init when nothing is configured at all', () => {
    assert.throws(() => loadConfig(configPath), /vigyl init/);
  });
});

describe('mcp_servers plugin flags (Month 9)', () => {
  it('defaults an ordinary server to not a plugin, enabled, trusting nothing', () => {
    write({ ...validConfig(), mcp_servers: [{ name: 'github', command: 'vigyl-mcp-github' }] });
    const [server] = loadConfig(configPath).mcp_servers;
    assert.equal(server?.plugin, false);
    assert.equal(server?.enabled, true);
    assert.deepEqual(server?.trust_tools, []);
  });

  it('keeps a disabled plugin with trusted tools', () => {
    write({
      ...validConfig(),
      mcp_servers: [
        { name: 'demo', command: 'node', args: ['/x/index.js'], plugin: true, enabled: false, trust_tools: ['demo_read'] },
      ],
    });
    const [server] = loadConfig(configPath).mcp_servers;
    assert.equal(server?.plugin, true);
    assert.equal(server?.enabled, false);
    assert.deepEqual(server?.trust_tools, ['demo_read']);
  });

  it('refuses trust_tools on a server that is not a plugin', () => {
    write({
      ...validConfig(),
      mcp_servers: [{ name: 'github', command: 'vigyl-mcp-github', trust_tools: ['create_issue'] }],
    });
    assert.throws(() => loadConfig(configPath), /trust_tools applies only to a plugin/);
  });
});

describe('getConfig', () => {
  it('throws before loadConfig has run', () => {
    assert.equal(isConfigLoaded(), false);
    assert.throws(() => getConfig(), /has not been loaded/);
  });

  it('returns the memoized config after loading, and resetConfig clears it', () => {
    write(validConfig());
    const loaded = loadConfig(configPath);

    assert.equal(isConfigLoaded(), true);
    assert.equal(getConfig(), loaded);

    resetConfig();
    assert.equal(isConfigLoaded(), false);
  });
});

describe('LLM provider selection', () => {
  function base(): Record<string, unknown> {
    const { anthropic: _dropped, ...rest } = validConfig();
    return rest;
  }

  it('defaults to OpenAI with gpt-4o-mini when OPENAI_API_KEY is set', () => {
    write(base());
    process.env['OPENAI_API_KEY'] = 'sk-proj-test';

    const config = loadConfig(configPath);

    assert.equal(config.provider, 'openai');
    assert.deepEqual(resolveLlm(config), {
      provider: 'openai',
      api_key: 'sk-proj-test',
      model: DEFAULT_OPENAI_MODEL,
    });
    assert.equal(DEFAULT_OPENAI_MODEL, 'gpt-4o-mini');
  });

  it('prefers OpenAI when both keys are present', () => {
    write(validConfig());
    process.env['OPENAI_API_KEY'] = 'sk-proj-test';

    assert.equal(loadConfig(configPath).provider, 'openai');
  });

  it('falls back to Anthropic when it is the only key', () => {
    write(validConfig());

    const config = loadConfig(configPath);

    assert.equal(config.provider, 'anthropic');
    assert.equal(resolveLlm(config).model, DEFAULT_MODEL);
  });

  it('honours VIGYL_PROVIDER over auto-detection', () => {
    write(validConfig());
    process.env['OPENAI_API_KEY'] = 'sk-proj-test';
    process.env['VIGYL_PROVIDER'] = 'anthropic';

    assert.equal(loadConfig(configPath).provider, 'anthropic');
  });

  it('applies VIGYL_MODEL to the active provider only', () => {
    write(validConfig());
    process.env['OPENAI_API_KEY'] = 'sk-proj-test';
    process.env['VIGYL_MODEL'] = 'gpt-4o';

    const config = loadConfig(configPath);

    assert.equal(config.openai?.model, 'gpt-4o');
    assert.equal(config.anthropic?.model, DEFAULT_MODEL);
  });

  it('rejects an explicit provider whose block is missing', () => {
    write({ ...validConfig(), provider: 'openai' });

    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.problems.some((p) => p.includes('openai.api_key') && p.includes('OPENAI_API_KEY')));
        return true;
      },
    );
  });
});

describe('slack config', () => {
  const BOT = fakeToken('xoxb', '1111111111-2222222222-AbCdEfGhIjKlMnOp');
  const APP = fakeToken('xapp', '1-A0123456789-1234567890-abcdef0123');
  const enabled = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validConfig(),
    slack: { enabled: true, bot_token: BOT, app_token: APP, allowed_user_ids: ['U0123ABCD45'], ...extra },
  });
  const problemsOf = (fn: () => unknown): string[] => {
    try {
      fn();
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      return err.problems;
    }
    assert.fail('expected a ConfigError');
  };

  it('is off with empty defaults when the block is absent, so old configs stay valid', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).slack, {
      enabled: false,
      bot_token: '',
      app_token: '',
      allowed_user_ids: [],
      allowed_channel_ids: [],
      team_id: '',
      trigger_prefix: '!vigyl',
      notify_channel_id: '',
    });
  });

  it('requires nothing, and checks nothing, while disabled', () => {
    write({ ...validConfig(), slack: { enabled: false, bot_token: 'nope', allowed_user_ids: ['lowercase'] } });
    assert.equal(loadConfig(configPath).slack.enabled, false);
  });

  it('accepts a complete enabled block', () => {
    write(enabled({ allowed_channel_ids: ['C0123ABCD45', 'G01234567', 'D0123456789ABCD'], team_id: 'T0123ABCD45' }));
    const slack = loadConfig(configPath).slack;
    assert.equal(slack.enabled, true);
    assert.deepEqual(slack.allowed_channel_ids, ['C0123ABCD45', 'G01234567', 'D0123456789ABCD']);
    assert.equal(slack.team_id, 'T0123ABCD45');
  });

  it('takes tokens and ids from the environment over the file', () => {
    write({ ...validConfig(), slack: { enabled: true, bot_token: 'xoxb-file', app_token: 'xapp-file' } });
    process.env['SLACK_BOT_TOKEN'] = BOT;
    process.env['SLACK_APP_TOKEN'] = APP;
    process.env['VIGYL_SLACK_ALLOWED_USER_IDS'] = 'U0123ABCD45, W0123ABCD45';
    process.env['VIGYL_SLACK_ALLOWED_CHANNEL_IDS'] = 'C0123ABCD45';
    process.env['VIGYL_SLACK_TEAM_ID'] = 'T0123ABCD45';
    const slack = loadConfig(configPath).slack;
    assert.equal(slack.bot_token, BOT);
    assert.equal(slack.app_token, APP);
    assert.deepEqual(slack.allowed_user_ids, ['U0123ABCD45', 'W0123ABCD45']);
    assert.deepEqual(slack.allowed_channel_ids, ['C0123ABCD45']);
    assert.equal(slack.team_id, 'T0123ABCD45');
  });

  it('rejects wrong token prefixes when enabled, naming the env var', () => {
    write(enabled({ bot_token: fakeToken('xoxp', '1-user-token'), app_token: fakeToken('xoxb', 'not-an-app-token') }));
    const problems = problemsOf(() => loadConfig(configPath));
    assert.ok(problems.some((p) => p.startsWith('slack.bot_token') && p.includes('xoxb-') && p.includes('SLACK_BOT_TOKEN')));
    assert.ok(problems.some((p) => p.startsWith('slack.app_token') && p.includes('xapp-') && p.includes('SLACK_APP_TOKEN')));
    for (const p of problems) assert.ok(!p.includes('user-token') && !p.includes('not-an-app-token'), 'a token leaked into an error');
  });

  it('rejects missing tokens when enabled', () => {
    write({ ...validConfig(), slack: { enabled: true, allowed_user_ids: ['U0123ABCD45'] } });
    const problems = problemsOf(() => loadConfig(configPath));
    assert.ok(problems.some((p) => p.startsWith('slack.bot_token') && p.includes('required')));
    assert.ok(problems.some((p) => p.startsWith('slack.app_token') && p.includes('required')));
  });

  it('says clearly that an enabled Slack nobody may use is a misconfiguration', () => {
    write(enabled({ allowed_user_ids: [] }));
    const problems = problemsOf(() => loadConfig(configPath));
    assert.ok(problems.some((p) => p.startsWith('slack.allowed_user_ids') && p.includes('nobody is allowed')));
  });

  it('rejects ids that are not Slack-shaped', () => {
    for (const [extra, field] of [
      [{ allowed_user_ids: ['C0123ABCD45'] }, 'slack.allowed_user_ids'],
      [{ allowed_user_ids: ['u0123abcd45'] }, 'slack.allowed_user_ids'],
      [{ allowed_user_ids: ['U123'] }, 'slack.allowed_user_ids'],
      [{ allowed_user_ids: ['U0123ABCD45678901'] }, 'slack.allowed_user_ids'],
      [{ allowed_channel_ids: ['U0123ABCD45'] }, 'slack.allowed_channel_ids'],
      [{ allowed_channel_ids: ['#general'] }, 'slack.allowed_channel_ids'],
      [{ team_id: 'acme' }, 'slack.team_id'],
      [{ notify_channel_id: 'general' }, 'slack.notify_channel_id'],
      [{ trigger_prefix: '' }, 'slack.trigger_prefix'],
    ] as const) {
      write(enabled(extra));
      const problems = problemsOf(() => loadConfig(configPath));
      assert.ok(problems.some((p) => p.startsWith(field)), field + ' ' + JSON.stringify(extra));
    }
  });

  it('rejects unknown keys in the block', () => {
    write({ ...validConfig(), slack: { signing_secret: 'x' } });
    assert.throws(() => loadConfig(configPath), /Unrecognized key/);
  });

  it('is in the init skeleton, off and without tokens', () => {
    const slack = getDefaultConfig(tmpDir)['slack'] as Record<string, unknown>;
    assert.equal(slack['enabled'], false);
    assert.equal(slack['trigger_prefix'], '!vigyl');
    assert.equal('bot_token' in slack, false);
    assert.equal('app_token' in slack, false);
  });
});

describe('dashboard terminal switch', () => {
  it('is off by default, so an upgrade adds no new way to run commands', () => {
    write(validConfig());
    const dashboard = loadConfig(configPath).dashboard;
    assert.equal(dashboard.enabled, true);
    assert.equal(dashboard.terminal, false);
  });

  it('turns on from the file', () => {
    write({ ...validConfig(), dashboard: { terminal: true } });
    assert.equal(loadConfig(configPath).dashboard.terminal, true);
  });

  it('takes true/1 and false/0 from VIGYL_DASHBOARD_TERMINAL, over the file', () => {
    for (const [raw, expected] of [['true', true], ['1', true], ['TRUE', true], ['false', false], ['0', false]] as const) {
      write({ ...validConfig(), dashboard: { terminal: !expected } });
      process.env['VIGYL_DASHBOARD_TERMINAL'] = raw;
      resetConfig();
      assert.equal(loadConfig(configPath).dashboard.terminal, expected, raw);
    }
  });

  it('refuses any other value instead of guessing', () => {
    write(validConfig());
    process.env['VIGYL_DASHBOARD_TERMINAL'] = 'yes';
    assert.throws(() => loadConfig(configPath), ConfigError);
  });
});

describe('webhooks block', () => {
  it('is off by default on loopback port 8474, so an upgrade adds no listener', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).webhooks, { enabled: false, host: '127.0.0.1', port: 8474 });
  });

  it('takes host, port and enabled from the file', () => {
    write({ ...validConfig(), webhooks: { enabled: true, host: '0.0.0.0', port: 9000 } });
    assert.deepEqual(loadConfig(configPath).webhooks, { enabled: true, host: '0.0.0.0', port: 9000 });
  });

  it('takes true/1 and false/0 from VIGYL_WEBHOOKS_ENABLED, over the file', () => {
    for (const [raw, expected] of [['true', true], ['1', true], ['TRUE', true], ['false', false], ['0', false]] as const) {
      write({ ...validConfig(), webhooks: { enabled: !expected } });
      process.env['VIGYL_WEBHOOKS_ENABLED'] = raw;
      resetConfig();
      assert.equal(loadConfig(configPath).webhooks.enabled, expected, raw);
    }
  });

  it('refuses any other VIGYL_WEBHOOKS_ENABLED value instead of guessing', () => {
    write(validConfig());
    process.env['VIGYL_WEBHOOKS_ENABLED'] = 'yes';
    assert.throws(() => loadConfig(configPath), (err: unknown) => err instanceof ConfigError && err.message.includes('VIGYL_WEBHOOKS_ENABLED'));
  });

  it('takes VIGYL_WEBHOOKS_PORT and refuses a port out of range', () => {
    write(validConfig());
    process.env['VIGYL_WEBHOOKS_PORT'] = '9100';
    assert.equal(loadConfig(configPath).webhooks.port, 9100);
    process.env['VIGYL_WEBHOOKS_PORT'] = '70000';
    resetConfig();
    assert.throws(() => loadConfig(configPath), ConfigError);
  });

  it('rejects unknown keys in the block', () => {
    write({ ...validConfig(), webhooks: { secret: 'x' } });
    assert.throws(() => loadConfig(configPath), /Unrecognized key/);
  });

  it('is in the init skeleton, off', () => {
    assert.deepEqual(getDefaultConfig(tmpDir)['webhooks'], { enabled: false, host: '127.0.0.1', port: 8474 });
  });
});

describe('api block (Month 9)', () => {
  it('is off by default on loopback port 8475 (8474 is the webhooks), 60 requests a minute', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).api, { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 });
  });

  it('takes enabled, host, port and the rate from the file', () => {
    write({ ...validConfig(), api: { enabled: true, host: '0.0.0.0', port: 9475, requests_per_minute: 10 } });
    assert.deepEqual(loadConfig(configPath).api, { enabled: true, host: '0.0.0.0', port: 9475, requests_per_minute: 10 });
  });

  it('refuses a bad port or rate, and unknown keys', () => {
    for (const api of [{ port: 70000 }, { port: 0 }, { requests_per_minute: 0 }, { requests_per_minute: 1.5 }, { enabled: 'yes' }]) {
      write({ ...validConfig(), api });
      resetConfig();
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(api));
    }
    write({ ...validConfig(), api: { superscope: true } });
    resetConfig();
    assert.throws(() => loadConfig(configPath), /Unrecognized key/);
  });
});

describe('analyze config (Month 7)', () => {
  it('defaults to no extra paths and the watcher off', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).analyze, {
      paths: [],
      watch: { enabled: false, files: [], max_alerts_per_minute: 3 },
    });
  });

  it('reads the allow-list and watch files from the file, level defaulting to error', () => {
    const log = path.join(tmpDir, 'app.log');
    write({
      ...validConfig(),
      analyze: { paths: ['/var/log/app'], watch: { enabled: true, files: [{ path: log, name: 'app' }], max_alerts_per_minute: 5 } },
    });
    const analyze = loadConfig(configPath).analyze;
    assert.deepEqual(analyze.paths, ['/var/log/app']);
    assert.deepEqual(analyze.watch, { enabled: true, files: [{ path: log, name: 'app', level: 'error' }], max_alerts_per_minute: 5 });
  });

  it('is set in the file only: environment variables leave it at its defaults', () => {
    write(validConfig());
    process.env['VIGYL_WORKSPACE'] = tmpDir;
    process.env['VIGYL_LOG_LEVEL'] = 'warn';
    assert.deepEqual(loadConfig(configPath).analyze, {
      paths: [],
      watch: { enabled: false, files: [], max_alerts_per_minute: 3 },
    });
  });

  it('refuses relative paths, unknown keys, a bad level and a zero alert limit', () => {
    for (const analyze of [
      { paths: ['logs/app.log'] },
      { secret: true },
      { watch: { enabled: true, files: [{ path: 'relative.log', name: 'x' }] } },
      { watch: { files: [{ path: '/var/log/x.log', name: 'x', level: 'debug' }] } },
      { watch: { max_alerts_per_minute: 0 } },
    ]) {
      resetConfig();
      write({ ...validConfig(), analyze });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(analyze));
    }
  });

  it('is in the init skeleton, watcher off', () => {
    assert.deepEqual(getDefaultConfig(tmpDir)['analyze'], {
      paths: [],
      watch: { enabled: false, files: [], max_alerts_per_minute: 3 },
    });
  });
});

describe('metrics config (Month 7)', () => {
  const DEFAULTS = [
    { name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', warn: 80, critical: 95, lower_is_worse: false },
    { name: 'Memory', query: 'avg:system.mem.pct_usable{*} * 100', unit: '%', warn: 20, critical: 10, lower_is_worse: true },
    { name: 'Load', query: 'avg:system.load.1{*}', unit: '', warn: 4, critical: 8, lower_is_worse: false },
  ];

  it('defaults to on, 60 seconds, and the CPU, Memory and Load queries', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).metrics, { datadog: { enabled: true, cache_seconds: 60, queries: DEFAULTS } });
  });

  it('takes queries from the file, filling unit and lower_is_worse', () => {
    const queries = [...Array(8)].map((_, i) => ({ name: 'M' + i, query: 'avg:m' + i + '{*}' }));
    write({ ...validConfig(), metrics: { datadog: { enabled: false, cache_seconds: 3600, queries } } });
    const loaded = loadConfig(configPath).metrics.datadog;
    assert.equal(loaded.enabled, false);
    assert.equal(loaded.cache_seconds, 3600);
    assert.equal(loaded.queries.length, 8);
    assert.deepEqual(loaded.queries[0], { name: 'M0', query: 'avg:m0{*}', unit: '', lower_is_worse: false });
  });

  it('accepts one threshold alone, and thresholds in either direction', () => {
    write({ ...validConfig(), metrics: { datadog: { queries: [
      { name: 'A', query: 'a', warn: 5 },
      { name: 'B', query: 'b', critical: 5, lower_is_worse: true },
      { name: 'C', query: 'c', warn: 50, critical: 10, lower_is_worse: true },
    ] } } });
    assert.equal(loadConfig(configPath).metrics.datadog.queries.length, 3);
  });

  it('refuses 0 or 9 queries, cache bounds, bad text, bad thresholds, duplicates and unknown keys', () => {
    const q = (extra: Record<string, unknown> = {}) => ({ name: 'CPU', query: 'avg:system.cpu.user{*}', ...extra });
    const tab = String.fromCharCode(9);
    for (const datadog of [
      { queries: [] },
      { queries: [...Array(9)].map((_, i) => q({ name: 'M' + i })) },
      { cache_seconds: 9 },
      { cache_seconds: 3601 },
      { cache_seconds: 30.5 },
      { queries: [q({ name: '' })] },
      { queries: [q({ name: 'x'.repeat(33) })] },
      { queries: [q({ unit: 'x'.repeat(9) })] },
      { queries: [q({ query: '' })] },
      { queries: [q({ query: 'x'.repeat(501) })] },
      { queries: [q({ query: 'avg:a{*}' + tab + 'b' })] },
      { queries: [q({ name: 'C' + String.fromCharCode(0x2028) })] },
      { queries: [q({ warn: 90, critical: 80 })] },
      { queries: [q({ warn: 10, critical: 20, lower_is_worse: true })] },
      { queries: [q({ warn: '80' })] },
      { queries: [q(), q()] },
      { queries: [q({ source: 'x' })] },
      { url: 'https://example.com' },
    ]) {
      resetConfig();
      write({ ...validConfig(), metrics: { datadog } });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(datadog));
    }
    resetConfig();
    write({ ...validConfig(), metrics: { prometheus: {} } });
    assert.throws(() => loadConfig(configPath), ConfigError);
  });

  it('is in the init skeleton, queries left to their defaults', () => {
    assert.deepEqual(getDefaultConfig(tmpDir)['metrics'], { datadog: { enabled: true, cache_seconds: 60 } });
  });
});

describe('purchases config (part 3 feature 179)', () => {
  const stripeKey = (): string => 'test-' + [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
  const stripe = { customer: 'cus_TESTONLY01', payment_method: 'pm_TESTONLY01' };

  it('is absent (off) by default', () => {
    write(validConfig());
    assert.equal(loadConfig(configPath).purchases, undefined);
  });

  it('takes the Stripe key from VIGYL_PURCHASES_STRIPE_KEY only', () => {
    const key = stripeKey();
    write({ ...validConfig(), purchases: { enabled: true, provider: 'stripe', stripe } });
    process.env['VIGYL_PURCHASES_STRIPE_KEY'] = key;
    const purchases = loadConfig(configPath).purchases;
    assert.equal(purchases?.enabled, true);
    assert.equal(purchases?.stripe?.secret_key, key);
  });

  it('refuses the key in the config file, without echoing it', () => {
    const key = stripeKey();
    write({ ...validConfig(), purchases: { enabled: true, provider: 'stripe', stripe: { ...stripe, secret_key: key } } });
    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => err instanceof ConfigError && err.message.includes('VIGYL_PURCHASES_STRIPE_KEY') && !err.message.includes(key),
    );
  });

  it('refuses an auto-approve threshold', () => {
    write({ ...validConfig(), purchases: { enabled: true, auto_approve_below: 500 } });
    assert.throws(() => loadConfig(configPath), ConfigError);
  });
});

describe('escalation config (Month 7)', () => {
  // Built at run time, so no token-shaped literal sits in the source.
  const routingKey = (): string => [...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');

  it('is off by default, ten an hour, with no routing key', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).escalation, { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } });
  });

  it('takes enabled and max_per_hour from the file and the routing key from PAGERDUTY_ROUTING_KEY', () => {
    const key = routingKey();
    write({ ...validConfig(), escalation: { pagerduty: { enabled: true, max_per_hour: 3 } } });
    process.env['PAGERDUTY_ROUTING_KEY'] = ' ' + key + ' ';
    assert.deepEqual(loadConfig(configPath).escalation.pagerduty, { enabled: true, max_per_hour: 3, routing_key: key });
  });

  it('refuses a routing key in the config file, and does not echo it', () => {
    const key = routingKey();
    write({ ...validConfig(), escalation: { pagerduty: { enabled: true, routing_key: key } } });
    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => err instanceof ConfigError && err.message.includes('PAGERDUTY_ROUTING_KEY') && !err.message.includes(key),
    );
  });

  it('refuses unknown keys, a zero limit and a limit over 60', () => {
    for (const escalation of [{ pagerduty: { url: 'https://example.com' } }, { opsgenie: {} }, { pagerduty: { max_per_hour: 0 } }, { pagerduty: { max_per_hour: 61 } }]) {
      resetConfig();
      write({ ...validConfig(), escalation });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(escalation));
    }
  });

  it('is in the init skeleton, off and without a key', () => {
    assert.deepEqual(getDefaultConfig(tmpDir)['escalation'], { pagerduty: { enabled: false, max_per_hour: 10 } });
  });
});

describe('relay config (Month 10)', () => {
  it('defaults to off with no URL', () => {
    write(validConfig());
    assert.deepEqual(loadConfig(configPath).relay, { enabled: false, url: '' });
  });

  it('accepts a wss origin, and ws only to 127.0.0.1', () => {
    for (const url of ['wss://relay.vigyl.dev', 'wss://relay.example:8443/', 'ws://127.0.0.1:9000']) {
      resetConfig();
      write({ ...validConfig(), relay: { enabled: true, url } });
      assert.equal(loadConfig(configPath).relay.url, url);
    }
  });

  it('refuses plain ws to anywhere else, paths, query strings and credentials', () => {
    for (const url of ['ws://relay.vigyl.dev', 'ws://localhost:9000', 'https://relay.vigyl.dev', 'wss://relay.vigyl.dev/connect',
      'wss://relay.vigyl.dev/?room=a', 'wss://user:pw@relay.vigyl.dev', 'not a url']) {
      resetConfig();
      write({ ...validConfig(), relay: { enabled: true, url } });
      assert.throws(() => loadConfig(configPath), ConfigError, url);
    }
  });

  it('needs a URL when enabled', () => {
    write({ ...validConfig(), relay: { enabled: true } });
    assert.throws(() => loadConfig(configPath), /relay.url is required/);
  });

  it('rejects unknown keys in the block', () => {
    write({ ...validConfig(), relay: { enabled: false, url: '', token: 'x' } });
    assert.throws(() => loadConfig(configPath), /Unrecognized key/);
  });

  it('is in the init skeleton, off', () => {
    assert.deepEqual(getDefaultConfig(tmpDir)['relay'], { enabled: false, url: '' });
  });
});

describe('kubernetes and deploy_watch (Month 11)', () => {
  it('leaves both off when the file does not mention them', () => {
    write(validConfig());
    const config = loadConfig(configPath);
    assert.equal(config.kubernetes, undefined);
    assert.equal(config.deploy_watch, undefined);
    assert.equal(KubernetesConfigSchema.parse({}).playbooks.enabled, false);
    assert.deepEqual(KubernetesConfigSchema.parse({}).playbooks.namespaces, []);
    assert.equal(KubernetesConfigSchema.parse({}).playbooks.memory_increase_percent, 25);
    assert.equal(DeployWatchConfigSchema.parse({}).enabled, false);
  });

  it('reads the playbook monitor hook and the deploy watch', () => {
    write({
      ...validConfig(),
      kubernetes: { playbooks: { enabled: true, namespaces: ['prod', 'staging-2'] } },
      deploy_watch: { enabled: true, minutes: 10, ratio: 2.5, error_rate: { source: 'prometheus', query: 'sum(rate(http_errors[5m]))' } },
    });
    const config = loadConfig(configPath);
    assert.deepEqual(config.kubernetes?.playbooks.namespaces, ['prod', 'staging-2']);
    assert.equal(config.deploy_watch?.minutes, 10);
    assert.equal(config.deploy_watch?.ratio, 2.5);
    assert.equal(config.deploy_watch?.interval_seconds, 30);
    assert.equal(config.deploy_watch?.error_rate?.source, 'prometheus');
  });

  it('needs a namespace when the hook is on, and only real namespace names', () => {
    for (const playbooks of [{ enabled: true }, { enabled: true, namespaces: ['Prod'] }, { namespaces: ['-x'] }, { memory_increase_percent: 101 }]) {
      resetConfig();
      write({ ...validConfig(), kubernetes: { playbooks } });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(playbooks));
    }
  });

  it('has no switch that rolls back or heals on its own', () => {
    for (const extra of [{ deploy_watch: { auto_rollback: true } }, { kubernetes: { playbooks: { auto_approve: true } } }, { kubernetes: { auto: true } }]) {
      resetConfig();
      write({ ...validConfig(), ...extra });
      assert.throws(() => loadConfig(configPath), /Unrecognized key/);
    }
  });

  it('refuses a ratio under 1.5 and a window over an hour', () => {
    for (const deploy_watch of [{ ratio: 1 }, { minutes: 61 }, { interval_seconds: 1 }, { error_rate: { source: 'grafana', query: 'x' } }]) {
      resetConfig();
      write({ ...validConfig(), deploy_watch });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(deploy_watch));
    }
  });
});

describe('telegram is optional', () => {
  const llmOnly = (): Record<string, unknown> => ({ workspace_root: tmpDir, anthropic: { api_key: 'sk-ant-test-key-value' } });

  it('loads a config with no telegram block at all: Telegram is off', () => {
    write(llmOnly());
    const config = loadConfig(configPath);
    assert.equal(config.telegram.bot_token, '');
    assert.deepEqual(config.telegram.allowed_chat_ids, []);
    assert.equal(telegramEnabled(config), false);
  });

  it('an empty bot_token is off too', () => {
    write({ ...llmOnly(), telegram: { bot_token: '', allowed_chat_ids: [] } });
    assert.equal(telegramEnabled(loadConfig(configPath)), false);
  });

  it('a config with a token is unchanged: on, with its chats', () => {
    write(validConfig());
    const config = loadConfig(configPath);
    assert.equal(telegramEnabled(config), true);
    assert.equal(config.telegram.enabled, undefined, 'nothing new is written into the parsed config');
    assert.deepEqual(config.telegram.allowed_chat_ids, [42]);
  });

  it('TELEGRAM_BOT_TOKEN in the environment still turns it on', () => {
    process.env['TELEGRAM_BOT_TOKEN'] = '1:x';
    write(llmOnly());
    assert.equal(telegramEnabled(loadConfig(configPath)), true);
  });

  it('enabled: false turns a configured bot off', () => {
    write({ ...validConfig(), telegram: { enabled: false, bot_token: '1:x', allowed_chat_ids: [42] } });
    assert.equal(telegramEnabled(loadConfig(configPath)), false);
  });

  it('enabled: true without a token is an error that says how to fix it', () => {
    write({ ...llmOnly(), telegram: { enabled: true, bot_token: '' } });
    assert.throws(() => loadConfig(configPath), /telegram.bot_token.*required when telegram is enabled/s);
  });
});
