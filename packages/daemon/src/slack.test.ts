import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ACTION_APPROVE,
  ACTION_DENY,
  SLACK_MESSAGE_MAX,
  SLACK_SECTION_MAX,
  SlackInterface,
  codeBlock,
  escapeMrkdwn,
  neutraliseFences,
  parseTrigger,
  renderSlackResult,
  sanitizeOutput,
  slackOptionsFromConfig,
  slackOwnerKey,
  unescapeSlackText,
  type SlackBlock,
  type SlackDaemon,
  type SlackEnvelope,
  type SlackEphemeralArgs,
  type SlackInterfaceOptions,
  type SlackPostArgs,
  type SlackSocketClientLike,
  type SlackUpdateArgs,
  type SlackWebClientLike,
} from './slack';
import { ApprovalStore } from './hitl';
import { DESTRUCTIVE_CHAT_REFUSAL } from './channels/policy';
import { ChannelRegistry } from './channels/registry';
import { SlackChannel } from './channels/slack-adapter';
import type { ApprovalRequiredResult } from './daemon';
import { SlackConfigSchema } from './config';
import type { CommandResult, HandleOptions } from './daemon';

// Fake Slack tokens are assembled at run time: written out whole, they look
// real enough for GitHub's push protection to block the push.
function fakeToken(kind: string, rest: string): string {
  return kind + '-' + rest;
}

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const FENCE = String.fromCharCode(96).repeat(3);

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeWeb implements SlackWebClientLike {
  readonly posts: SlackPostArgs[] = [];
  readonly updates: SlackUpdateArgs[] = [];
  readonly ephemerals: SlackEphemeralArgs[] = [];
  private counter = 0;

  readonly auth = {
    test: async () => ({ ok: true, user_id: 'UBOT', bot_id: 'BBOT', team_id: 'T1' }),
  };

  readonly chat = {
    postMessage: async (args: SlackPostArgs) => {
      this.posts.push(args);
      this.counter += 1;
      return { ok: true, ts: `200.${this.counter}` };
    },
    update: async (args: SlackUpdateArgs) => {
      this.updates.push(args);
      return { ok: true };
    },
    postEphemeral: async (args: SlackEphemeralArgs) => {
      this.ephemerals.push(args);
      return { ok: true };
    },
  };
}

class FakeSocket implements SlackSocketClientLike {
  readonly listeners = new Map<string, Array<(payload?: unknown) => void>>();
  started = 0;
  disconnected = 0;

  on(event: string, listener: (payload?: unknown) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, payload?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }

  async start(): Promise<unknown> {
    this.started += 1;
    return {};
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }
}

interface HandleCall {
  text: string;
  owner: HandleOptions['owner'];
}

/**
 * A daemon whose approvals go through the REAL ApprovalStore, so the owner,
 * expiry and single-use checks under test are the production ones.
 */
class FakeDaemon {
  readonly handled: HandleCall[] = [];
  readonly approved: Array<{ id: string; owner: HandleOptions['owner'] }> = [];
  readonly denied: Array<{ id: string; owner: HandleOptions['owner'] }> = [];
  readonly store: ApprovalStore<string>;
  nextResult: CommandResult = completed('ok');
  needsApproval = false;
  progressLines: string[] = [];
  gate: Promise<void> | undefined;
  /**
   * The risk approvalRisk reports for a pending approval. Undefined: as a
   * daemon without approvalRisk, which counts as destructive. 'write' makes
   * the request a push instead of `rm -rf build`.
   */
  risk: 'write' | 'destructive' | undefined;
  /** Set by the registry tests: approvals pushed to the app. */
  offered: Array<{ approvalId: string; requestedBy: string }> | undefined;

  constructor(timeoutSeconds = 300) {
    this.store = new ApprovalStore<string>(timeoutSeconds, (subject) => subject);
  }

  async handleCommand(
    text: string,
    onProgress: (line: string) => void,
    options: HandleOptions = {},
  ): Promise<CommandResult> {
    this.handled.push({ text, owner: options.owner });
    for (const line of this.progressLines) onProgress(line);
    if (this.gate !== undefined) await this.gate;
    if (this.needsApproval) {
      const write = this.risk === 'write';
      const command = write ? 'git push origin main' : 'rm -rf build';
      const approval = this.store.create(command, [write ? 'it matches the "push" approval rule' : 'the action is destructive'], options.owner);
      return {
        status: 'approval_required',
        approvalId: approval.id,
        command,
        description: write ? 'Push the branch' : 'Delete the build folder',
        isDestructive: !write,
        expiresAt: approval.expiresAt,
        reasons: approval.reasons,
      };
    }
    return this.nextResult;
  }

  async approve(
    id: string,
    _onProgress: (line: string) => void,
    options: HandleOptions = {},
  ): Promise<CommandResult> {
    this.approved.push({ id, owner: options.owner });
    const claim = this.store.claim(id, options.owner);
    if (!claim.ok) {
      const reason =
        claim.failure === 'expired'
          ? 'That approval expired. Send the command again if you still want it.'
          : claim.failure === 'wrong_owner'
            ? 'That approval belongs to someone else.'
            : 'That approval is no longer valid.';
      return { status: 'rejected', reason };
    }
    return completed('deleted');
  }

  deny(id: string, options: HandleOptions = {}): boolean {
    this.denied.push({ id, owner: options.owner });
    return this.store.deny(id, options.owner);
  }

  approvalRisk(id: string): 'write' | 'destructive' | undefined {
    return this.store.peek(id) === undefined ? undefined : this.risk;
  }

  offerToApp(result: ApprovalRequiredResult, requestedBy: string): boolean {
    if (this.offered === undefined) return false;
    this.offered.push({ approvalId: result.approvalId, requestedBy });
    return true;
  }
}

function completed(output: string, extra: Partial<CommandResult> = {}): CommandResult {
  return {
    status: 'completed',
    command: 'echo hi',
    description: 'Say hi',
    attempts: 1,
    exitCode: 0,
    output,
    patches: [],
    ...extra,
  } as CommandResult;
}

const BASE_OPTIONS: SlackInterfaceOptions = {
  botToken: fakeToken('xoxb', 'test-not-real'),
  appToken: fakeToken('xapp', 'test-not-real'),
  allowedUserIds: ['U1', 'U2'],
  allowedChannelIds: [],
  teamId: '',
  triggerPrefix: '!vigyl',
  notifyChannelId: '',
};

function setup(options: Partial<SlackInterfaceOptions> = {}, extra: { rateMax?: number; daemon?: FakeDaemon } = {}) {
  const web = new FakeWeb();
  const socket = new FakeSocket();
  const daemon = extra.daemon ?? new FakeDaemon();
  const slack = new SlackInterface({ ...BASE_OPTIONS, ...options }, daemon as unknown as SlackDaemon, {
    web,
    socket,
    progressIntervalMs: 5,
    ...(extra.rateMax === undefined ? {} : { rateLimit: { max: extra.rateMax, windowMs: 60_000 } }),
  });
  return { web, socket, daemon, slack };
}

let eventCounter = 0;

function messageEnvelope(event: Record<string, unknown>, body: Record<string, unknown> = {}) {
  eventCounter += 1;
  const acks: number[] = [];
  const envelope: SlackEnvelope = {
    type: 'events_api',
    envelope_id: `env-${eventCounter}`,
    ack: async () => {
      acks.push(1);
    },
    body: {
      team_id: 'T1',
      event_id: `Ev${eventCounter}`,
      event: {
        type: 'message',
        user: 'U1',
        channel: 'C1',
        channel_type: 'channel',
        ts: `100.${eventCounter}`,
        text: '!vigyl check disk',
        ...event,
      },
      ...body,
    },
  };
  return { envelope, acks };
}

function clickEnvelope(actionId: string, approvalId: string, userId: string, extra: Record<string, unknown> = {}) {
  eventCounter += 1;
  const acks: number[] = [];
  const envelope: SlackEnvelope = {
    type: 'interactive',
    envelope_id: `env-${eventCounter}`,
    ack: async () => {
      acks.push(1);
    },
    body: {
      type: 'block_actions',
      user: { id: userId, team_id: 'T1' },
      team: { id: 'T1' },
      channel: { id: 'C1' },
      message: { ts: '200.2', thread_ts: '100.1' },
      actions: [{ action_id: actionId, value: approvalId }],
      ...extra,
    },
  };
  return { envelope, acks };
}

function allText(blocks: SlackBlock[] | undefined): string {
  return JSON.stringify(blocks ?? []);
}

function sectionTexts(blocks: SlackBlock[]): string[] {
  return blocks
    .filter((block) => block.type === 'section')
    .map((block) => (block.text as { text: string }).text);
}

// ---------------------------------------------------------------------------

describe('slack: trigger parsing', () => {
  it('needs the prefix in a channel, case-insensitively, followed by whitespace', () => {
    assert.equal(parseTrigger('check disk', '!vigyl', false), undefined);
    assert.equal(parseTrigger('!vigyl check disk', '!vigyl', false), 'check disk');
    assert.equal(parseTrigger('!VIGYL   check disk ', '!vigyl', false), 'check disk');
    assert.equal(parseTrigger('!Vigyl' + NL + 'run tests', '!vigyl', false), 'run tests');
    assert.equal(parseTrigger('!vigylx check', '!vigyl', false), undefined);
    assert.equal(parseTrigger('!vigyl', '!vigyl', false), '');
  });

  it('makes the prefix optional in a DM and strips it when present', () => {
    assert.equal(parseTrigger('check disk', '!vigyl', true), 'check disk');
    assert.equal(parseTrigger('!vigyl check disk', '!vigyl', true), 'check disk');
  });

  it('unescapes what Slack escaped, & last', () => {
    assert.equal(unescapeSlackText('ls &gt; out.txt &amp;&amp; cat &lt;in'), 'ls > out.txt && cat <in');
    assert.equal(unescapeSlackText('&amp;lt;'), '&lt;');
  });
});

describe('slack: intake', () => {
  it('acks every envelope, including ignored and unknown ones', async () => {
    const { slack, daemon } = setup();
    const ignored = messageEnvelope({ bot_id: 'B9' });
    await slack.handleEnvelope(ignored.envelope);
    const unknownType: number[] = [];
    await slack.handleEnvelope({
      type: 'slash_commands',
      envelope_id: 'x1',
      ack: async () => {
        unknownType.push(1);
      },
      body: {},
    });
    const unauthorized = messageEnvelope({ user: 'U999' });
    await slack.handleEnvelope(unauthorized.envelope);
    assert.equal(ignored.acks.length, 1);
    assert.equal(unknownType.length, 1);
    assert.equal(unauthorized.acks.length, 1);
    assert.equal(daemon.handled.length, 0);
  });

  it('runs a prefixed channel message and ignores an unprefixed one', async () => {
    const { slack, daemon } = setup();
    await slack.handleEnvelope(messageEnvelope({ text: 'check disk' }).envelope);
    assert.equal(daemon.handled.length, 0);
    await slack.handleEnvelope(messageEnvelope({ text: '!VIGYL check disk' }).envelope);
    assert.deepEqual(daemon.handled.map((call) => call.text), ['check disk']);
  });

  it('runs a DM without the prefix', async () => {
    const { slack, daemon } = setup();
    await slack.handleEnvelope(messageEnvelope({ text: 'check disk', channel: 'D1', channel_type: 'im' }).envelope);
    assert.deepEqual(daemon.handled.map((call) => call.text), ['check disk']);
  });

  it('passes the unescaped text to the daemon', async () => {
    const { slack, daemon } = setup();
    await slack.handleEnvelope(messageEnvelope({ text: '!vigyl ls &gt; out.txt' }).envelope);
    assert.equal(daemon.handled[0]?.text, 'ls > out.txt');
  });

  it('ignores subtypes, bot messages and its own messages', async () => {
    const { slack, daemon, web } = setup();
    await slack.start();
    for (const event of [
      { subtype: 'message_changed' },
      { subtype: 'bot_message' },
      { subtype: 'channel_join' },
      { bot_id: 'B123' },
      { user: 'UBOT' },
    ]) {
      await slack.handleEnvelope(messageEnvelope(event).envelope);
    }
    assert.equal(daemon.handled.length, 0);
    assert.equal(web.posts.length, 0);
    await slack.stop();
  });

  it('ignores another team when pinned, including a guest from another org', async () => {
    const { slack, daemon, web } = setup({ teamId: 'T1' });
    await slack.handleEnvelope(messageEnvelope({}, { team_id: 'T2' }).envelope);
    await slack.handleEnvelope(messageEnvelope({ user_team: 'T9' }).envelope);
    assert.equal(daemon.handled.length, 0);
    assert.equal(web.posts.length, 0);
    await slack.handleEnvelope(messageEnvelope({}).envelope);
    assert.equal(daemon.handled.length, 1);
  });

  it('stays silent for a user not on the allow-list', async () => {
    const { slack, daemon, web } = setup();
    await slack.handleEnvelope(messageEnvelope({ user: 'U999' }).envelope);
    await slack.handleEnvelope(messageEnvelope({ user: 'U999', channel: 'D5', channel_type: 'im', text: 'hi' }).envelope);
    assert.equal(daemon.handled.length, 0);
    assert.equal(web.posts.length, 0);
    assert.equal(web.ephemerals.length, 0);
  });

  it('allows nobody when the allow-list is empty', async () => {
    const { slack, daemon, web } = setup({ allowedUserIds: [] });
    await slack.handleEnvelope(messageEnvelope({}).envelope);
    assert.equal(daemon.handled.length, 0);
    assert.equal(web.posts.length, 0);
  });

  it('honours the channel allow-list, DMs included', async () => {
    const { slack, daemon } = setup({ allowedChannelIds: ['C1'] });
    await slack.handleEnvelope(messageEnvelope({ channel: 'C2' }).envelope);
    await slack.handleEnvelope(messageEnvelope({ channel: 'D1', channel_type: 'im', text: 'hi' }).envelope);
    assert.equal(daemon.handled.length, 0);
    await slack.handleEnvelope(messageEnvelope({ channel: 'C1' }).envelope);
    assert.equal(daemon.handled.length, 1);
  });

  it('runs a redelivered event only once', async () => {
    const { slack, daemon } = setup();
    const { envelope } = messageEnvelope({});
    await slack.handleEnvelope(envelope);
    await slack.handleEnvelope({ ...envelope, envelope_id: 'retry-1', retry_num: 1 });
    assert.equal(daemon.handled.length, 1);
  });

  it('handles envelopes emitted by the socket client', async () => {
    const { slack, daemon, socket } = setup();
    socket.emit('slack_event', messageEnvelope({}).envelope);
    await slack.whenIdle();
    assert.equal(daemon.handled.length, 1);
  });
});

describe('slack: config mapping', () => {
  it('maps the validated slack block onto the options', () => {
    const slack = SlackConfigSchema.parse({
      enabled: true,
      bot_token: 'xoxb-1-2-abc',
      app_token: fakeToken('xapp', '1-A1-abc'),
      allowed_user_ids: ['U0123456789'],
      allowed_channel_ids: ['C0123456789'],
      team_id: 'T0123456789',
      notify_channel_id: 'C0987654321',
    });
    assert.deepEqual(slackOptionsFromConfig(slack), {
      botToken: 'xoxb-1-2-abc',
      appToken: fakeToken('xapp', '1-A1-abc'),
      allowedUserIds: ['U0123456789'],
      allowedChannelIds: ['C0123456789'],
      teamId: 'T0123456789',
      triggerPrefix: '!vigyl',
      notifyChannelId: 'C0987654321',
    });
  });
});

describe('slack: owner key', () => {
  it('is slack:<team>:<user>, from the event when the team is not pinned', async () => {
    assert.equal(slackOwnerKey('T1', 'U1'), 'slack:T1:U1');
    const { slack, daemon } = setup();
    await slack.handleEnvelope(messageEnvelope({}, { team_id: 'T7' }).envelope);
    assert.equal(daemon.handled[0]?.owner, 'slack:T7:U1');
  });

  it('uses the pinned team', async () => {
    const { slack, daemon } = setup({ teamId: 'T1' });
    await slack.handleEnvelope(messageEnvelope({ user: 'U2' }).envelope);
    assert.equal(daemon.handled[0]?.owner, 'slack:T1:U2');
  });
});

describe('slack: rendering', () => {
  it('escapes markup and neutralises code fences in output', () => {
    const output = `<script>alert(1)</script> & <!channel>${NL}${FENCE}${NL}*bold* <@U1>`;
    const rendered = renderSlackResult(completed(output, { description: 'a <b> & c' }));
    const text = sectionTexts(rendered.blocks).join(NL);
    assert.ok(text.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;!channel&gt;'));
    assert.ok(text.includes('a &lt;b&gt; &amp; c'));
    assert.ok(!text.includes('<script>'));
    assert.ok(!text.includes('<!channel>'));
    // Only our own fences remain: two per code block.
    const fences = text.split(FENCE).length - 1;
    const blocks = sectionTexts(rendered.blocks).filter((t) => t.startsWith(FENCE) || t.includes(NL + FENCE)).length;
    assert.ok(fences % 2 === 0, 'fences are balanced');
    assert.ok(blocks >= 1);
    assert.ok(neutraliseFences(FENCE).indexOf(FENCE) === -1);
  });

  it('shows status, command, exit code and attempts', () => {
    const rendered = renderSlackResult(completed('fine', { attempts: 2, exitCode: 0 }));
    const text = sectionTexts(rendered.blocks).join(NL);
    assert.ok(text.includes('*Done*'));
    assert.ok(text.includes('Exit code 0'));
    assert.ok(text.includes('2 attempt(s)'));
    assert.ok(text.includes('echo hi'));
  });

  it('redacts an sk-proj- key and an xoxb- token, and strips ANSI and control bytes', () => {
    const key = 'sk-proj-' + 'A'.repeat(40);
    const token = fakeToken('xoxb', '1234567890-0987654321-') + 'b'.repeat(24);
    const output = `${ESC}[31mkey=${key}${ESC}[0m token=${token}` + String.fromCharCode(7);
    const text = sectionTexts(renderSlackResult(completed(output)).blocks).join(NL);
    assert.ok(!text.includes(key));
    assert.ok(!text.includes(token));
    assert.ok(text.includes('[REDACTED]'));
    assert.ok(!text.includes(ESC));
    assert.ok(!text.includes(String.fromCharCode(7)));
    assert.equal(sanitizeOutput(`a${ESC}[1mb`), 'ab');
  });

  it('caps long output under Slack limits and keeps the end', () => {
    const lines = Array.from({ length: 5_000 }, (_unused, index) => `line ${index} <&>`);
    const rendered = renderSlackResult(completed(lines.join(NL)));
    for (const text of sectionTexts(rendered.blocks)) assert.ok(text.length <= SLACK_SECTION_MAX, `section ${text.length}`);
    assert.ok(JSON.stringify(rendered.blocks).length < SLACK_MESSAGE_MAX);
    const all = sectionTexts(rendered.blocks).join(NL);
    assert.ok(all.includes('line 4999'));
    assert.ok(all.includes('earlier characters omitted'));
    assert.ok(codeBlock('&'.repeat(10_000), 1_000).length <= 1_000);
  });

  it('escapes the three mrkdwn characters', () => {
    assert.equal(escapeMrkdwn('a & <b> c'), 'a &amp; &lt;b&gt; c');
  });
});

describe('slack: running a command', () => {
  it('replies in a thread and replaces the running message with the result', async () => {
    const { slack, daemon, web } = setup();
    daemon.progressLines = ['step one', 'step two'];
    await slack.handleEnvelope(messageEnvelope({ ts: '555.1' }).envelope);
    assert.equal(web.posts[0]?.thread_ts, '555.1');
    assert.ok(web.posts[0]?.text.includes('Working on it'));
    const last = web.updates[web.updates.length - 1];
    assert.equal(last?.ts, '200.1');
    assert.ok(allText(last?.blocks).includes('*Done*'));
    assert.equal(slack.activeTimers, 0);
  });

  it('keeps an existing thread', async () => {
    const { slack, web } = setup();
    await slack.handleEnvelope(messageEnvelope({ ts: '555.2', thread_ts: '500.0' }).envelope);
    assert.equal(web.posts[0]?.thread_ts, '500.0');
  });

  it('rate-limits a user', async () => {
    const { slack, daemon, web } = setup({}, { rateMax: 2 });
    for (let index = 0; index < 3; index++) await slack.handleEnvelope(messageEnvelope({}).envelope);
    assert.equal(daemon.handled.length, 2);
    assert.ok(web.posts.some((post) => post.text.includes('Too many commands')));
    // Another user has their own budget.
    await slack.handleEnvelope(messageEnvelope({ user: 'U2' }).envelope);
    assert.equal(daemon.handled.length, 3);
  });
});

describe('slack: approvals', () => {
  // Changed 2026-12-25: the requests approved below are `write` (a push); a
  // destructive one can no longer be approved from Slack (see the tests after).
  async function requestApproval(daemon = new FakeDaemon(), risk: 'write' | 'destructive' = 'write') {
    daemon.needsApproval = true;
    daemon.risk = risk;
    const ctx = setup({}, { daemon });
    await ctx.slack.handleEnvelope(messageEnvelope({ ts: '100.1' }).envelope);
    const prompt = ctx.web.posts.find((post) => allText(post.blocks).includes(ACTION_DENY));
    assert.ok(prompt, 'an approval prompt was posted');
    const actions = prompt.blocks?.find((block) => block.type === 'actions') as unknown as { elements: Array<{ action_id: string; value: string }> };
    return { ...ctx, prompt, actions };
  }

  // Changed 2026-12-25: `rm -rf build` is destructive, so the prompt has Deny only and says to use the app.
  it('posts reasons, the exact command and Deny only for a destructive request', async () => {
    const { prompt, actions, daemon } = await requestApproval(new FakeDaemon(), 'destructive');
    const pending = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()];
    assert.equal(pending.length, 1);
    const id = pending[0];
    assert.deepEqual(actions.elements.map((el) => el.action_id), [ACTION_DENY]);
    assert.deepEqual(actions.elements.map((el) => el.value), [id]);
    assert.ok(allText(prompt.blocks).includes('rm -rf build'));
    assert.ok(allText(prompt.blocks).includes('the action is destructive'));
    assert.ok(allText(prompt.blocks).includes('approve it in the Vigyl app'));
    assert.equal(prompt.thread_ts, '100.1');
  });

  it('posts both buttons carrying the approval id for a write request', async () => {
    const { prompt, actions, daemon } = await requestApproval();
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0];
    assert.deepEqual(actions.elements.map((el) => el.action_id), [ACTION_APPROVE, ACTION_DENY]);
    assert.deepEqual(actions.elements.map((el) => el.value), [id, id]);
    assert.ok(allText(prompt.blocks).includes('git push origin main'));
  });

  it('refuses an Approve click on a destructive request and leaves it pending; Deny still works', async () => {
    const { slack, daemon, web, actions } = await requestApproval(new FakeDaemon(), 'destructive');
    const id = actions.elements[0]!.value;
    // Forged: the prompt has no Approve button, but the action id is easy to send.
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.equal(daemon.approved.length, 0);
    assert.equal(daemon.store.size, 1, 'still pending, for the app');
    assert.equal(web.ephemerals.length, 1);
    assert.ok(web.ephemerals[0]!.text.includes(DESTRUCTIVE_CHAT_REFUSAL));
    assert.ok(!web.updates.some((u) => allText(u.blocks).includes('Approved by')));
    await slack.handleEnvelope(clickEnvelope(ACTION_DENY, id, 'U1').envelope);
    assert.deepEqual(daemon.denied, [{ id, owner: 'slack:T1:U1' }]);
    assert.equal(daemon.store.size, 0);
  });

  it('refuses a different user with an ephemeral and never calls approve', async () => {
    const { slack, daemon, web, actions } = await requestApproval();
    const id = actions.elements[0]!.value;
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U2').envelope);
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U999').envelope);
    await slack.handleEnvelope(clickEnvelope(ACTION_DENY, id, 'U2').envelope);
    assert.equal(daemon.approved.length, 0);
    assert.equal(daemon.denied.length, 0);
    assert.equal(web.ephemerals.length, 3);
    assert.ok(web.ephemerals.every((e) => e.text.includes('Only the person who asked')));
    assert.deepEqual(web.ephemerals.map((e) => e.user), ['U2', 'U999', 'U2']);
    // Still pending for the requester.
    assert.equal(daemon.store.size, 1);
  });

  it("runs the requester's approval through daemon.approve with their owner", async () => {
    const { slack, daemon, web, actions } = await requestApproval();
    const id = actions.elements[0]!.value;
    const click = clickEnvelope(ACTION_APPROVE, id, 'U1');
    await slack.handleEnvelope(click.envelope);
    assert.equal(click.acks.length, 1);
    assert.deepEqual(daemon.approved, [{ id, owner: 'slack:T1:U1' }]);
    // Buttons removed, decision recorded.
    const cleared = web.updates.find((u) => u.ts === '200.2' && allText(u.blocks).includes('Approved by'));
    assert.ok(cleared);
    assert.ok(!allText(cleared.blocks).includes(ACTION_APPROVE));
    // Result delivered in the thread.
    const result = web.posts[web.posts.length - 1];
    assert.ok(allText(result?.blocks).includes('*Done*'));
    assert.equal(result?.thread_ts, '100.1');
    // Single use. Changed 2026-12-25: a used approval's risk is unknown (it is
    // not pending), which the channel rule refuses before the store is asked.
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.deepEqual(daemon.approved, [{ id, owner: 'slack:T1:U1' }], 'not asked again');
    const last = web.updates[web.updates.length - 1];
    assert.ok(allText(last?.blocks).includes('no longer pending'));
  });

  it('denies through daemon.deny and removes the buttons', async () => {
    const { slack, daemon, web, actions } = await requestApproval();
    const id = actions.elements[1]!.value;
    await slack.handleEnvelope(clickEnvelope(ACTION_DENY, id, 'U1').envelope);
    assert.deepEqual(daemon.denied, [{ id, owner: 'slack:T1:U1' }]);
    assert.equal(daemon.approved.length, 0);
    const last = web.updates[web.updates.length - 1];
    assert.ok(allText(last?.blocks).includes('Denied by'));
    assert.ok(!allText(last?.blocks).includes(ACTION_DENY));
  });

  // Changed 2026-12-25: an expired approval's risk is unknown, which counts as
  // destructive, so the click is refused before the daemon is asked.
  it('refuses an Approve click on an expired approval without asking the daemon', async () => {
    const daemon = new FakeDaemon(0); // expires immediately
    const { slack, web } = await requestApproval(daemon);
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0] ?? 'gone';
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.equal(daemon.approved.length, 0);
    const last = web.updates[web.updates.length - 1];
    assert.ok(allText(last?.blocks).includes('no longer pending'));
  });

  it('ignores a click from another team when pinned', async () => {
    const daemon = new FakeDaemon();
    daemon.needsApproval = true;
    const { slack, web } = setup({ teamId: 'T1' }, { daemon });
    await slack.handleEnvelope(messageEnvelope({}).envelope);
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0]!;
    await slack.handleEnvelope(
      clickEnvelope(ACTION_APPROVE, id, 'U1', { user: { id: 'U1', team_id: 'T2' }, team: { id: 'T2' } }).envelope,
    );
    assert.equal(daemon.approved.length, 0);
    assert.equal(web.ephemerals.length, 0);
  });
});

describe('slack: notify, start and stop', () => {
  it('notify is a no-op without a channel', async () => {
    const { slack, web } = setup();
    assert.equal(await slack.notify('disk full'), false);
    assert.equal(web.posts.length, 0);
  });

  it('notify posts redacted, escaped text to the channel', async () => {
    const { slack, web } = setup({ notifyChannelId: 'C9' });
    const token = fakeToken('xoxb', '1111111111-2222222222-') + 'c'.repeat(24);
    assert.equal(await slack.notify(`disk <full> ${token}`), true);
    assert.equal(web.posts[0]?.channel, 'C9');
    assert.ok(web.posts[0]?.text.includes('&lt;full&gt;'));
    assert.ok(!web.posts[0]?.text.includes(token));
  });

  it('start connects the socket; stop disconnects and clears progress timers', async () => {
    const daemon = new FakeDaemon();
    let release: () => void = () => undefined;
    daemon.gate = new Promise((resolve) => {
      release = resolve;
    });
    daemon.progressLines = ['one', 'two', 'three'];
    const { slack, socket } = setup({}, { daemon });
    await slack.start();
    assert.equal(socket.started, 1);

    const work = slack.handleEnvelope(messageEnvelope({}).envelope);
    // Let the first flush land and arm the next timer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(slack.activeTimers > 0, 'a progress timer was armed before stop');
    await slack.stop();
    assert.equal(slack.activeTimers, 0);
    assert.equal(socket.disconnected, 1);
    release();
    await work;
    assert.equal(slack.activeTimers, 0);
  });

  it('does not put a token in its start-up error', async () => {
    const web = new FakeWeb();
    const secret = fakeToken('xoxb', '9999999999-8888888888-') + 'z'.repeat(24);
    web.auth.test = async () => {
      throw new Error(`invalid_auth for ${secret}`);
    };
    const slack = new SlackInterface(BASE_OPTIONS, new FakeDaemon() as unknown as SlackDaemon, {
      web,
      socket: new FakeSocket(),
    });
    await assert.rejects(slack.start(), (err: Error) => !err.message.includes(secret));
  });
});

describe('slack: through the channel registry', () => {
  async function registered(daemon: FakeDaemon, chatDestructiveApproval = false) {
    const ctx = setup({}, { daemon });
    const registry = new ChannelRegistry(daemon, { chatDestructiveApproval });
    await registry.register(new SlackChannel(ctx.slack, registry.decider));
    return { ...ctx, registry };
  }

  it('sends each command through dispatch with the Slack owner and answers in the thread', async () => {
    const daemon = new FakeDaemon();
    daemon.nextResult = completed('Filesystem 42%');
    const { slack, web } = await registered(daemon);
    await slack.handleEnvelope(messageEnvelope({ ts: '300.1' }).envelope);
    assert.deepEqual(daemon.handled, [{ text: 'check disk', owner: 'slack:T1:U1' }]);
    const shown = [...web.posts, ...web.updates].map((message) => allText(message.blocks));
    assert.ok(shown.some((text) => text.includes('Filesystem 42%')));
  });

  it('approves a write request from Slack through the registry decider', async () => {
    const daemon = new FakeDaemon();
    daemon.needsApproval = true;
    daemon.risk = 'write';
    const { slack, web } = await registered(daemon);
    await slack.handleEnvelope(messageEnvelope({ ts: '100.1' }).envelope);
    const prompt = web.posts.find((post) => allText(post.blocks).includes(ACTION_APPROVE));
    assert.ok(prompt, 'both buttons');
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0]!;
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.deepEqual(daemon.approved, [{ id, owner: 'slack:T1:U1' }]);
  });

  it('shows a destructive request with Deny only, offers it to the app, and refuses Approve', async () => {
    const daemon = new FakeDaemon();
    daemon.needsApproval = true;
    daemon.offered = [];
    const { slack, web } = await registered(daemon);
    await slack.handleEnvelope(messageEnvelope({ ts: '100.1' }).envelope);
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0]!;
    const prompt = web.posts.find((post) => allText(post.blocks).includes(ACTION_DENY));
    assert.ok(prompt);
    assert.ok(!allText(prompt.blocks).includes(ACTION_APPROVE));
    assert.deepEqual(daemon.offered, [{ approvalId: id, requestedBy: 'Slack' }]);
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.equal(daemon.approved.length, 0);
    assert.equal(daemon.store.size, 1);
  });

  it('approves a destructive request from Slack only with channels.chat_destructive_approval on', async () => {
    const daemon = new FakeDaemon();
    daemon.needsApproval = true;
    daemon.risk = 'destructive';
    const { slack, web } = await registered(daemon, true);
    await slack.handleEnvelope(messageEnvelope({ ts: '100.1' }).envelope);
    assert.ok(web.posts.some((post) => allText(post.blocks).includes(ACTION_APPROVE)));
    const id = [...(daemon.store as unknown as { pending: Map<string, unknown> }).pending.keys()][0]!;
    await slack.handleEnvelope(clickEnvelope(ACTION_APPROVE, id, 'U1').envelope);
    assert.deepEqual(daemon.approved, [{ id, owner: 'slack:T1:U1' }]);
  });
});
