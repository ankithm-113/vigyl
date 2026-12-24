import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApprovalDecider, DESTRUCTIVE_CHAT_REFUSAL, chatMayApprove, commandRisk, toolRisk } from './policy';
import { ChannelRegistry } from './registry';
import { SlackChannel } from './slack-adapter';
import type { ApprovalRequest, Channel, ChannelCapabilities, CommandListener, IncomingCommand, Result, Target } from './types';
import type { ApprovalDelegate } from '../hitl';
import type { ApprovalRequiredResult, CommandResult, HandleOptions } from '../daemon';
import type { ProgressReporter } from '../self-heal';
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

// Rewritten 2026-12-25: the adapter now hands Slack's commands to the registry
// (it used to wrap only start/stop/notify). SlackInterface's own behaviour is in slack.test.ts.
describe('SlackChannel adapter', () => {
  it('hands over the decider, routes commands to the registry, and answers through the interface', async () => {
    const calls: string[] = [];
    let listener: CommandListener | undefined;
    let decider: unknown;
    const slack = {
      start: async () => void calls.push('start'),
      stop: async () => void calls.push('stop'),
      useDecider: (value: unknown) => void (decider = value),
      setCommandListener: (cb: CommandListener) => void (listener = cb),
      deliverTo: async (_target: Target, result: Result) => void calls.push('result:' + result.status),
      deliverApprovalTo: async (_target: Target, req: ApprovalRequest) => {
        calls.push('approval:' + String(req.chatMayApprove));
        return true;
      },
    };
    const daemon = new FakeChannelDaemon();
    const registry = new ChannelRegistry(daemon);
    const channel = new SlackChannel(slack as never, registry.decider);
    assert.equal(decider, registry.decider, 'one switch for every chat');
    assert.equal(channel.capabilities.biometric, false);
    await registry.register(channel);
    await registry.startAll();
    daemon.queue.push(approvalResult({ isDestructive: true, command: 'rm -rf build' }));
    await listener?.({ channel: 'slack', owner: 'slack:T1:U1', kind: 'run', text: 'delete build', target: { conversationId: 'C1', userId: 'U1' } });
    daemon.queue.push(completed());
    await listener?.({ channel: 'slack', owner: 'slack:T1:U1', kind: 'run', text: 'df', target: { conversationId: 'C1', userId: 'U1' } });
    await registry.stopAll();
    assert.deepEqual(daemon.of('handle').map((call) => call.owner), ['slack:T1:U1', 'slack:T1:U1']);
    assert.deepEqual(calls, ['start', 'approval:false', 'result:completed', 'stop']);
  });
});

/** A FakeChannelDaemon with an app route: records the options handleCommand got and what was offered. */
class AppRoutedDaemon extends FakeChannelDaemon {
  readonly options: HandleOptions[] = [];
  readonly offered: Array<{ approvalId: string; requestedBy: string }> = [];
  devices: ApprovalDelegate[] = [{ owner: 'phone-1' }];

  override async handleCommand(text: string, onProgress: ProgressReporter, options: HandleOptions = {}): Promise<CommandResult> {
    this.options.push(options);
    return super.handleCommand(text, onProgress, options);
  }
  appApprovers(): readonly ApprovalDelegate[] {
    return this.devices;
  }
  offerToApp(result: ApprovalRequiredResult, requestedBy: string): boolean {
    this.offered.push({ approvalId: result.approvalId, requestedBy });
    return true;
  }
}

describe('ChannelRegistry and the app', () => {
  it('makes every command with the owner devices as delegates', async () => {
    const daemon = new AppRoutedDaemon();
    const registry = new ChannelRegistry(daemon);
    const channel = new FakeChannel('telegram');
    await registry.register(channel);
    channel.emit('check disk');
    await registry.whenIdle();
    assert.deepEqual(daemon.options, [{ owner: 'telegram:42', delegates: [{ owner: 'phone-1' }] }]);
    daemon.devices = [];
    channel.emit('check disk');
    await registry.whenIdle();
    assert.deepEqual(daemon.options[1], { owner: 'telegram:42' }, 'no delegates key without devices');
  });

  it('offers only what the chat may not approve to the app, labelled by channel', async () => {
    const daemon = new AppRoutedDaemon();
    const registry = new ChannelRegistry(daemon);
    for (const id of ['telegram', 'slack', 'discord', 'teams']) {
      const channel = new FakeChannel(id);
      await registry.register(channel);
      const destructive = approvalResult({ isDestructive: true, command: 'rm -rf build' });
      daemon.queue.push(destructive, approvalResult());
      channel.emit('delete it');
      channel.emit('push it');
      await registry.whenIdle();
      assert.deepEqual(channel.approvals.map((entry) => entry.req.chatMayApprove), [false, true], id);
    }
    assert.deepEqual(daemon.offered.map((entry) => entry.requestedBy), ['Telegram', 'Slack', 'Discord', 'Teams']);
  });

  it('keeps an undelivered destructive prompt pending when the app has it, and denies an undelivered write one', async () => {
    const daemon = new AppRoutedDaemon();
    const registry = new ChannelRegistry(daemon);
    const channel = new FakeChannel('telegram');
    channel.deliver = false;
    await registry.register(channel);
    const destructive = approvalResult({ isDestructive: true, command: 'rm -rf build' });
    const write = approvalResult();
    daemon.queue.push(destructive, write);
    channel.emit('delete it');
    channel.emit('push it');
    await registry.whenIdle();
    assert.deepEqual(daemon.of('deny').map((call) => call.approvalId), [write.approvalId]);
    assert.equal(daemon.approvalRisk(destructive.approvalId), 'destructive', 'still pending, for the app');
  });

  it('lets Telegram and Slack approve write but never destructive, like Discord and Teams', async () => {
    const daemon = new FakeChannelDaemon();
    const registry = new ChannelRegistry(daemon);
    daemon.risks.set('w', 'write');
    daemon.risks.set('d', 'destructive');
    for (const channel of ['telegram', 'slack', 'discord', 'teams']) {
      const write = await registry.decider.decide({ approvalId: 'w', owner: channel + ':1', approve: true, capabilities: CHAT, channel });
      assert.equal(write.kind, 'ran', channel);
      daemon.risks.set('w', 'write');
      const destructive = await registry.decider.decide({ approvalId: 'd', owner: channel + ':1', approve: true, capabilities: CHAT, channel });
      assert.deepEqual(destructive, { kind: 'refused', message: DESTRUCTIVE_CHAT_REFUSAL }, channel);
    }
    assert.equal(daemon.risks.get('d'), 'destructive', 'never consumed');
  });
});
