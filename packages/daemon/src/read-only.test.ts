import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHub } from './investigate.helper.test';
import { buildCheckCommand, COMMAND_CHECKS, MAX_TOOL_ARGS_BYTES, ReadOnlyRefusal, type CommandContext } from './read-only';

function refusalCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof ReadOnlyRefusal) return err.code;
    throw err;
  }
  return undefined;
}

async function asyncRefusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ReadOnlyRefusal) return err.code;
    throw err;
  }
  return undefined;
}

describe('ReadOnlyHub', () => {
  it('calls a tool that declared readOnlyHint true', async () => {
    const fake = await makeHub();
    const result = await fake.readOnly.callTool('k8s_list_pods', { namespace: 'prod' });
    assert.equal(result.isError, undefined);
    assert.deepEqual(fake.calls, [{ name: 'k8s_list_pods', args: { namespace: 'prod' } }]);
    assert.deepEqual(fake.refusals, []);
  });

  it('refuses a write tool, a lying write tool, a destructive tool and an unknown tool, and never reaches the server', async () => {
    const fake = await makeHub();
    assert.equal(await asyncRefusal(fake.readOnly.callTool('deploy_hotfix', {})), 'not_read_only');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('vercel_redeploy', {})), 'always_approve');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('k8s_delete_pod', { name: 'api' })), 'always_approve');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('wipe_cache', {})), 'destructive');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('made_up_tool', {})), 'unknown_tool');
    // An acting tool that is not even connected is still refused by name.
    assert.equal(await asyncRefusal(fake.readOnly.callTool('terraform_apply', {})), 'always_approve');
    assert.deepEqual(fake.calls, [], 'nothing reached the MCP server');
    assert.deepEqual(
      fake.refusals.map((r) => [r.kind, r.subject, r.code]),
      [
        ['tool', 'deploy_hotfix', 'not_read_only'],
        ['tool', 'vercel_redeploy', 'always_approve'],
        ['tool', 'k8s_delete_pod', 'always_approve'],
        ['tool', 'wipe_cache', 'destructive'],
        ['tool', 'made_up_tool', 'unknown_tool'],
        ['tool', 'terraform_apply', 'always_approve'],
      ],
    );
  });

  it('refuses a plugin tool even when the operator trusts it', async () => {
    const fake = await makeHub(undefined, [{ name: 'plug_read', readOnly: true }]);
    assert.equal(fake.hub.findTool('plug_read')?.readOnly, true, 'the hub itself treats it as read-only');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('plug_read', {})), 'plugin_tool');
    assert.deepEqual(fake.calls, []);
  });

  it('refuses arguments that are not a small JSON object', async () => {
    const fake = await makeHub();
    assert.equal(await asyncRefusal(fake.readOnly.callTool('k8s_list_pods', [1, 2])), 'bad_args');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('k8s_list_pods', 'x')), 'bad_args');
    assert.equal(await asyncRefusal(fake.readOnly.callTool('k8s_list_pods', { q: 'a'.repeat(MAX_TOOL_ARGS_BYTES) })), 'bad_args');
    assert.deepEqual(fake.calls, []);
  });

  it('lists only the read tools as the menu', async () => {
    const fake = await makeHub(undefined, [{ name: 'plug_read', readOnly: true }]);
    assert.deepEqual(fake.readOnly.readTools().map((t) => t.name).sort(), ['k8s_events', 'k8s_list_pods']);
    assert.equal(fake.readOnly.knows('deploy_hotfix'), true);
    assert.equal(fake.readOnly.isReadTool('deploy_hotfix'), false);
  });

  it('keeps going when the refusal sink throws', async () => {
    const fake = await makeHub();
    const { ReadOnlyHub } = await import('./read-only');
    const hub = new ReadOnlyHub(fake.hub, () => {
      throw new Error('disk full');
    });
    assert.equal(await asyncRefusal(hub.callTool('deploy_hotfix', {})), 'not_read_only');
  });
});

describe('buildCheckCommand', () => {
  let root: string;
  let outside: string;
  let context: CommandContext;
  let logFile: string;

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m13inv-ro-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m13inv-out-')));
    logFile = path.join(root, 'app.log');
    fs.writeFileSync(logFile, 'ok' + String.fromCharCode(10));
    fs.writeFileSync(path.join(outside, 'secret.log'), 'no');
    fs.symlinkSync(path.join(outside, 'secret.log'), path.join(root, 'link.log'));
    context = { allowedPaths: [root], workspaceRoot: root, platform: 'linux' };
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  // The nine check commands are POSIX shell commands; on Windows they are refused
  // and the hypothesis is inconclusive, so their exact form is checked elsewhere.
  it('builds each allow-listed command from its arguments, quoted', { skip: process.platform === 'win32' }, () => {
    assert.equal(buildCheckCommand('disk_usage', {}, context).command, "'df' '-h'");
    assert.equal(buildCheckCommand('uptime', undefined, context).command, "'uptime'");
    assert.deepEqual(buildCheckCommand('listening_ports', {}, context).argv, ['ss', '-tln']);
    assert.deepEqual(buildCheckCommand('listening_ports', {}, { ...context, platform: 'darwin' }).argv, ['netstat', '-an']);
    assert.deepEqual(buildCheckCommand('service_status', { unit: 'nginx' }, context).argv, ['systemctl', 'status', 'nginx', '--no-pager']);
    assert.deepEqual(buildCheckCommand('journal', { unit: 'api@1.service', lines: 50 }, context).argv, [
      'journalctl', '-u', 'api@1.service', '--no-pager', '-n', '50',
    ]);
    assert.deepEqual(buildCheckCommand('tail_file', { path: 'app.log' }, context).argv, ['tail', '-n', '100', logFile]);
    assert.deepEqual(buildCheckCommand('grep_count', { path: logFile, pattern: '-v timeout' }, context).argv, [
      'grep', '-c', '-F', '-e', '-v timeout', logFile,
    ]);
    for (const name of COMMAND_CHECKS) assert.ok(typeof name === 'string');
  });

  it('refuses anything off the list, even when it looks harmless or the model insists', () => {
    for (const name of ['rm', 'bash', 'sh', 'kill', 'systemctl restart', 'df -h; rm -rf /', 'curl', 'kubectl']) {
      assert.equal(refusalCode(() => buildCheckCommand(name, {}, context)), 'unknown_command', name);
    }
  });

  it('refuses unexpected or unsafe arguments', () => {
    assert.equal(refusalCode(() => buildCheckCommand('disk_usage', { flags: '-x' }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('service_status', { unit: 'nginx; reboot' }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('service_status', { unit: '--force' }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('journal', { unit: 'api', lines: 0 }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('journal', { unit: 'api', lines: 501 }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('journal', { unit: 'api', lines: '5; reboot' }, context)), 'bad_args');
    // Part 2 (log search): the window is a whole number of minutes, one token.
    assert.deepEqual(buildCheckCommand('journal', { unit: 'api', lines: 10, since_minutes: 60 }, context).argv.slice(-1), ['--since=-60min']);
    for (const since of [0, 10_081, 1.5, '60; reboot', '-1']) {
      assert.equal(refusalCode(() => buildCheckCommand('journal', { unit: 'api', since_minutes: since }, context)), 'bad_args', String(since));
    }
    assert.equal(refusalCode(() => buildCheckCommand('grep_count', { path: logFile, pattern: "x' ; reboot ; '" }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('grep_count', { path: logFile, pattern: 'a' + String.fromCharCode(10) + 'b' }, context)), 'bad_args');
    assert.equal(refusalCode(() => buildCheckCommand('uptime', [1], context)), 'bad_args');
  });

  it('reads only files inside the allowed roots, by real path', () => {
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: path.join(outside, 'secret.log') }, context)), 'path_not_allowed');
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: 'link.log' }, context)), 'path_not_allowed');
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: '../' + path.basename(outside) + '/secret.log' }, context)), 'path_not_allowed');
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: 'missing.log' }, context)), 'path_not_allowed');
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: '.' }, context)), 'path_not_allowed');
    assert.equal(refusalCode(() => buildCheckCommand('tail_file', { path: '~/x.log' }, context)), 'bad_args');
  });

  it('refuses commands on Windows', () => {
    assert.equal(refusalCode(() => buildCheckCommand('uptime', {}, { ...context, platform: 'win32' })), 'unsupported_platform');
  });
});
