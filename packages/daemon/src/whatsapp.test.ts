import * as assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { CONFIG_FILENAME, ConfigError, loadConfig, resetConfig, WhatsappConfigSchema } from './config';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import { logger } from './logger';
import { WebhookServer } from './webhook-server';
import {
  DESTRUCTIVE_WHATSAPP_NOTICE,
  WHATSAPP_PATH,
  WhatsappChannel,
  approvalButtonId,
  fallbackRisk,
  normalizeWhatsappNumber,
  parseApprovalButton,
  verifyWhatsappHandshake,
  verifyWhatsappSignature,
  whatsappApprovalPrompt,
  type WhatsappChannelOptions,
  type WhatsappCommands,
  type WhatsappFetchInit,
} from './whatsapp';

// Secrets are built at run time: no token-shaped literal sits in the source.
const APP_SECRET = 'app-' + randomBytes(16).toString('hex');
const VERIFY_TOKEN = 'verify-' + randomBytes(12).toString('hex');
const ACCESS_TOKEN = 'access-' + randomBytes(16).toString('hex');
const PHONE_ID = '1098765432';
const OWNER_NUMBER = '+15550100001';
const OTHER_ALLOWED = '+15550100002';
const STRANGER = '+15550199999';
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

function sign(raw: Buffer, secret = APP_SECRET): string {
  return 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
}

let sequence = 0;
function textMessage(from: string, text: string, timestamp = NOW_S): Record<string, unknown> {
  return { from: from.slice(1), id: 'wamid.' + ++sequence, timestamp: String(timestamp), type: 'text', text: { body: text } };
}
function buttonMessage(from: string, buttonId: string): Record<string, unknown> {
  return {
    from: from.slice(1),
    id: 'wamid.' + ++sequence,
    timestamp: String(NOW_S),
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: buttonId, title: 'x' } },
  };
}
function inbound(messages: unknown[], phoneId = PHONE_ID): Buffer {
  return Buffer.from(
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId }, messages } }] }],
    }),
  );
}

function approval(overrides: Partial<ApprovalRequiredResult> = {}): ApprovalRequiredResult {
  return {
    status: 'approval_required',
    approvalId: 'appr-' + ++sequence,
    command: 'systemctl restart web',
    description: 'restart the web service',
    isDestructive: false,
    expiresAt: NOW_MS + 60_000,
    reasons: ['matches "production"'],
    ...overrides,
  };
}

function completed(output: string): CommandResult {
  return { status: 'completed', command: 'uptime', description: 'uptime', attempts: 1, exitCode: 0, output, patches: [] };
}

interface Sent {
  url: string;
  auth: string | undefined;
  payload: Record<string, unknown>;
}

interface Harness {
  channel: WhatsappChannel;
  sent: Sent[];
  calls: { handle: Array<{ text: string; owner: string }>; approve: Array<{ id: string; owner: string }>; deny: Array<{ id: string; owner: string }> };
  post(messages: unknown[]): Promise<number>;
}

const channels: WhatsappChannel[] = [];
afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.stop();
});

async function harness(first: (text: string) => CommandResult, extra: Partial<WhatsappChannelOptions> = {}): Promise<Harness> {
  const calls: Harness['calls'] = { handle: [], approve: [], deny: [] };
  const daemon: WhatsappCommands = {
    async handleCommand(text, _p, options) {
      calls.handle.push({ text, owner: options.owner });
      return first(text);
    },
    async approve(id, _p, options) {
      calls.approve.push({ id, owner: options.owner });
      return completed('restarted');
    },
    deny(id, options) {
      calls.deny.push({ id, owner: options.owner });
      return true;
    },
  };
  const sent: Sent[] = [];
  const channel = new WhatsappChannel({
    daemon,
    phoneNumberId: PHONE_ID,
    allowedNumbers: [OWNER_NUMBER, OTHER_ALLOWED],
    token: ACCESS_TOKEN,
    appSecret: APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    now: () => NOW_MS,
    fetch: async (url: string, init: WhatsappFetchInit) => {
      sent.push({ url, auth: init.headers['Authorization'], payload: JSON.parse(init.body) as Record<string, unknown> });
      return { ok: true, status: 200 };
    },
    ...extra,
  });
  channels.push(channel);
  await channel.start();
  return {
    channel,
    sent,
    calls,
    async post(messages) {
      const raw = inbound(messages);
      const response = await channel.handleHttp({ method: 'POST', url: WHATSAPP_PATH, headers: { 'x-hub-signature-256': sign(raw) }, body: raw });
      await channel.idle();
      return response.status;
    },
  };
}

function buttonsOf(payload: Record<string, unknown>): Array<{ id: string; title: string }> {
  const interactive = payload['interactive'] as { action: { buttons: Array<{ reply: { id: string; title: string } }> } };
  return interactive.action.buttons.map((button) => button.reply);
}

function bodyText(payload: Record<string, unknown>): string {
  if (payload['type'] === 'text') return (payload['text'] as { body: string }).body;
  if (payload['type'] === 'interactive') return (payload['interactive'] as { body: { text: string } }).body.text;
  return '';
}

describe('WhatsApp signature (X-Hub-Signature-256)', () => {
  const raw = Buffer.from('{"object":"whatsapp_business_account"}');

  it('accepts the HMAC of the raw body with the app secret', () => {
    assert.equal(verifyWhatsappSignature(APP_SECRET, raw, sign(raw)), true);
    assert.equal(verifyWhatsappSignature(APP_SECRET, raw, sign(raw).toUpperCase().replace('SHA256=', 'sha256=')), true);
  });

  it('refuses a wrong, missing, malformed or other-secret signature', () => {
    assert.equal(verifyWhatsappSignature(APP_SECRET, raw, sign(raw, 'another-secret')), false);
    assert.equal(verifyWhatsappSignature(APP_SECRET, raw, undefined), false);
    assert.equal(verifyWhatsappSignature(APP_SECRET, raw, 'sha256=abc'), false);
    assert.equal(verifyWhatsappSignature(APP_SECRET, Buffer.from(raw.toString() + ' '), sign(raw)), false);
    assert.equal(verifyWhatsappSignature('', raw, sign(raw, '')), false);
  });

  it('answers 401 to an unverified POST and logs none of the body', async (t: TestContext) => {
    const logged: string[] = [];
    for (const level of ['warn', 'info', 'error', 'debug'] as const) {
      t.mock.method(logger, level, (...args: unknown[]) => {
        logged.push(JSON.stringify(args));
        return logger;
      });
    }
    const h = await harness(() => completed('x'));
    const raw = inbound([textMessage(OWNER_NUMBER, 'secret-marker-text')]);
    for (const headers of [{}, { 'x-hub-signature-256': sign(raw, 'nope') }]) {
      const response = await h.channel.handleHttp({ method: 'POST', url: WHATSAPP_PATH, headers, body: raw });
      assert.equal(response.status, 401);
    }
    await h.channel.idle();
    assert.equal(h.calls.handle.length, 0);
    assert.equal(h.sent.length, 0);
    assert.ok(logged.length > 0);
    assert.ok(logged.every((line) => !line.includes('secret-marker-text') && !line.includes(OWNER_NUMBER.slice(1))));
  });
});

describe('WhatsApp hub.challenge handshake', () => {
  const query = (mode: string, token: string, challenge: string): URLSearchParams =>
    new URLSearchParams({ 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge });

  it('echoes the challenge for subscribe with the right verify token', () => {
    assert.deepEqual(verifyWhatsappHandshake(query('subscribe', VERIFY_TOKEN, '1158201444'), VERIFY_TOKEN), { status: 200, body: '1158201444' });
  });

  it('refuses a wrong token, a wrong mode and a challenge that is not plain', () => {
    assert.equal(verifyWhatsappHandshake(query('subscribe', VERIFY_TOKEN + 'x', '1'), VERIFY_TOKEN).status, 403);
    assert.equal(verifyWhatsappHandshake(query('unsubscribe', VERIFY_TOKEN, '1'), VERIFY_TOKEN).status, 403);
    assert.equal(verifyWhatsappHandshake(query('subscribe', VERIFY_TOKEN, '<script>'), VERIFY_TOKEN).status, 403);
    assert.equal(verifyWhatsappHandshake(new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.challenge': '1' }), VERIFY_TOKEN).status, 403);
    assert.equal(verifyWhatsappHandshake(query('subscribe', '', '1'), '').status, 403);
  });

  it('works through the webhook listener as a raw route', async () => {
    const h = await harness(() => completed('x'));
    const server = new WebhookServer({ daemon: {} as never, store: { find: () => undefined }, port: 0, rawRoutes: [h.channel.route()] });
    const port = await server.start();
    try {
      const base = 'http://127.0.0.1:' + port + WHATSAPP_PATH;
      const ok = await fetch(base + '?hub.mode=subscribe&hub.verify_token=' + encodeURIComponent(VERIFY_TOKEN) + '&hub.challenge=4242');
      assert.equal(ok.status, 200);
      assert.equal(await ok.text(), '4242');
      const bad = await fetch(base + '?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=4242');
      assert.equal(bad.status, 403);
      await bad.text();
      const unsigned = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(unsigned.status, 401);
      await unsigned.text();
      const other = await fetch('http://127.0.0.1:' + port + '/elsewhere');
      assert.equal(other.status, 404);
      await other.text();
    } finally {
      await server.stop();
    }
  });
});

describe('WhatsApp numbers and commands', () => {
  it('normalizes the sender to E.164 and refuses anything else', () => {
    assert.equal(normalizeWhatsappNumber('15550100001'), '+15550100001');
    assert.equal(normalizeWhatsappNumber('+15550100001'), '+15550100001');
    assert.equal(normalizeWhatsappNumber('0123'), undefined);
    assert.equal(normalizeWhatsappNumber('+1 555 0100'), undefined);
    assert.throws(() => new WhatsappChannel({ daemon: {} as never, phoneNumberId: PHONE_ID, allowedNumbers: ['15550100001'], token: '', appSecret: '', verifyToken: '' }));
  });

  it('runs an allowed number’s text as a command under whatsapp:<number> and replies', async () => {
    const h = await harness(() => completed('up 3 days'));
    assert.equal(await h.post([textMessage(OWNER_NUMBER, 'how long has the server been up')]), 200);
    assert.deepEqual(h.calls.handle, [{ text: 'how long has the server been up', owner: 'whatsapp:' + OWNER_NUMBER }]);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.url, 'https://graph.facebook.com/v23.0/' + PHONE_ID + '/messages');
    assert.equal(h.sent[0]?.auth, 'Bearer ' + ACCESS_TOKEN);
    assert.equal(h.sent[0]?.payload['to'], OWNER_NUMBER.slice(1));
    assert.match(bodyText(h.sent[0]?.payload ?? {}), new RegExp('up 3 days'));
  });

  it('gives a number not on the allow-list no reply and runs nothing', async () => {
    const h = await harness(() => completed('x'));
    assert.equal(await h.post([textMessage(STRANGER, 'rm -rf /')]), 200);
    assert.equal(h.calls.handle.length, 0);
    assert.equal(h.sent.length, 0);
  });

  it('ignores another phone number id, a redelivered message and a stale one', async () => {
    const h = await harness(() => completed('x'));
    const raw = inbound([textMessage(OWNER_NUMBER, 'one')], '999999999');
    await h.channel.handleHttp({ method: 'POST', url: WHATSAPP_PATH, headers: { 'x-hub-signature-256': sign(raw) }, body: raw });
    const repeated = textMessage(OWNER_NUMBER, 'twice');
    await h.post([repeated]);
    await h.post([repeated]);
    await h.post([textMessage(OWNER_NUMBER, 'old', NOW_S - 3600)]);
    assert.deepEqual(h.calls.handle.map((call) => call.text), ['twice']);
  });

  it('hands commands to onCommand when a registry takes them', async () => {
    const h = await harness(() => completed('x'));
    const seen: string[] = [];
    h.channel.onCommand((command) => seen.push(command.owner + ' ' + command.text));
    await h.post([textMessage(OWNER_NUMBER, 'status')]);
    assert.deepEqual(seen, ['whatsapp:' + OWNER_NUMBER + ' status']);
    assert.equal(h.calls.handle.length, 0);
  });
});

describe('WhatsApp approvals', () => {
  it('shows Approve and Deny for a write, and Approve runs daemon.approve as whatsapp:<n>', async () => {
    const pending = approval();
    const h = await harness(() => pending);
    await h.post([textMessage(OWNER_NUMBER, 'restart web')]);
    const prompt = h.sent[0]?.payload ?? {};
    assert.equal(prompt['type'], 'interactive');
    assert.deepEqual(buttonsOf(prompt), [
      { id: 'vigyl-approve:' + pending.approvalId, title: 'Approve' },
      { id: 'vigyl-deny:' + pending.approvalId, title: 'Deny' },
    ]);
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-approve:' + pending.approvalId)]);
    assert.deepEqual(h.calls.approve, [{ id: pending.approvalId, owner: 'whatsapp:' + OWNER_NUMBER }]);
    assert.match(bodyText(h.sent[h.sent.length - 1]?.payload ?? {}), new RegExp('restarted'));
  });

  it('resolves requestApproval true on Approve and false on Deny', async () => {
    const h = await harness(() => completed('x'));
    const first = approval();
    const approved = h.channel.requestApproval({ number: OWNER_NUMBER }, first);
    await h.channel.idle();
    await h.post([buttonMessage(OWNER_NUMBER, approvalButtonId('approve', first.approvalId))]);
    assert.equal(await approved, true);
    const second = approval();
    const denied = h.channel.requestApproval({ number: OWNER_NUMBER }, second);
    await h.channel.idle();
    await h.post([buttonMessage(OWNER_NUMBER, approvalButtonId('deny', second.approvalId))]);
    assert.equal(await denied, false);
    assert.deepEqual(h.calls.deny, [{ id: second.approvalId, owner: 'whatsapp:' + OWNER_NUMBER }]);
  });

  it('shows a destructive request with Deny only and the pointer to the app', async () => {
    const pending = approval({ command: 'rm -rf build', isDestructive: true });
    const h = await harness(() => pending);
    await h.post([textMessage(OWNER_NUMBER, 'delete the build folder')]);
    const prompt = h.sent[0]?.payload ?? {};
    assert.deepEqual(buttonsOf(prompt).map((button) => button.title), ['Deny']);
    assert.ok(bodyText(prompt).includes('approve it in the Vigyl app'));
  });

  it('refuses a forged Approve for a destructive request and leaves it pending', async () => {
    const pending = approval({ command: 'rm -rf build', isDestructive: true });
    const h = await harness(() => pending);
    await h.post([textMessage(OWNER_NUMBER, 'delete the build folder')]);
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-approve:' + pending.approvalId)]);
    assert.equal(h.calls.approve.length, 0);
    assert.equal(bodyText(h.sent[h.sent.length - 1]?.payload ?? {}), DESTRUCTIVE_WHATSAPP_NOTICE);
    // Still deniable.
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-deny:' + pending.approvalId)]);
    assert.equal(h.calls.deny.length, 1);
  });

  it('treats the daemon’s destructive verdict and delete-like commands as destructive', async () => {
    assert.equal(fallbackRisk({ command: 'docker system prune -af', isDestructive: false }), 'destructive');
    assert.equal(fallbackRisk({ command: '/bin/rm notes.txt', isDestructive: false }), 'destructive');
    assert.equal(fallbackRisk({ command: 'k8s_delete_pod {}', isDestructive: false }), 'destructive');
    assert.equal(fallbackRisk({ command: 'npm run build', isDestructive: false }), 'write');
    const pending = approval({ command: 'deploy_service {}', isDestructive: false });
    const h = await harness(() => pending, { approvalRisk: () => 'destructive' });
    await h.post([textMessage(OWNER_NUMBER, 'deploy')]);
    assert.deepEqual(buttonsOf(h.sent[0]?.payload ?? {}).map((button) => button.title), ['Deny']);
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-approve:' + pending.approvalId)]);
    assert.equal(h.calls.approve.length, 0);
  });

  it('lets channels.chat_destructive_approval approve a destructive request', async () => {
    const pending = approval({ command: 'rm -rf build', isDestructive: true });
    const h = await harness(() => pending, { chatDestructiveApproval: true });
    await h.post([textMessage(OWNER_NUMBER, 'delete the build folder')]);
    assert.deepEqual(buttonsOf(h.sent[0]?.payload ?? {}).map((button) => button.title), ['Approve', 'Deny']);
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-approve:' + pending.approvalId)]);
    assert.equal(h.calls.approve.length, 1);
  });

  it('does not let another allowed number, or an approval it never showed, be approved', async () => {
    const pending = approval();
    const h = await harness(() => pending);
    await h.post([textMessage(OWNER_NUMBER, 'restart web')]);
    await h.post([buttonMessage(OTHER_ALLOWED, 'vigyl-approve:' + pending.approvalId)]);
    await h.post([buttonMessage(OWNER_NUMBER, 'vigyl-approve:never-shown')]);
    assert.equal(h.calls.approve.length, 0);
  });

  it('parses only its own button ids', () => {
    assert.deepEqual(parseApprovalButton('vigyl-approve:abc-1'), { action: 'approve', approvalId: 'abc-1' });
    assert.equal(parseApprovalButton('vigyl-approve:'), undefined);
    assert.equal(parseApprovalButton('vigyl-approve:a b'), undefined);
    assert.equal(parseApprovalButton('other:abc'), undefined);
    const prompt = whatsappApprovalPrompt(approval(), 'write', false);
    assert.equal(prompt.canApprove, true);
  });

  it('resolves false when the approval expires unanswered', async () => {
    const h = await harness(() => completed('x'), { now: () => Date.now() });
    const result = await h.channel.requestApproval({ number: OWNER_NUMBER }, approval({ expiresAt: Date.now() + 20 }));
    assert.equal(result, false);
  });
});

describe('WhatsApp alerts and the 24-hour window', () => {
  it('sends free-form text inside the window, the template outside it, nothing without one', async () => {
    const h = await harness(() => completed('x'), { alertTemplate: 'vigyl_alert', alertTemplateLanguage: 'en_US' });
    await h.post([textMessage(OWNER_NUMBER, 'hello')]);
    h.sent.length = 0;
    assert.equal(await h.channel.sendAlert('disk 95% on web-1'), 2);
    const byNumber = new Map(h.sent.map((sent) => [sent.payload['to'], sent.payload]));
    assert.equal(byNumber.get(OWNER_NUMBER.slice(1))?.['type'], 'text');
    const template = byNumber.get(OTHER_ALLOWED.slice(1));
    assert.equal(template?.['type'], 'template');
    assert.deepEqual(template?.['template'], {
      name: 'vigyl_alert',
      language: { code: 'en_US' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'disk 95% on web-1' }] }],
    });

    const bare = await harness(() => completed('x'));
    assert.equal(await bare.channel.sendAlert('cpu high'), 0);
    assert.equal(bare.sent.length, 0);
  });

  it('caps alerts per number per hour', async () => {
    const h = await harness(() => completed('x'), { alertTemplate: 'vigyl_alert', maxAlertsPerHour: 2 });
    for (let i = 0; i < 5; i++) await h.channel.sendAlert('alert ' + i);
    assert.equal(h.sent.length, 4);
  });
});

describe('whatsapp config', () => {
  const ENV = ['WHATSAPP_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'VIGYL_CONFIG', 'VIGYL_WORKSPACE', 'TELEGRAM_BOT_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VIGYL_PROVIDER'];

  function withConfig(file: Record<string, unknown>, env: Record<string, string>, run: (configPath: string) => void): void {
    const saved = new Map(ENV.map((key) => [key, process.env[key]]));
    for (const key of ENV) delete process.env[key];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-wa-'));
    const configPath = path.join(dir, CONFIG_FILENAME);
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        workspace_root: dir,
        telegram: { bot_token: '123456789:' + 'A'.repeat(35), allowed_chat_ids: [42] },
        anthropic: { api_key: 'sk-ant-' + 'x'.repeat(20) },
        ...file,
      }),
    );
    Object.assign(process.env, env);
    try {
      resetConfig();
      run(configPath);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetConfig();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('is off by default and needs its .env secrets when enabled', () => {
    assert.equal(WhatsappConfigSchema.parse({}).enabled, false);
    const enabled = { enabled: true, phone_number_id: PHONE_ID, allowed_numbers: [OWNER_NUMBER] };
    assert.equal(WhatsappConfigSchema.safeParse(enabled).success, false);
    assert.equal(WhatsappConfigSchema.safeParse({ ...enabled, token: 't', app_secret: 's', verify_token: VERIFY_TOKEN }).success, true);
    assert.equal(WhatsappConfigSchema.safeParse({ ...enabled, allowed_numbers: ['15550100001'], token: 't', app_secret: 's', verify_token: VERIFY_TOKEN }).success, false);
  });

  it('fills the secrets from .env and refuses them in the config file', () => {
    withConfig(
      { webhooks: { enabled: true }, whatsapp: { enabled: true, phone_number_id: PHONE_ID, allowed_numbers: [OWNER_NUMBER] } },
      { WHATSAPP_TOKEN: ACCESS_TOKEN, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN },
      (configPath) => {
        const config = loadConfig(configPath);
        assert.equal(config.whatsapp?.token, ACCESS_TOKEN);
        assert.equal(config.whatsapp?.app_secret, APP_SECRET);
      },
    );
    withConfig({ whatsapp: { enabled: false, app_secret: APP_SECRET } }, {}, (configPath) => {
      assert.throws(
        () => loadConfig(configPath),
        (err: unknown) => err instanceof ConfigError && err.message.includes('WHATSAPP_APP_SECRET') && !err.message.includes(APP_SECRET),
      );
    });
  });
});
