import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApprovalDecider, DESTRUCTIVE_CHAT_REFUSAL, chatMayApprove, commandRisk, toolRisk } from './policy';
import { ChannelRegistry } from './registry';
import { SlackChannel } from './slack-adapter';
import type { ApprovalRequest, Channel, ChannelCapabilities, IncomingCommand, Result, Target } from './types';
import type { McpTool } from '../mcp-guy';
import { FakeChannelDaemon, approvalResult, completed } from '../../tests/channel-fakes';

const CHAT: ChannelCapabilities = { buttons: true, threads: false, biometric: false };
const APP: ChannelCapabilities = { buttons: true, threads: false, biometric: true };

function tool(overrides: Partial<McpTool> = {}): McpTool {
  return {
    name: 'k8s_scale',
    description: '',
    inputSchema: {},
    serverId: 'kubernetes',
    readOnly: false,
    destructive: false,
    ...overrides,
  } as McpTool;
}

class FakeChannel implements Channel {
  readonly capabilities: ChannelCapabilities = CHAT;
  readonly results: Array<{ target: Target; result: Result }> = [];
  readonly approvals: Array<{ target: Target; req: ApprovalRequest }> = [];
  started = 0;
  stopped = 0;
  deliver = true;
  private cb: ((cmd: IncomingCommand) => void) | undefined;

  constructor(
    readonly id: string,
    private readonly failStart = false,
  ) {}

  async start(): Promise<void> {
    this.started += 1;
    if (this.failStart) throw new Error('bad token');
  }
  async stop(): Promise<void> {
    this.stopped += 1;
  }
  onCommand(cb: (cmd: IncomingCommand) => void): void {
    this.cb = cb;
  }
  async sendResult(target: Target, result: Result): Promise<void> {
    this.results.push({ target, result });
  }
  async requestApproval(target: Target, req: ApprovalRequest): Promise<boolean> {
    this.approvals.push({ target, req });
    return this.deliver;
  }
  emit(text: string, kind: 'run' | 'status' = 'run'): void {
    this.cb?.({ channel: this.id, owner: this.id + ':42', kind, text, target: { conversationId: 'c1', userId: '42' } });
  }
}

describe('risk classification', () => {
  it('reads a command from its own subject, not the model alone', () => {
    assert.equal(commandRisk({ command: 'git push origin main', action: 'deploy', isDestructive: false }), 'write');
    assert.equal(commandRisk({ command: 'npm run migrate', action: 'exec', isDestructive: false }), 'write');
    assert.equal(commandRisk({ command: 'ls', action: 'check', isDestructive: true }), 'destructive');
    // The model said "not destructive"; the text says otherwise.
    for (const command of ['rm -rf build', '/bin/rm x', 'kubectl delete pod api', 'git push --force', 'git reset --hard HEAD', 'docker system prune -a', 'psql -c "DROP TABLE users"', 'del old.log']) {
      assert.equal(commandRisk({ command, action: 'exec', isDestructive: false }), 'destructive', command);
    }
    assert.equal(commandRisk({ command: 'systemctl stop api', action: 'stop', isDestructive: false }), 'destructive');
  });

  it('reads a tool from its annotations, plugin status and name', () => {
    assert.equal(toolRisk(tool(), { tool: 'k8s_scale' }), 'write');
    assert.equal(toolRisk(tool({ destructive: true }), { tool: 'k8s_scale' }), 'destructive');
    assert.equal(toolRisk(undefined, { tool: 'k8s_scale' }), 'destructive');
    assert.equal(toolRisk(tool({ name: 'x_delete_thing' }), { tool: 'x_delete_thing' }), 'destructive');
    assert.equal(toolRisk(tool({ name: 'do_power_off' }), { tool: 'do_power_off' }), 'destructive');
    assert.equal(toolRisk(tool({ plugin: true, readOnly: true }), { tool: 'k8s_scale' }), 'destructive');
    assert.equal(toolRisk(tool({ plugin: true, trusted: true }), { tool: 'k8s_scale' }), 'write');
  });

  it('lets a chat approve only write, unless the Enterprise switch is on', () => {
    assert.equal(chatMayApprove(CHAT, 'write', false), true);
    assert.equal(chatMayApprove(CHAT, 'destructive', false), false);
    assert.equal(chatMayApprove(CHAT, undefined, false), false);
    assert.equal(chatMayApprove(CHAT, 'destructive', true), true);
    assert.equal(chatMayApprove(APP, 'destructive', false), true);
  });
});

describe('ApprovalDecider', () => {
  it('approves a write request through daemon.approve with the presser as owner', async () => {
    const daemon = new FakeChannelDaemon();
    daemon.risks.set('a1', 'write');
    const decision = await new ApprovalDecider(daemon, { chatDestructiveApproval: false }).decide({
      approvalId: 'a1', owner: 'discord:7', approve: true, capabilities: CHAT, channel: 'discord',
    });
    assert.equal(decision.kind, 'ran');
    assert.deepEqual(daemon.of('approve'), [{ kind: 'approve', approvalId: 'a1', owner: 'discord:7' }]);
  });

  it('refuses a destructive or unknown request without consuming it', async () => {
    const daemon = new FakeChannelDaemon();
    daemon.risks.set('a1', 'destructive');
    const decider = new ApprovalDecider(daemon, { chatDestructiveApproval: false });
    for (const approvalId of ['a1', 'not-pending']) {
      const decision = await decider.decide({ approvalId, owner: 'teams:x', approve: true, capabilities: CHAT, channel: 'teams' });
      assert.deepEqual(decision, { kind: 'refused', message: DESTRUCTIVE_CHAT_REFUSAL });
    }
    assert.match(DESTRUCTIVE_CHAT_REFUSAL, new RegExp('approve it in the Vigyl app'));
    assert.equal(daemon.of('approve').length, 0);
    assert.equal(daemon.risks.get('a1'), 'destructive');
  });

  it('always lets a destructive request be denied, through daemon.deny', async () => {
    const daemon = new FakeChannelDaemon();
    daemon.risks.set('a1', 'destructive');
    const decision = await new ApprovalDecider(daemon, { chatDestructiveApproval: false }).decide({
      approvalId: 'a1', owner: 'discord:7', approve: false, capabilities: CHAT, channel: 'discord',
    });
    assert.deepEqual(decision, { kind: 'denied', denied: true });
    assert.deepEqual(daemon.of('deny'), [{ kind: 'deny', approvalId: 'a1', owner: 'discord:7' }]);
  });

  it('approves a destructive request when chat_destructive_approval is on', async () => {
    const daemon = new FakeChannelDaemon();
    daemon.risks.set('a1', 'destructive');
    const decision = await new ApprovalDecider(daemon, { chatDestructiveApproval: true }).decide({
      approvalId: 'a1', owner: 'discord:7', approve: true, capabilities: CHAT, channel: 'discord',
    });
    assert.equal(decision.kind, 'ran');
  });
});

describe('ChannelRegistry', () => {
  it('starts and stops every channel, and survives one that fails', async () => {
    const registry = new ChannelRegistry(new FakeChannelDaemon());
    const good = new FakeChannel('good');
    const bad = new FakeChannel('bad', true);
    await registry.register(good);
    await registry.register(bad);
    assert.deepEqual(await registry.startAll(), ['good']);
    assert.equal(bad.stopped, 1, 'a failed start is cleaned up');
    assert.deepEqual(registry.list(), [{ id: 'good', running: true }, { id: 'bad', running: false }]);
    await registry.stopAll();
    assert.equal(good.stopped, 1);
    assert.deepEqual(registry.list(), [{ id: 'good', running: false }, { id: 'bad', running: false }]);
  });

  it('starts a channel registered after startAll, and refuses a duplicate id', async () => {
    const registry = new ChannelRegistry(new FakeChannelDaemon());
    await registry.startAll();
    const late = new FakeChannel('late');
    await registry.register(late);
    assert.equal(late.started, 1);
    await assert.rejects(() => registry.register(new FakeChannel('late')));
    await registry.stopAll();
  });

  it('runs a command through handleCommand with the channel owner and posts the result', async () => {
    const daemon = new FakeChannelDaemon();
    daemon.queue.push(completed());
    const registry = new ChannelRegistry(daemon);
    const channel = new FakeChannel('discord');
    await registry.register(channel);
    channel.emit('check disk');
    await registry.whenIdle();
    assert.deepEqual(daemon.of('handle'), [{ kind: 'handle', text: 'check disk', owner: 'discord:42' }]);
    assert.equal(channel.results[0]?.result.status, 'completed');
  });

  it('sends an approval with its risk, and denies one whose prompt was not delivered', async () => {
    const daemon = new FakeChannelDaemon();
    const destructive = approvalResult({ isDestructive: true, command: 'rm -rf build' });
    daemon.queue.push(destructive);
    const registry = new ChannelRegistry(daemon);
    const channel = new FakeChannel('teams');
    await registry.register(channel);
    channel.emit('delete the build folder');
    await registry.whenIdle();
    assert.equal(channel.approvals[0]?.req.risk, 'destructive');
    assert.equal(channel.approvals[0]?.req.chatMayApprove, false);

    channel.deliver = false;
    const write = approvalResult();
    daemon.queue.push(write);
    channel.emit('push it');
    await registry.whenIdle();
    assert.equal(channel.approvals[1]?.req.chatMayApprove, true);
    assert.deepEqual(daemon.of('deny'), [{ kind: 'deny', approvalId: write.approvalId, owner: 'teams:42' }]);
  });

  it('answers status without running anything', async () => {
    const daemon = new FakeChannelDaemon();
    const registry = new ChannelRegistry(daemon);
    const channel = new FakeChannel('discord');
    await registry.register(channel);
    channel.emit('', 'status');
    await registry.whenIdle();
    assert.equal(daemon.calls.length, 0);
    const result = channel.results[0]?.result;
    assert.equal(result?.status, 'notice');
    assert.match(result?.status === 'notice' ? result.text : '', new RegExp('9[.]9[.]9'));
  });
});

describe('SlackChannel adapter', () => {
  it('delegates the lifecycle, posts results to notify, and shows no foreign approvals', async () => {
    const calls: string[] = [];
    const slack = {
      start: async () => void calls.push('start'),
      stop: async () => void calls.push('stop'),
      notify: async (text: string) => {
        calls.push('notify:' + text.split(String.fromCharCode(10))[0]);
        return true;
      },
    };
    const channel = new SlackChannel(slack);
    assert.equal(channel.capabilities.biometric, false);
    await channel.start();
    await channel.sendResult({ conversationId: '', userId: '' }, completed());
    assert.equal(await channel.requestApproval({ conversationId: '', userId: '' }, { ...approvalResult(), risk: 'write', chatMayApprove: true }), false);
    await channel.stop();
    assert.deepEqual(calls.slice(0, 1), ['start']);
    assert.match(calls[1] ?? '', new RegExp('^notify:Done'));
    assert.equal(calls[2], 'stop');
  });
});
