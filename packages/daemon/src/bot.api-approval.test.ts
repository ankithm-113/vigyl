import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CALLBACK_APPROVE, CALLBACK_DENY, TELEGRAM_APPROVE_IN_APP, TelegramInterface } from './bot';
import { DESTRUCTIVE_CHAT_REFUSAL } from './channels/policy';
import type { VigylConfig } from './config';
import type { ApprovalRequiredResult, CommandResult, VigylDaemon } from './daemon';

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

const approval: ApprovalRequiredResult = {
  status: 'approval_required',
  approvalId: '11111111-2222-3333-4444-555555555555',
  command: 'rm -r build',
  description: 'Delete the build folder.',
  isDestructive: true,
  expiresAt: Date.now() + 60_000,
  reasons: ['the action is destructive'],
};

function setup(allowed: number[], risk?: 'write' | 'destructive'): {
  bot: TelegramInterface;
  calls: ApiCall[];
  approvals: Array<{ id: string; owner: unknown }>;
  press: (chatId: number, data: string) => Promise<void>;
} {
  const calls: ApiCall[] = [];
  const approvals: Array<{ id: string; owner: unknown }> = [];
  const daemon = {
    onHealthAlerts: () => undefined,
    approve: async (id: string, _progress: unknown, options: { owner?: unknown }): Promise<CommandResult> => {
      approvals.push({ id, owner: options.owner });
      return { status: 'completed', command: 'rm -r build', description: 'Delete.', attempts: 1, exitCode: 0, output: 'gone', patches: [] };
    },
    deny: (id: string, options: { owner?: unknown }) => {
      approvals.push({ id: 'deny:' + id, owner: options.owner });
      return true;
    },
    // Absent (undefined) unless the test sets one: an unknown risk counts as destructive.
    ...(risk === undefined ? {} : { approvalRisk: () => risk }),
  } as unknown as VigylDaemon;
  const config = { telegram: { bot_token: '1:x', allowed_chat_ids: allowed } } as unknown as VigylConfig;
  const bot = new TelegramInterface(config, daemon);
  const inner = (bot as unknown as { bot: { api: { config: { use: (t: unknown) => void } }; botInfo: unknown; handleUpdate: (u: unknown) => Promise<void> } }).bot;
  // Every outbound Telegram call is answered here; nothing leaves the process.
  inner.api.config.use(async (_prev: unknown, method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 1, date: 0, chat: { id: payload['chat_id'], type: 'private' } } : true };
  });
  inner.botInfo = { id: 1, is_bot: true, first_name: 'vigyl', username: 'vigyl_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false };
  let update = 0;
  const press = (chatId: number, data: string): Promise<void> =>
    inner.handleUpdate({
      update_id: ++update,
      callback_query: {
        id: 'q' + update,
        from: { id: chatId, is_bot: false, first_name: 'owner' },
        chat_instance: 'c',
        data,
        message: { message_id: 1, date: 0, chat: { id: chatId, type: 'private', first_name: 'owner' } },
      },
    });
  return { bot, calls, approvals, press };
}

describe('TelegramInterface.requestApproval (REST API approvals)', () => {
  // Changed 2026-12-25 (Ankith: chats no longer approve destructive requests).
  // The approval here is `rm -r build`: Deny only, and an Approve press is refused and left pending.
  it('sends a destructive one to private allowed chats with Deny only, and refuses Approve', async () => {
    const { bot, calls, approvals, press } = setup([7, 8, -100], 'destructive');
    assert.deepEqual(bot.approverChatIds(), [7, 8]);
    void bot.requestApproval(approval, 'API key "ci" (key_AAAAAAAAAAAA)');
    const sent = calls.filter((c) => c.method === 'sendMessage');
    assert.deepEqual(sent.map((c) => c.payload['chat_id']), [7, 8], 'never the group chat');
    assert.match(String(sent[0]?.payload['text']), /Requested by API key/);
    assert.ok(String(sent[0]?.payload['text']).includes(DESTRUCTIVE_CHAT_REFUSAL));
    const markup = JSON.stringify(sent[0]?.payload['reply_markup']);
    assert.match(markup, new RegExp(CALLBACK_DENY + ':' + approval.approvalId));
    assert.doesNotMatch(markup, new RegExp(CALLBACK_APPROVE + ':'));

    // A forged Approve (the callback data is easy to guess) is refused; nothing reaches the daemon.
    await press(8, CALLBACK_APPROVE + ':' + approval.approvalId);
    assert.deepEqual(approvals, []);
    const answer = calls.find((c) => c.method === 'answerCallbackQuery');
    assert.equal(answer?.payload['text'], TELEGRAM_APPROVE_IN_APP);
    assert.ok(calls.some((c) => c.method === 'sendMessage' && String(c.payload['text']).includes(DESTRUCTIVE_CHAT_REFUSAL)));
    assert.ok(!calls.some((c) => c.method === 'editMessageReplyMarkup'), 'the Deny button stays');
  });

  it('sends a write one with both buttons, and resolves with the result when one approves', async () => {
    const { bot, calls, approvals, press } = setup([7, 8, -100], 'write');
    assert.deepEqual(bot.approverChatIds(), [7, 8]);
    const outcome = bot.requestApproval(approval, 'API key "ci" (key_AAAAAAAAAAAA)');
    const sent = calls.filter((c) => c.method === 'sendMessage');
    assert.deepEqual(sent.map((c) => c.payload['chat_id']), [7, 8], 'never the group chat');
    assert.match(String(sent[0]?.payload['text']), /Requested by API key/);
    assert.match(JSON.stringify(sent[0]?.payload['reply_markup']), new RegExp(CALLBACK_APPROVE + ':' + approval.approvalId));

    await press(8, CALLBACK_APPROVE + ':' + approval.approvalId);
    assert.deepEqual(approvals, [{ id: approval.approvalId, owner: 8 }], 'the daemon is asked with the pressing chat as owner');
    const result = await outcome;
    assert.notEqual(result, 'denied');
    assert.equal((result as CommandResult).status, 'completed');
  });

  it("resolves 'denied' when one denies", async () => {
    const { bot, press } = setup([7]);
    const outcome = bot.requestApproval(approval, 'API key "ci"');
    await press(7, CALLBACK_DENY + ':' + approval.approvalId);
    assert.equal(await outcome, 'denied');
  });
});
