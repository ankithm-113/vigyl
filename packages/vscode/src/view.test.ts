import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, type CommandView } from './api-client';
import { WAITING_TEXT, describeCommand, line, outcomeMessage, outputText } from './present';
import { KeyStore, SECRET_NAME, isApiKey, redact } from './secret';
import { readSettings, type ConfigInspect, type ConfigLike } from './settings';
import { buildTree, type TreeNode } from './tree';

const KEY = ['vgk', 'B'.repeat(43)].join('_');
const NL = String.fromCharCode(10);

const waiting: CommandView = {
  id: 'cmd_AAAAAAAAAAAAAAAA',
  status: 'approval_required',
  request: 'delete the old logs',
  approvalId: 'apr_1',
  approval: { command: 'rm -rf /var/log/old', reasons: ['deletes files'], isDestructive: true },
};

function walk(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => [node, ...walk(node.children ?? [])]);
}

describe('present', () => {
  it('shows approval_required as waiting for a person, never as something to approve here', () => {
    const look = describeCommand(waiting);
    assert.equal(look.state, 'waiting');
    assert.equal(look.description, WAITING_TEXT);
    assert.match(look.tooltip, /rm -rf [/]var[/]log[/]old/);
    assert.match(look.tooltip, /cannot approve/);
    const outcome = outcomeMessage(waiting);
    assert.equal(outcome.level, 'info');
    assert.match(outcome.text, /^Waiting for a person: approve on your phone or Telegram/);
    assert.match(outputText(waiting), /Waiting on: rm -rf/);
  });

  it('maps the finished states', () => {
    assert.equal(describeCommand({ id: 'x', status: 'completed', success: true }).state, 'ok');
    assert.equal(describeCommand({ id: 'x', status: 'failed', exitCode: 2 }).state, 'failed');
    assert.equal(describeCommand({ id: 'x', status: 'tool_result', success: false }).state, 'failed');
    assert.equal(describeCommand({ id: 'x', status: 'denied' }).state, 'stopped');
    assert.equal(describeCommand({ id: 'x', status: 'expired' }).state, 'stopped');
    assert.equal(describeCommand({ id: 'x', status: 'running' }).state, 'running');
    assert.equal(describeCommand({ id: 'x', status: 'something new' }).state, 'failed');
  });

  it('keeps daemon text to one line and redacts keys in output', () => {
    assert.equal(line('a' + NL + 'b' + String.fromCharCode(27) + '[31m'), 'a b [31m');
    const text = outputText({ id: 'x', status: 'completed', output: 'token ' + KEY + ' leaked' });
    assert.ok(!text.includes(KEY));
    assert.match(text, /token vgk_… leaked/);
    assert.match(outputText({ id: 'x', status: 'completed', outputOmitted: true }), /commands:read/);
  });
});

describe('tree', () => {
  it('asks for a key before anything else', () => {
    const nodes = buildTree({ hasKey: false, apiUrl: 'http://127.0.0.1:8475' });
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]!.command?.id, 'vigyl.setApiKey');
  });

  it('shows a settings problem instead of calling the API', () => {
    const nodes = buildTree({ hasKey: true, apiUrl: 'http://127.0.0.1:8475', configError: 'vigyl.apiUrl: Only this machine' });
    assert.equal(nodes.length, 1);
    assert.match(nodes[0]!.label, /Only this machine/);
  });

  it('has server, recent commands, pending approvals and incidents, and no approve action anywhere', () => {
    const nodes = buildTree({
      hasKey: true,
      apiUrl: 'http://127.0.0.1:8475',
      status: { version: '1.3.0', uptimeSeconds: 90000, plan: 'pro', busy: false, pendingApprovals: 3, agents: { supervisor: 'idle' } },
      commands: [waiting, { id: 'cmd_BBBBBBBBBBBBBBBB', status: 'completed', success: true, request: 'run the tests' }],
    });
    assert.deepEqual(nodes.map((node) => node.label), ['Server', 'Recent commands', 'Pending approvals', 'Open incidents']);
    const server = nodes[0]!;
    assert.ok(server.children?.some((node) => node.label === 'Version' && node.description === '1.3.0'));
    assert.ok(server.children?.some((node) => node.label === 'Up' && node.description === '1d 1h'));
    assert.equal(nodes[1]!.children?.length, 2);
    const pending = nodes[2]!;
    assert.equal(pending.description, '3 on the server');
    assert.equal(pending.children?.[0]?.label, 'delete the old logs');
    assert.equal(pending.children?.[0]?.description, WAITING_TEXT);
    assert.equal(pending.children?.[0]?.command?.id, 'vigyl.showOutput');
    assert.equal(nodes[3]!.children?.[0]?.command?.id, 'vigyl.openDashboard');
    for (const node of walk(nodes)) {
      if (node.command !== undefined) assert.ok(['vigyl.showOutput', 'vigyl.openDashboard', 'vigyl.setApiKey'].includes(node.command.id), node.command.id);
    }
  });

  it('shows API errors in their own section', () => {
    const nodes = buildTree({
      hasKey: true,
      apiUrl: 'http://127.0.0.1:8475',
      status: new ApiError('forbidden', 'This key does not have the scope for this request: status:read.', 403),
      commands: [],
    });
    assert.match(nodes[0]!.children?.[0]?.label ?? '', /status:read/);
    assert.equal(nodes[1]!.children?.[0]?.label, 'None yet');
  });
});

describe('secret', () => {
  it('stores the key only in SecretStorage, under one name', async () => {
    const stored = new Map<string, string>();
    const store = new KeyStore({
      get: async (name) => stored.get(name),
      store: async (name, value) => void stored.set(name, value),
      delete: async (name) => void stored.delete(name),
    });
    await assert.rejects(store.set('not a key'));
    assert.equal(stored.size, 0);
    await store.set('  ' + KEY + ' ');
    assert.deepEqual([...stored.entries()], [[SECRET_NAME, KEY]]);
    assert.equal(await store.get(), KEY);
    await store.clear();
    assert.equal(await store.get(), undefined);
    stored.set(SECRET_NAME, 'garbage');
    assert.equal(await store.get(), undefined);
  });

  it('recognises and redacts keys', () => {
    assert.ok(isApiKey(KEY));
    assert.ok(!isApiKey(KEY + 'x'));
    assert.ok(!isApiKey(' ' + KEY));
    assert.equal(redact('a ' + KEY + ' b'), 'a vgk_… b');
    assert.equal(redact('secret=abc', 'abc'), 'secret=vgk_…');
  });
});

describe('settings', () => {
  function config(values: Record<string, ConfigInspect<unknown>>): ConfigLike {
    return { inspect: <T>(name: string) => values[name] as ConfigInspect<T> | undefined };
  }

  it('uses the defaults: the API on 8475, the dashboard on 8473', () => {
    const settings = readSettings(config({}));
    assert.equal(settings.apiUrl, 'http://127.0.0.1:8475');
    assert.equal(settings.dashboardUrl, 'http://127.0.0.1:8473');
    assert.equal(settings.refreshSeconds, 30);
    assert.equal(settings.error, undefined);
  });

  it('ignores workspace values, which a cloned repository controls', () => {
    const settings = readSettings(config({
      apiUrl: { defaultValue: 'http://127.0.0.1:8475', workspaceValue: 'http://127.0.0.1:9999', workspaceFolderValue: 'http://127.0.0.1:9998' },
    }));
    assert.equal(settings.apiUrl, 'http://127.0.0.1:8475');
  });

  it('flags a user value that is not loopback, and never uses it', () => {
    const settings = readSettings(config({ apiUrl: { defaultValue: 'http://127.0.0.1:8475', globalValue: 'http://10.1.2.3:8475' } }));
    assert.match(settings.error ?? '', /vigyl.apiUrl/);
    assert.equal(settings.apiUrl, 'http://127.0.0.1:8475');
  });

  it('bounds the refresh interval', () => {
    assert.equal(readSettings(config({ refreshSeconds: { globalValue: 0 } })).refreshSeconds, 0);
    assert.equal(readSettings(config({ refreshSeconds: { globalValue: 1 } })).refreshSeconds, 5);
    assert.equal(readSettings(config({ refreshSeconds: { globalValue: 99999 } })).refreshSeconds, 3600);
  });
});
