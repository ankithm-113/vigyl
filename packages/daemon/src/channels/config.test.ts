import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CONFIG_FILENAME, ConfigError, loadConfig, resetConfig } from '../config';

const ENV_KEYS = ['VIGYL_CONFIG', 'VIGYL_WORKSPACE', 'TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'MICROSOFT_APP_ID', 'MICROSOFT_APP_PASSWORD'] as const;
const SNOWFLAKE = '5' + '0'.repeat(17);

let tmpDir: string;
let configPath: string;
let saved: Record<string, string | undefined>;

function base(): Record<string, unknown> {
  return {
    workspace_root: tmpDir,
    telegram: { bot_token: String(123456789) + ':' + 'x'.repeat(35), allowed_chat_ids: [42] },
    anthropic: { api_key: ['sk', 'ant', 'test'].join('-') },
  };
}

function write(config: unknown): void {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
}

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-channels-config-'));
  configPath = path.join(tmpDir, CONFIG_FILENAME);
  resetConfig();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  resetConfig();
});

describe('channel config', () => {
  it('is off by default, with chat destructive approval off', () => {
    write(base());
    const config = loadConfig(configPath);
    assert.equal(config.discord?.enabled ?? false, false);
    assert.equal(config.teams?.enabled ?? false, false);
    assert.equal(config.channels?.chat_destructive_approval ?? false, false);
  });

  it('takes the Discord token from DISCORD_BOT_TOKEN and refuses one in the file', () => {
    const secret = ['test', 'discord', randomUUID()].join('-');
    write({ ...base(), discord: { enabled: true, application_id: SNOWFLAKE, allowed_user_ids: [SNOWFLAKE] } });
    process.env['DISCORD_BOT_TOKEN'] = secret;
    assert.equal(loadConfig(configPath).discord?.bot_token, secret);

    resetConfig();
    write({ ...base(), discord: { enabled: true, bot_token: secret, application_id: SNOWFLAKE, allowed_user_ids: [SNOWFLAKE] } });
    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => err instanceof ConfigError && err.message.includes('DISCORD_BOT_TOKEN') && !err.message.includes(secret),
    );
  });

  it('refuses Discord enabled with nobody allowed or a bad id', () => {
    process.env['DISCORD_BOT_TOKEN'] = ['test', 'discord'].join('-');
    for (const discord of [
      { enabled: true, application_id: SNOWFLAKE, allowed_user_ids: [] },
      { enabled: true, application_id: 'abc', allowed_user_ids: [SNOWFLAKE] },
      { enabled: true, application_id: SNOWFLAKE, allowed_user_ids: ['U123'] },
    ]) {
      resetConfig();
      write({ ...base(), discord });
      assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(discord));
    }
  });

  it('takes the Teams app id and password from .env only', () => {
    const appId = randomUUID();
    const password = ['test', 'teams', randomUUID()].join('-');
    const user = randomUUID();
    write({ ...base(), teams: { enabled: true, allowed_aad_object_ids: [user] }, channels: { chat_destructive_approval: true } });
    process.env['MICROSOFT_APP_ID'] = appId;
    process.env['MICROSOFT_APP_PASSWORD'] = password;
    const config = loadConfig(configPath);
    assert.equal(config.teams?.app_id, appId);
    assert.equal(config.teams?.app_password, password);
    assert.equal(config.channels?.chat_destructive_approval, true);

    resetConfig();
    write({ ...base(), teams: { enabled: true, app_password: password, allowed_aad_object_ids: [user] } });
    assert.throws(
      () => loadConfig(configPath),
      (err: unknown) => err instanceof ConfigError && err.message.includes('MICROSOFT_APP_PASSWORD') && !err.message.includes(password),
    );
  });
});
