import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CheckpointStore, irreversibleEffects, parseUndoCommand, undoLabel } from './checkpoints';
import { SafeExecution } from './safe-execution';
import type { McpToolCall } from './mcp-guy';
import type { ToolCallResult } from './daemon';
import { NL, baseConfig } from './safe-fixtures.helper.test';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-undo-')));
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.mkdirSync(path.join(workspace, '.vigyl', 'backups'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const call = (tool: string, description: string): McpToolCall => ({ tool, serverId: 'db', args: {}, description });

describe('honest undo labels', () => {
  it('files: can be undone, with the count', () => {
    const label = undoLabel({ restore: [{ kind: 'files', files: [{ path: 'a', backup: 'x' }, { path: 'b', backup: 'y' }, { path: 'c', backup: 'z' }] }], irreversible: [] });
    assert.deepEqual(label, { level: 'full', text: 'can be undone: restores 3 files', risk: 'write' });
  });

  it('database snapshot plus a sent email: partly, and says what is lost', () => {
    const label = undoLabel({
      restore: [{ kind: 'db_snapshot', file: '.vigyl/backups/app.dump', database: 'app', verified: true, serverId: 'db' }],
      irreversible: irreversibleEffects(['sql_write', 'send_email']),
    });
    assert.equal(label.level, 'partial');
    assert.equal(label.text, 'partly: the database snapshot .vigyl/backups/app.dump covers it but sent emails cannot be unsent');
    assert.equal(label.risk, 'destructive');
  });

  it('nothing to restore: cannot be undone, and why', () => {
    const label = undoLabel({ restore: [{ kind: 'none', why: 'a shell command ran' }], irreversible: [] });
    assert.deepEqual(label, { level: 'none', text: 'cannot be undone: a shell command ran', risk: 'write' });
  });

  it('a deploy with a rollback, and one without', () => {
    const withRollback = undoLabel({ restore: [{ kind: 'deploy', tool: 'helm_upgrade', rollback: call('helm_rollback', 'Roll back Helm release api to its previous revision.'), hint: '' }], irreversible: [] });
    assert.equal(withRollback.text, 'can be undone: roll back helm release api to its previous revision');
    const without = undoLabel({ restore: [{ kind: 'deploy', tool: 'railway_deploy', hint: 'Roll back in Railway' }], irreversible: [] });
    assert.equal(without.level, 'none');
    assert.match(without.text, /cannot be undone: Vigyl cannot roll back this deploy itself/);
  });

  it('parses /undo forms', () => {
    assert.deepEqual(parseUndoCommand('/undo'), { action: 'last' });
    assert.deepEqual(parseUndoCommand('/undo list'), { action: 'list' });
    assert.deepEqual(parseUndoCommand('/undo cp-0123456789ab'), { action: 'id', id: 'cp-0123456789ab' });
    assert.equal(parseUndoCommand('/undo ../../x')?.action, 'usage');
  });
});

function safe(tools: { runTool?: (c: McpToolCall) => Promise<ToolCallResult>; findTool?: (name: string) => unknown } = {}): SafeExecution {
  return new SafeExecution({
    config: baseConfig(workspace),
    workspaceRoot: workspace,
    runbooks: {} as never,
    workflows: {} as never,
    selfHeal: () => ({}) as never,
    runTool: tools.runTool ?? (async () => ({ status: 'tool_result', tool: 'x', description: '', text: 'ok', isError: false })),
    findTool: (tools.findTool ?? (() => undefined)) as never,
    callToolRaw: async () => ({ text: '', isError: true }),
    requestCommandApproval: () => ({}) as never,
    checkPatch: () => undefined,
    alert: () => undefined,
    killRunning: () => undefined,
    charge: () => undefined,
    timeoutSeconds: 300,
  });
}

function patchedFile(): { backup: string; file: string } {
  const file = path.join(workspace, 'src', 'app.ts');
  const backup = path.join(workspace, '.vigyl', 'backups', 'app.ts.1.bak');
  fs.writeFileSync(backup, 'original' + NL);
  fs.writeFileSync(file, 'patched' + NL);
  return { backup, file };
}

describe('undo through approvals', () => {
  it('asks first; only the approval restores the files, and the undo has its own backup', async () => {
    const { backup, file } = patchedFile();
    const service = safe();
    const checkpoint = service.recordPatches([{ proposedPath: 'src/app.ts', resolvedPath: file, explanation: 'x', backupPath: backup, attempt: 1 }], 7, 'Self-heal patched 1 file');
    assert.ok(checkpoint);
    const asked = await service.handle('/undo', { owner: 7, onProgress: () => undefined });
    assert.equal(asked.status, 'approval_required');
    assert.equal(asked.status === 'approval_required' && asked.isDestructive, false);
    assert.match(asked.status === 'approval_required' ? asked.description : '', /can be undone: restores 1 file/);
    // Nothing changed yet.
    assert.equal(fs.readFileSync(file, 'utf-8'), 'patched' + NL);
    // Somebody else cannot answer it.
    assert.equal(await service.approve(asked.status === 'approval_required' ? asked.approvalId : '', 8, () => undefined), undefined);
    const done = await service.approve(asked.status === 'approval_required' ? asked.approvalId : '', 7, () => undefined);
    assert.equal(done?.status, 'tool_result');
    assert.equal(fs.readFileSync(file, 'utf-8'), 'original' + NL);
    assert.equal(service.checkpoints.get(checkpoint.id)?.undone?.outcome, 'done');
    // The undo itself recorded what it replaced.
    const after = service.checkpoints.latest('7');
    assert.ok(after !== undefined && after.id !== checkpoint.id);
    // And the first one cannot be undone twice.
    const again = await service.handle('/undo ' + checkpoint.id, { owner: 7, onProgress: () => undefined });
    assert.equal(again.status, 'rejected');
  });

  it('a denied undo changes nothing', async () => {
    const { backup, file } = patchedFile();
    const service = safe();
    service.recordPatches([{ proposedPath: 'src/app.ts', resolvedPath: file, explanation: 'x', backupPath: backup, attempt: 1 }], 7, 'patch');
    const asked = await service.handle('/undo', { owner: 7, onProgress: () => undefined });
    assert.equal(service.deny(asked.status === 'approval_required' ? asked.approvalId : '', 7), true);
    assert.equal(fs.readFileSync(file, 'utf-8'), 'patched' + NL);
  });

  it('an action that cannot be undone is refused, honestly', async () => {
    const service = safe();
    service.recordNone(7, 'Ran: make deploy', 'a shell command ran, and Vigyl keeps no restore point for what a command changes');
    const asked = await service.handle('/undo', { owner: 7, onProgress: () => undefined });
    assert.equal(asked.status, 'rejected');
    assert.match(asked.status === 'rejected' ? asked.reason : '', /cannot be undone/);
  });

  it('a database restore is a destructive approval, and calls db_restore with the snapshot', async () => {
    const calls: McpToolCall[] = [];
    const service = safe({
      runTool: async (c) => {
        calls.push(c);
        return { status: 'tool_result', tool: c.tool, description: '', text: 'restored', isError: false };
      },
      findTool: (name) => (name === 'db_restore' ? { name, serverId: 'db', description: '', inputSchema: {}, readOnly: false, destructive: true } : undefined),
    });
    service.recordPoint(7, 'sql_write: delete old rows', { kind: 'db_snapshot', file: '.vigyl/backups/app.dump', database: 'app', verified: true, serverId: 'db' }, ['sql_write']);
    const asked = await service.handle('/undo', { owner: 7, onProgress: () => undefined });
    assert.equal(asked.status === 'approval_required' && asked.isDestructive, true);
    assert.equal(calls.length, 0);
    await service.approve(asked.status === 'approval_required' ? asked.approvalId : '', 7, () => undefined);
    assert.deepEqual(calls.map((c) => [c.tool, c.args]), [['db_restore', { file: '.vigyl/backups/app.dump', target_database: 'app' }]]);
  });

  it('refuses a backup that is not in .vigyl/backups', () => {
    const store = new CheckpointStore(workspace);
    const outside = path.join(workspace, 'elsewhere.bak');
    fs.writeFileSync(outside, 'x');
    const result = store.restoreFiles({ kind: 'files', files: [{ path: 'src/app.ts', backup: outside }] });
    assert.equal(typeof result, 'string');
  });

  it('refuses a target outside the workspace', () => {
    const store = new CheckpointStore(workspace);
    const backup = path.join(workspace, '.vigyl', 'backups', 'x.bak');
    fs.writeFileSync(backup, 'x');
    const result = store.restoreFiles({ kind: 'files', files: [{ path: '../escape.txt', backup }] });
    assert.equal(typeof result, 'string');
    assert.equal(fs.existsSync(path.join(path.dirname(workspace), 'escape.txt')), false);
  });

  it('writes checkpoints 0600', { skip: process.platform === 'win32' }, () => {
    const store = new CheckpointStore(workspace);
    const checkpoint = store.record({ action: 'x', restore: [{ kind: 'none', why: 'y' }] });
    assert.equal(fs.statSync(path.join(store.dir, checkpoint.id + '.json')).mode & 0o777, 0o600);
  });
});
