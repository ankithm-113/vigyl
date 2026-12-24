import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylConfigSchema } from './config';
import { VigylDaemon } from './daemon';
import type { Supervisor } from './supervisor';

let workspace: string;
let daemon: VigylDaemon | undefined;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-incident-wiring-')));
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('incidents in the daemon', () => {
  it('answers /incident without the model or the shell, and captures alerts on open incidents', async () => {
    let parses = 0;
    const supervisor = {
      async parseCommand() {
        parses += 1;
        throw new Error('the model must not be asked');
      },
      async generatePatch() {
        return undefined;
      },
    };
    const config = VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      provider: 'anthropic',
      anthropic: { api_key: 'sk-ant-test' },
      monitor: { enabled: false },
      daemon: { log_level: 'error' },
    });
    daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();

    const result = await daemon.handleCommand('/incident open SEV1 service=api API down', () => undefined, { owner: 7 });
    assert.equal(result.status, 'tool_result');
    if (result.status !== 'tool_result') return;
    assert.equal(result.isError, false);
    assert.equal(parses, 0);
    const id = /inc-[0-9]{8}-[0-9a-f]{6}/.exec(result.text)?.[0] ?? '';
    assert.notEqual(id, '');

    daemon.alerts.publish({ source: 'health', level: 'error', title: 'Service down: api', text: 'no answer on 8080' });
    assert.ok(daemon.incidents.get(id)?.events.some((event) => event.kind === 'alert'));

    const list = await daemon.handleCommand('/incident list', () => undefined, { owner: 7 });
    assert.equal(list.status === 'tool_result' && list.text.includes(id), true);
    assert.equal(parses, 0);
  });
});
