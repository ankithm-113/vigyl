import { randomUUID } from 'node:crypto';
import { logger } from '../logger';
import type { WebhookRoute } from '../webhook-server';
import { googleTransport } from './google-chat-auth';
import type { ApprovalDecider } from './policy';
import { sanitizeOutput } from '../slack';
import { renderResultMarkdown } from './render';
import type { ApprovalRequest, Channel, CommandListener, Result, Target } from './types';

export const GOOGLE_CHAT_PATH = '/google-chat/messages';

export function googleChatFromEnv(decider: ApprovalDecider, env = process.env) {
  const audience = env.VIGYL_GOOGLE_CHAT_URL;
  if (!audience) return undefined;
  const sender = env.VIGYL_GOOGLE_CHAT_SENDER ?? '';
  const users = (env.VIGYL_GOOGLE_CHAT_USERS ?? '').split(',').map(x => x.trim());
  if (!/^https:\/\/[^/?#\s]+\/google-chat\/messages$/.test(audience) ||
      !/^service-\d+@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com$/.test(sender) ||
      !users.every(u => /^users\/\d+$/.test(u))) throw new Error('Invalid Google Chat URL, sender or allowlist');
  return new GoogleChatChannel(new Set(users), decider,
    googleTransport(audience, sender, env.VIGYL_GOOGLE_CHAT_CREDENTIALS ?? ''));
}

export class GoogleChatChannel implements Channel {
  readonly id = 'google-chat';
  readonly capabilities = { buttons: true, threads: false, biometric: false };
  private active = false;
  private listener?: CommandListener;
  private readonly seen = new Map<string, number>();
  private readonly pending = new Map<string, { target: Target; req: ApprovalRequest; allowed: boolean }>();

  constructor(private users: Set<string>, private decider: Pick<ApprovalDecider, 'decide' | 'assess'>,
    private transport: ReturnType<typeof googleTransport>) {}

  async start() { this.active = true; }
  async stop() { this.active = false; this.pending.clear(); }
  onCommand(cb: CommandListener) { this.listener = cb; }

  private async post(target: Target, message: object) {
    if (!this.active || !this.users.has(target.userId)) return false;
    try {
      return await this.transport.post(target.conversationId, message);
    } catch {
      return false;
    }
  }

  async sendResult(target: Target, result: Result) {
    const text = renderResultMarkdown(result, 3500).replace(/</g, '‹');
    if (!await this.post(target, { text })) logger.warn('Google Chat reply failed');
  }

  async requestApproval(target: Target, req: ApprovalRequest) {
    for (const [key, entry] of this.pending) if (entry.req.expiresAt <= Date.now()) this.pending.delete(key);
    if (this.pending.size >= 500 || req.expiresAt <= Date.now()) return false;
    const nonce = randomUUID();
    const button = (text: string) => ({ text, onClick: { action: {
      function: text.toLowerCase(), parameters: [{ key: 'nonce', value: nonce }],
    } } });
    const buttons = [button('Deny')];
    const allowed = req.chatMayApprove && req.risk === 'write' && req.command.length <= 1200 && sanitizeOutput(req.command) === req.command;
    if (allowed) buttons.unshift(button('Approve'));
    const summary = [req.risk, req.description, req.command, ...req.reasons].map(x =>
      sanitizeOutput(x).slice(0, 1200).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')).join('<br>');
    this.pending.set(nonce, { target, req, allowed });
    const ok = await this.post(target, { cardsV2: [{ cardId: nonce, card: { sections: [{ widgets: [
      { textParagraph: { text: summary + (allowed ? '' : '<br>Approve only in the Vigyl app.') } },
      { buttonList: { buttons } },
    ] }] } }] });
    if (!ok) this.pending.delete(nonce);
    return ok;
  }

  private async decide(target: Target, req: ApprovalRequest, approve: boolean) {
    const decision = await this.decider.decide({ owner: this.id + ':' + target.userId,
      approvalId: req.approvalId, capabilities: this.capabilities, channel: this.id, approve });
    if (decision.kind === 'ran') {
      await this.sendResult(target, decision.result);
      if (decision.result.status === 'busy') await this.requestApproval(target, req);
    } else {
      await this.sendResult(target, { status: 'notice', text: decision.kind === 'refused'
        ? decision.message : decision.denied ? 'Denied.' : 'No longer pending.' });
    }
  }

  readonly handleHttp: WebhookRoute = async ({ headers, body }) => {
    if (!this.active || !this.listener) return { status: 503 };
    const token = /^Bearer ([\w.-]+)$/.exec(headers.authorization ?? '')?.[1];
    if (!token || !await this.transport.authenticate(token).catch(() => false)) return { status: 401 };
    let event;
    try { event = JSON.parse(body.toString()); } catch { return { status: 400 }; }
    const userId = event?.user?.name;
    const conversationId = event?.space?.name;
    if (event?.user?.type !== 'HUMAN' || !this.users.has(userId) ||
        event.space?.spaceType !== 'DIRECT_MESSAGE' || typeof conversationId !== 'string' ||
        !/^spaces\/[\w-]+$/.test(conversationId)) return { status: 403 };
    const target = { conversationId, userId };
    const failed = () => logger.warn('Google Chat dispatch failed');
    if (event.type === 'MESSAGE') {
      const id = event.message?.name;
      const text = event.message?.argumentText ?? event.message?.text;
      if (typeof id !== 'string' || !id.startsWith(conversationId + '/messages/') ||
          typeof text !== 'string' || !text.trim() || text.length > 8000 ||
          event.message.sender?.name !== userId) return { status: 400 };
      const now = Date.now();
      for (const [key, until] of this.seen) if (until <= now) this.seen.delete(key);
      if (!this.seen.has(id)) {
        if (this.seen.size >= 4096) return { status: 429 };
        this.seen.set(id, now + 3600000);
        const listener = this.listener;
        void Promise.resolve().then(() => listener({ channel: this.id, owner: this.id + ':' + userId,
          kind: text.trim() === '/status' ? 'status' : 'run', text: text.trim(), target })).catch(failed);
      }
    } else if (event.type === 'CARD_CLICKED') {
      const action = event.common?.invokedFunction;
      const nonce = event.common?.parameters?.nonce;
      const entry = this.pending.get(nonce);
      if (!entry || entry.target.userId !== userId || entry.target.conversationId !== conversationId ||
          entry.req.expiresAt <= Date.now() || (action !== 'approve' && action !== 'deny')) return { status: 403 };
      if (action === 'approve' && (!entry.allowed || !entry.req.chatMayApprove || entry.req.risk !== 'write' ||
          this.decider.assess(entry.req.approvalId, this.capabilities).risk !== 'write')) return { status: 403 };
      this.pending.delete(nonce);
      void this.decide(target, entry.req, action === 'approve').catch(failed);
    }
    return { status: 200, body: {} };
  };
}
