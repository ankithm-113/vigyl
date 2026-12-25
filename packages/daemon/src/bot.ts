/**
 * Telegram interface (grammY).
 *
 * This file is deliberately thin. All state — pending approvals, expiry,
 * ownership — lives in daemon.ts; the bot renders CommandResults and turns
 * button presses back into daemon calls. It switches on `result.status` and
 * never inspects message text to decide what happened, which is what the build
 * guide did (`result.includes('requires your approval')`).
 *
 * Three things the guide gets wrong and this file fixes:
 *
 *   1. parse_mode "Markdown" on arbitrary command output. Telegram rejects the
 *      whole message on an unbalanced backtick or underscore, so a build log
 *      containing one would silently fail to send. We use HTML, where exactly
 *      three characters need escaping and we control all of them.
 *   2. No length handling. Telegram caps a message at 4096 characters; a build
 *      log blows past that and the send fails.
 *   3. An edit per progress line. Telegram rate-limits edits to roughly one per
 *      second per chat, and the guide edits on every callback — which earns a
 *      429 partway through a noisy build and loses the rest of the updates.
 *
 * Month 14: Telegram is a Channel (channels/telegram.ts). Registered in the
 * daemon's ChannelRegistry, every request goes through its dispatch, which
 * adds the owner's paired app devices as delegates. Approvals follow the
 * channel rule (channels/policy.ts): a chat has no biometric check, so it may
 * approve `write` requests only. A destructive one (or one whose risk is
 * unknown) shows Deny only and "approve it in the Vigyl app", is pushed to the
 * app, and an Approve press for it is refused and left pending. The one way
 * back is channels.chat_destructive_approval (default false).
 */
import { Bot, GrammyError, HttpError, InlineKeyboard, InputFile } from 'grammy';
import type { Context } from 'grammy';
import { logger } from './logger';
import type { HealthAlert, HealthMetrics } from './health';
import type { HistoryEntry } from './history';
import type { AnalysisOutcome, ApprovalRequiredResult, CommandResult, DaemonStats, DaemonStatus } from './daemon';
import type { McpTool } from './mcp-guy';
import { INVESTIGATE_USAGE } from './investigate-command';
import type { VigylDaemon } from './daemon';
import type { StopReason } from './self-heal';
import type { VigylConfig } from './config';
import type { RunbookSuggestion } from './runbook-service';
import { RUNBOOK_ID_PATTERN } from './runbooks';
import { ApprovalDecider, DESTRUCTIVE_CHAT_REFUSAL, NOT_PENDING_CHAT_REFUSAL } from './channels/policy';
import type { ApprovalRequest, ChannelCapabilities, CommandListener, Result, Target } from './channels/types';
import type { ApprovalOwner } from './hitl';

/** Telegram has buttons and no biometric check: it may approve `write` requests only. */
export const TELEGRAM_CAPABILITIES: ChannelCapabilities = { buttons: true, threads: false, biometric: false };

/** The answer to an Approve press this chat may not give. */
export const TELEGRAM_APPROVE_IN_APP = 'Approve it in the Vigyl app.';
import { formatConfidence } from './confidence';

/** Telegram's hard limit on a message body. */
export const TELEGRAM_MAX_MESSAGE = 4096;
/** Leaves room for our own framing around truncated output. */
const OUTPUT_BUDGET = 3_000;
/** Telegram tolerates about one edit per second per chat. */
const EDIT_INTERVAL_MS = 1_200;
/** Progress lines kept on screen at once. */
const PROGRESS_WINDOW = 8;
/** Cells in the activity bar shown above streamed output. */
export const PROGRESS_BAR_CELLS = 10;
/**
 * A build's duration is unknown, so the bar cannot show a percentage without
 * inventing one. It shows motion plus elapsed time instead: a filled block
 * sweeping a fixed-width track, which is what tells someone on a phone that
 * the thing is still alive.
 */
const BAR_FILLED = String.fromCharCode(0x25b0); // ▰
const BAR_EMPTY = String.fromCharCode(0x25b1); // ▱

export const CALLBACK_APPROVE = 'approve';
export const CALLBACK_DENY = 'deny';
export const CALLBACK_LOG = 'log';
/** Month 13: a runbook suggestion's buttons. They send /runbook run as the person who pressed them. */
export const CALLBACK_RUNBOOK_RUN = 'rbrun';
export const CALLBACK_RUNBOOK_DRY = 'rbdry';

/** Above this, a log is sent as a file rather than squeezed into a message. */
export const LOG_AS_FILE_THRESHOLD = 3_000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

/** Escape for Telegram's HTML parse mode. Exactly these three, nothing else. */
export function escapeHtml(text: string): string {
  return text.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
}

/**
 * Trim output to fit, keeping the END.
 *
 * Errors are reported last. Truncating the tail would throw away the only part
 * of a build log anyone wants to read.
 */
export function truncateOutput(output: string, budget: number = OUTPUT_BUDGET): string {
  const trimmed = output.trim();
  if (trimmed.length <= budget) return trimmed;
  const kept = trimmed.slice(-budget);
  const dropped = trimmed.length - kept.length;
  return `… [${dropped} earlier characters omitted] …\n${kept}`;
}

/** Final guard so a message can never exceed Telegram's limit. */
export function clampMessage(text: string): string {
  if (text.length <= TELEGRAM_MAX_MESSAGE) return text;
  return `${text.slice(0, TELEGRAM_MAX_MESSAGE - 20)}\n… [truncated]`;
}

/** Undo our own markup for the plain-text fallback. */
export function stripHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .split('&lt;')
    .join('<')
    .split('&gt;')
    .join('>')
    .split('&amp;')
    .join('&');
}

function codeBlock(text: string): string {
  return `<pre>${escapeHtml(text)}</pre>`;
}

export function isAuthorized(chatId: number | undefined, allowed: readonly number[]): boolean {
  if (chatId === undefined) return false;
  return allowed.includes(chatId);
}

export interface RenderedMessage {
  text: string;
  keyboard?: InlineKeyboard;
}

/** `3d 14h`, `2h 5m`, `47s`. */
export function formatUptime(ms: number): string {
  if (ms < 1000) return '0s';
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * `/mcp` — which services are connected and what they can be asked.
 *
 * Marks the tools that need approval, because the honest answer to "what can
 * this thing do" includes "and these ones will ask you first".
 */
export function renderMcp(servers: readonly string[], tools: readonly McpTool[]): string {
  const nl = String.fromCharCode(10);
  if (servers.length === 0) {
    return [
      '🔌 <b>No services connected</b>',
      '',
      'Add them under <code>mcp_servers</code> in vigyl.config.json',
      'to ask about Firebase, GitHub or your database from here.',
    ].join(nl);
  }

  const lines = [`🔌 <b>${servers.length} service(s) connected</b>`, ''];

  for (const server of servers) {
    const owned = tools.filter((tool) => tool.serverId === server);
    lines.push(`<b>${escapeHtml(server)}</b> — ${owned.length} tool(s)`);
    for (const tool of owned) {
      const gate = tool.readOnly ? '' : ' 🔒';
      lines.push(`  <code>${escapeHtml(tool.name)}</code>${gate}`);
    }
    lines.push('');
  }

  if (tools.some((tool) => !tool.readOnly)) {
    lines.push('🔒 asks for your approval before it runs.');
  }
  return lines.join(nl).trimEnd();
}

/** `/stats` — what this process has done since it started. */
export function renderStats(stats: DaemonStats, status: DaemonStatus): string {
  const nl = String.fromCharCode(10);
  const lines = [
    '📊 <b>Vigyl stats</b>',
    `Uptime: ${formatUptime(stats.uptimeMs)}`,
    `Commands: ${stats.commandsRun}`,
  ];

  if (stats.selfHealAttempts > 0) {
    lines.push(
      `Self-heals: ${stats.selfHealAttempts} (${stats.selfHealSucceeded} succeeded)`,
    );
  }

  if (stats.approvalsRequested > 0) {
    lines.push(
      `Approvals: ${stats.approvalsRequested} asked · ` +
        `${stats.approvalsGranted} granted · ${stats.approvalsDenied} denied`,
    );
  }

  if (stats.toolCalls > 0) {
    const perServer = Object.entries(stats.toolsByServer)
      .map(([server, count]) => `${escapeHtml(server)}: ${count}`)
      .join(' · ');
    const failures = stats.toolErrors > 0 ? ` (${stats.toolErrors} failed)` : '';
    lines.push(`Service calls: ${stats.toolCalls}${failures}`);
    if (perServer !== '') lines.push(`  ${perServer}`);
  } else if (status.mcpServers.length > 0) {
    lines.push('Service calls: none yet');
  }

  if (status.pendingApprovals > 0) {
    lines.push(`${status.pendingApprovals} approval(s) waiting.`);
  }

  // Counters live in this process, so a restart resets them. Said once rather
  // than leaving someone to wonder why the number went backwards.
  lines.push('');
  lines.push('<i>Counted since the daemon last started.</i>');
  return lines.join(nl);
}

/** " (confidence 0.80)" after a patch line, when the model scored it. */
function patchConfidence(patch: { confidence?: number }): string {
  return patch.confidence === undefined ? '' : ` <i>(confidence ${patch.confidence.toFixed(2)})</i>`;
}

/** Turn a CommandResult into what the user sees. Pure; no Telegram calls. */
export function renderResult(result: CommandResult): RenderedMessage {
  switch (result.status) {
    case 'completed': {
      const lines = [`✅ <b>Done</b> — ${escapeHtml(result.description)}`];
      if (result.attempts > 1) {
        lines.push(`<i>Succeeded on attempt ${result.attempts} after self-healing.</i>`);
      }
      for (const patch of result.patches) {
        lines.push(`✍ Patched <code>${escapeHtml(patch.proposedPath)}</code> — ${escapeHtml(patch.explanation)}${patchConfidence(patch)}`);
      }
      if (result.confidence !== undefined) lines.push(`<i>Confidence ${escapeHtml(formatConfidence(result.confidence))}</i>`);
      lines.push(...undoLine(result.undo));
      const output = truncateOutput(result.output);
      if (output !== '') lines.push(codeBlock(output));
      return {
        text: clampMessage(lines.join(String.fromCharCode(10))),
        ...logKeyboard(result.commandId, result.output, output),
      };
    }

    case 'failed': {
      const lines = [`❌ <b>Failed</b> — ${escapeHtml(result.description)}`];
      lines.push(`Exit code ${result.exitCode} after ${result.attempts} attempt(s).`);
      lines.push(`<i>${escapeHtml(explainStopReason(result.reason))}</i>`);
      if (result.message !== undefined) lines.push(codeBlock(truncateOutput(result.message, 400)));
      for (const patch of result.patches) {
        lines.push(
          `✍ Patched <code>${escapeHtml(patch.proposedPath)}</code> (backup kept) — ${escapeHtml(patch.explanation)}`,
        );
      }
      lines.push(...undoLine(result.undo));
      const output = truncateOutput(result.output, 1_500);
      if (output !== '') lines.push(codeBlock(output));
      return {
        text: clampMessage(lines.join(String.fromCharCode(10))),
        ...logKeyboard(result.commandId, result.output, output),
      };
    }

    case 'approval_required': {
      const secondsLeft = Math.max(0, Math.round((result.expiresAt - Date.now()) / 1000));
      const lines = [
        '⚠️ <b>This needs your approval</b>',
        '',
        escapeHtml(result.description),
        `<code>${escapeHtml(result.command)}</code>`,
        '',
        'Why:',
        ...result.reasons.map((reason) => `• ${escapeHtml(reason)}`),
        // Shown for information only: a high score never removes an approval.
        ...(result.confidence === undefined ? [] : ['', `Confidence: ${escapeHtml(formatConfidence(result.confidence))}`]),
        ...(result.secondOpinion === undefined || result.secondOpinion.status !== 'ok' ? [] : ['Second opinion: no concerns found (you still decide).']),
        '',
        `<i>Expires in ${secondsLeft}s.</i>`,
      ];
      const keyboard = new InlineKeyboard()
        .text('✅ Approve', `${CALLBACK_APPROVE}:${result.approvalId}`)
        .text('❌ Deny', `${CALLBACK_DENY}:${result.approvalId}`);
      return { text: clampMessage(lines.join('\n')), keyboard };
    }

    case 'rejected':
      return {
        text: clampMessage(
          `⛔ <b>Refused</b>\n${codeBlock(result.reason)}` +
            (result.command === undefined ? '' : `\nCommand: <code>${escapeHtml(result.command)}</code>`),
        ),
      };

    case 'limit_reached':
      // The message contains a literal <key>; escape it for the HTML sender.
      return { text: clampMessage(escapeHtml(result.message)) };

    case 'busy':
      return { text: `⏳ <b>Busy</b>\n${escapeHtml(result.reason)}` };

    case 'error':
      return { text: clampMessage(`⚠️ <b>Something went wrong</b>\n${codeBlock(result.reason)}`) };

    case 'tool_result': {
      // The text came from an external service and the MCP server already
      // fenced it as data. Shown in a code block, which also stops Telegram
      // interpreting any markup inside it.
      const mark = result.isError ? '⚠️' : '🔗';
      const lines = [`${mark} <b>${escapeHtml(result.description)}</b>`, ...undoLine(result.undo)];
      const body = truncateOutput(result.text);
      if (body !== '') lines.push(codeBlock(body));
      return { text: clampMessage(lines.join(String.fromCharCode(10))) };
    }
  }
}

/** Part 3 feature 158: "Undo last action" with its honest label. */
function undoLine(undo: { checkpointId: string; label: string; level: string } | undefined): string[] {
  if (undo === undefined) return [];
  if (undo.level === 'none') return [`<i>Undo: ${escapeHtml(undo.label)}.</i>`];
  return [`↩ Undo last action: ${escapeHtml(undo.label)}. Send <code>/undo ${escapeHtml(undo.checkpointId)}</code> (it asks first).`];
}

/**
 * A "view full log" button, but only when it would show something new.
 *
 * Offering it on output that was already shown in full is a dead end for the
 * user — they press it and get the same text back.
 */
function logKeyboard(
  commandId: string | undefined,
  full: string,
  shown: string,
): { keyboard?: InlineKeyboard } {
  if (commandId === undefined) return {};
  if (full.trim().length <= shown.length) return {};
  return {
    keyboard: new InlineKeyboard().text('📄 View full log', `${CALLBACK_LOG}:${commandId}`),
  };
}

/** Render a health alert push. Pure; no Telegram calls. */
export function renderHealthAlert(alerts: readonly HealthAlert[]): string {
  const lines = ['🚨 <b>Health alert</b>', ''];
  for (const alert of alerts) lines.push(`• ${escapeHtml(alert.message)}`);
  lines.push('', '<i>/monitor off to stop these.</i>');
  return clampMessage(lines.join(String.fromCharCode(10)));
}

/** Render the current readings for /monitor status. */
export function renderHealthSnapshot(
  metrics: HealthMetrics,
  alerts: readonly HealthAlert[],
  subscribed: boolean,
): string {
  const disk = metrics.diskPercent === undefined ? 'unavailable' : `${metrics.diskPercent}%`;
  const lines = [
    '<b>System health</b>',
    '',
    `CPU:    ${metrics.cpuPercent}%`,
    `Memory: ${metrics.memoryPercent}%`,
    `Disk:   ${escapeHtml(disk)}`,
    '',
    alerts.length === 0
      ? '✅ Everything within thresholds.'
      : `⚠️ ${alerts.length} threshold(s) breached.`,
    subscribed ? 'Alerts are ON for this chat.' : 'Alerts are OFF for this chat.',
  ];
  return clampMessage(lines.join(String.fromCharCode(10)));
}

/** Status glyphs for the history list. */
const STATUS_ICON: Readonly<Record<string, string>> = {
  completed: '✅',
  failed: '❌',
  rejected: '⛔',
  approval_required: '⚠️',
  busy: '⏳',
  error: '⚠️',
};

/** Render a chat's command history. Pure; no Telegram calls. */
export function renderHistory(entries: readonly HistoryEntry[]): string {
  if (entries.length === 0) {
    return 'No commands yet in this chat.';
  }

  const lines = ['<b>Recent commands</b>', ''];
  for (const entry of entries) {
    const icon = STATUS_ICON[entry.status] ?? '•';
    const when = new Date(entry.at).toISOString().replace('T', ' ').slice(0, 16);
    lines.push(`${icon} <i>${escapeHtml(when)}</i> — ${escapeHtml(entry.userMessage)}`);
    if (entry.command !== undefined) {
      lines.push(`   <code>${escapeHtml(entry.command)}</code>`);
    }
    if (entry.commandId !== undefined) {
      lines.push(`   log: <code>${escapeHtml(entry.commandId)}</code>`);
    }
  }
  lines.push('', '/repeat runs the last one again. /logs &lt;id&gt; shows full output.');
  return clampMessage(lines.join(String.fromCharCode(10)));
}

/** A /analyze reply: the plain-text analysis, escaped, or why it was refused. */
export function renderAnalysisOutcome(outcome: AnalysisOutcome): string {
  if (outcome.status === 'analysis') return clampMessage(escapeHtml(outcome.text));
  return clampMessage('⛔ ' + escapeHtml(outcome.message));
}

/** Plain-English gloss for a StopReason, so the user knows what to do next. */
export function explainStopReason(reason: StopReason): string {
  switch (reason) {
    case 'not_auto_fixable':
      return 'This kind of failure cannot be fixed by editing a file — it needs you.';
    case 'no_patch_offered':
      return 'The model was not confident enough to propose a fix.';
    case 'rate_limited':
      return 'The LLM provider rate-limited us before a fix could be generated. Try again shortly.';
    case 'patch_rejected':
      return 'A proposed fix targeted a file outside the workspace and was blocked.';
    case 'patch_write_failed':
      return 'The fix could not be written to disk.';
    case 'repeated_failure':
      return 'The same error came back unchanged after a patch, so I stopped.';
    case 'retries_exhausted':
      return 'I tried every retry available and it still failed.';
    case 'disabled':
      return 'Self-healing is turned off in your config.';
    case 'sandbox_unavailable':
      return 'The sandbox could not run, so no fix was tried on your files. See docs/SANDBOX.md.';
    case 'guard_blocked':
      return 'The guard blocked the proposed fix (it would have written a secret). Nothing was written.';
    case 'limit_reached':
      return 'A task limit (model calls, tokens, time or cost) was reached, so I stopped. See docs/LIMITS.md.';
    default:
      return String(reason);
  }
}

/** Split a callback_data payload. Returns undefined when it is not ours. */
export function parseCallbackData(
  data: string | undefined,
): { action: 'approve' | 'deny' | 'log' | 'runbook' | 'runbook-dry'; approvalId: string } | undefined {
  if (data === undefined) return undefined;
  const separator = data.indexOf(':');
  if (separator < 0) return undefined;
  const action = data.slice(0, separator);
  const approvalId = data.slice(separator + 1);
  if (approvalId === '') return undefined;
  if (action === CALLBACK_APPROVE) return { action: 'approve', approvalId };
  if (action === CALLBACK_DENY) return { action: 'deny', approvalId };
  if (action === CALLBACK_LOG) return { action: 'log', approvalId };
  // The id is checked here as well as by the runbook command, so a forged button cannot smuggle text.
  if (action === CALLBACK_RUNBOOK_RUN && RUNBOOK_ID_PATTERN.test(approvalId)) return { action: 'runbook', approvalId };
  if (action === CALLBACK_RUNBOOK_DRY && RUNBOOK_ID_PATTERN.test(approvalId)) return { action: 'runbook-dry', approvalId };
  return undefined;
}

/**
 * An approval prompt. When this chat may approve it, renderResult's prompt
 * with Approve and Deny. When it may not (destructive, policy.ts), the same
 * prompt led by the reason, with Deny only. Pure.
 */
export function renderApprovalPrompt(result: ApprovalRequiredResult, chatMayApprove: boolean): RenderedMessage {
  const rendered = renderResult(result);
  if (chatMayApprove) return rendered;
  const nl = String.fromCharCode(10);
  return {
    text: clampMessage('🔒 <b>' + escapeHtml(DESTRUCTIVE_CHAT_REFUSAL) + '</b>' + nl + nl + rendered.text),
    keyboard: new InlineKeyboard().text('❌ Deny', `${CALLBACK_DENY}:${result.approvalId}`),
  };
}

/** What a Telegram Target's context holds: the update to reply to. */
interface TelegramTargetContext {
  ctx: Context;
}

function contextOf(target: Target): Context | undefined {
  const value = target.context as Partial<TelegramTargetContext> | undefined;
  return value?.ctx;
}

/** One message for the runbooks an alert batch matched, with Run and Dry run buttons. Pure. */
export function renderRunbookSuggestion(suggestions: readonly RunbookSuggestion[]): RenderedMessage {
  const lines = ['📘 <b>A runbook matches this alert</b>', ''];
  const keyboard = new InlineKeyboard();
  for (const suggestion of suggestions) {
    lines.push('• <code>' + escapeHtml(suggestion.id) + '</code>: ' + escapeHtml(suggestion.title));
    lines.push('  <i>' + escapeHtml(suggestion.alertTitle) + ' matched "' + escapeHtml(suggestion.trigger) + '"</i>');
    keyboard
      .text('▶ Run ' + suggestion.id, CALLBACK_RUNBOOK_RUN + ':' + suggestion.id)
      .text('Dry run', CALLBACK_RUNBOOK_DRY + ':' + suggestion.id)
      .row();
  }
  lines.push('', 'Nothing runs until you press Run, and every write step asks again.');
  return { text: clampMessage(lines.join(String.fromCharCode(10))), keyboard };
}

// ---------------------------------------------------------------------------
// Flood control
// ---------------------------------------------------------------------------

/** How hard to try when Telegram pushes back. */
export interface RetryPolicy {
  maxAttempts: number;
  /** Never sleep longer than this for a single retry. */
  maxWaitMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 4, maxWaitMs: 30_000 };

/** Shape of the raw Telegram response a transformer sees. */
export interface RawTelegramResponse {
  ok: boolean;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

/**
 * Decide whether to retry a Telegram call, and how long to wait.
 *
 * 429 is flood control and Telegram tells us exactly how long to wait in
 * parameters.retry_after — honour it rather than guessing, because guessing
 * short gets the bot rate-limited harder. 5xx is Telegram being unwell, so
 * back off exponentially. Everything else (400 bad request, 401 bad token,
 * 403 blocked by the user) is our fault or permanent, and retrying it just
 * wastes time and hides the real error.
 *
 * Pure, so the policy can be tested without a network.
 */
export function retryDecision(
  response: RawTelegramResponse,
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): { retry: boolean; waitMs: number } {
  const noRetry = { retry: false, waitMs: 0 };
  if (response.ok) return noRetry;
  if (attempt >= policy.maxAttempts) return noRetry;

  const code = response.error_code;

  if (code === 429) {
    const retryAfter = response.parameters?.retry_after;
    const waitMs = (typeof retryAfter === "number" && retryAfter > 0 ? retryAfter : 1) * 1000;
    // A retry_after longer than we are willing to wait means giving up is
    // more honest than sleeping for a minute inside a command handler.
    if (waitMs > policy.maxWaitMs) return noRetry;
    return { retry: true, waitMs };
  }

  if (code !== undefined && code >= 500 && code < 600) {
    const backoff = Math.min(500 * 2 ** (attempt - 1), policy.maxWaitMs);
    return { retry: true, waitMs: backoff };
  }

  return noRetry;
}

type ApiCall = (method: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>;

/**
 * grammY API transformer applying the policy above.
 *
 * Registered on bot.api so every outbound call is covered — including the
 * progress-message edits, which are the ones most likely to trip flood
 * control during a noisy build.
 */
export function createFloodControl(policy: RetryPolicy = DEFAULT_RETRY_POLICY) {
  return async (prev: ApiCall, method: string, payload: unknown, signal?: AbortSignal) => {
    for (let attempt = 1; ; attempt++) {
      const response = (await prev(method, payload, signal)) as RawTelegramResponse;
      const decision = retryDecision(response, attempt, policy);
      if (!decision.retry) return response;

      logger.warn("Telegram pushed back; retrying", {
        method,
        attempt,
        errorCode: response.error_code,
        waitMs: decision.waitMs,
      });
      await new Promise((resolve) => setTimeout(resolve, decision.waitMs));
    }
  };
}
// ---------------------------------------------------------------------------
// Live progress
// ---------------------------------------------------------------------------

/**
 * Streams progress into a single message, edited in place and throttled.
 *
 * Telegram rate-limits edits per chat. Rather than edit on every line (and get
 * a 429 partway through a noisy build), lines are buffered and flushed on a
 * timer; the newest state always wins, so a dropped intermediate frame costs
 * nothing.
 */
/** `▰▱▱▱▱▱▱▱▱▱ 0:07` — position sweeps with each frame. */
export function progressBar(frame: number, elapsedMs: number, cells = PROGRESS_BAR_CELLS): string {
  const position = ((frame % cells) + cells) % cells;
  let track = '';
  for (let cell = 0; cell < cells; cell++) track += cell === position ? BAR_FILLED : BAR_EMPTY;

  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const stamp = `${minutes}:${String(seconds).padStart(2, '0')}`;
  return `${track} ${stamp}`;
}

class ProgressPresenter {
  private readonly ctx: Context;
  private readonly lines: string[] = [];
  private readonly startedAt = Date.now();
  private frame = 0;
  private messageId: number | undefined;
  private lastEditAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private sending = false;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /** Safe to call from a synchronous progress callback; never throws. */
  push(line: string): void {
    this.lines.push(line);
    const since = Date.now() - this.lastEditAt;
    if (since >= EDIT_INTERVAL_MS) {
      void this.flush();
      return;
    }
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, EDIT_INTERVAL_MS - since);
    }
  }

  private currentText(): string {
    const bar = progressBar(this.frame, Date.now() - this.startedAt);
    const body = codeBlock(this.lines.slice(-PROGRESS_WINDOW).join('\n'));
    return clampMessage(`${bar}${String.fromCharCode(10)}${body}`);
  }

  private async flush(): Promise<void> {
    if (this.sending || this.lines.length === 0) return;
    this.sending = true;
    this.lastEditAt = Date.now();
    this.frame++;

    try {
      const text = this.currentText();
      if (this.messageId === undefined) {
        const sent = await this.ctx.reply(text, { parse_mode: 'HTML' });
        this.messageId = sent.message_id;
      } else {
        await this.ctx.api.editMessageText(this.ctx.chat!.id, this.messageId, text, {
          parse_mode: 'HTML',
        });
      }
    } catch (err) {
      // "message is not modified" and rate limits are both non-fatal; the
      // final result message is sent separately regardless.
      logger.debug('Progress update skipped', {
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.sending = false;
      this.heartbeat();
    }
  }

  /**
   * Keep the bar moving while a step produces no output.
   *
   * `npm ci` can go quiet for a minute; without this the message freezes and
   * looks hung even though the command is fine.
   */
  private heartbeat(): void {
    if (this.timer !== undefined || this.lines.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, EDIT_INTERVAL_MS * 4);
  }

  /** Stop the timer. The result message is sent by the caller. */
  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

export class TelegramInterface {
  private readonly bot: Bot;
  private readonly daemon: VigylDaemon;
  private readonly allowedChatIds: readonly number[];
  /** Approvals sent here for an API key, waiting for a button press. */
  private readonly forwarded = new Map<string, { resolve: (outcome: CommandResult | 'denied') => void; expiresAt: number }>();
  /** Who may approve what from this chat (channels/policy.ts). The registry's, once registered. */
  private decider: ApprovalDecider;
  /** The registry's dispatch (TelegramChannel). Unset: requests go straight to the daemon. */
  private listener: CommandListener | undefined;
  private polling = false;
  /** Set by stop(): a retry scheduled before shutdown must not start polling again. */
  private halted = false;

  /**
   * Built only when Telegram is on (telegramEnabled): with no bot token the
   * daemon runs without this class at all (channels/telegram-setup.ts).
   *
   * @param onPollingStopped invoked when long polling ends unexpectedly. What
   *   happens next is the caller's rule (telegram-setup.ts): exit when Telegram
   *   is the only interface, retry with backoff when the app can reach the daemon.
   * @param onPollingStarted invoked each time polling is up, a retry included.
   */
  constructor(
    config: VigylConfig,
    daemon: VigylDaemon,
    private readonly onPollingStopped?: (reason: string) => void,
    private readonly onPollingStarted?: () => void,
  ) {
    this.bot = new Bot(config.telegram.bot_token);
    // Every outbound call retries on 429/5xx, progress edits included.
    this.bot.api.config.use(createFloodControl() as never);
    this.daemon = daemon;
    this.allowedChatIds = config.telegram.allowed_chat_ids;
    // A stand-in daemon without approvalRisk counts every approval as destructive.
    this.decider = new ApprovalDecider(
      {
        approve: (approvalId, onProgress, options) => daemon.approve(approvalId, onProgress, options),
        deny: (approvalId, options) => daemon.deny(approvalId, options),
        approvalRisk: (approvalId) => (typeof daemon.approvalRisk === 'function' ? daemon.approvalRisk(approvalId) : undefined),
      },
      { chatDestructiveApproval: config.channels?.chat_destructive_approval === true },
    );

    this.warnAboutGroupChats();
    this.installAuth();
    this.installCommands();
    this.installMonitorCommand();
    this.installHealthAlerts();
    this.installHistoryCommands();
    this.installLogsCommand();
    this.installAnalyzeCommand();
    this.installInvestigateCommand();
    this.installAgentCommand();
    this.installK8sCommand();
    this.installCiCommand();
    this.installGrantCommands();
    this.installDevWorkflowCommands();
    this.installRunbookCommand();
    this.installIncidentCommands();
    this.installSmartCommands();
    this.installBuiltinHealthCommands();
    this.installAutomationCommands();
    this.installApprovalButtons();
    this.installNaturalLanguage();
    this.installErrorHandler();
  }

  /**
   * A negative chat id is a group or channel. Allowing one grants every member
   * of that group the ability to run commands on the server — which is a very
   * different decision from allowing one person, and is easy to make by
   * accident when copying an id out of a group chat.
   */
  private warnAboutGroupChats(): void {
    const groups = this.allowedChatIds.filter((id) => id < 0);
    if (groups.length > 0) {
      logger.warn(
        'Group chats are authorized — EVERY member can control this server',
        { groupChatIds: groups },
      );
    }
  }

  /**
   * Authorization. Registered before every other handler, so nothing runs for
   * an unknown chat. Applies to button presses as well as messages: a callback
   * query is an update like any other, and an inline keyboard's callback_data
   * is trivially replayable by anyone who learns the approval id.
   */
  private installAuth(): void {
    this.bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id;

      if (!isAuthorized(chatId, this.allowedChatIds)) {
        logger.warn('Unauthorized Telegram update rejected', {
          chatId,
          from: ctx.from?.id,
          username: ctx.from?.username,
          updateType: ctx.callbackQuery !== undefined ? 'callback_query' : 'message',
        });
        if (chatId !== undefined) {
          await ctx
            .reply(
              `⛔ Not authorized.\n\nThis chat's ID is <code>${chatId}</code>.\n` +
                `Add it to <code>telegram.allowed_chat_ids</code> in vigyl.config.json and restart.`,
              { parse_mode: 'HTML' },
            )
            .catch(() => undefined);
        }
        return; // do not call next()
      }

      await next();
    });
  }

  private installCommands(): void {
    this.bot.command('start', async (ctx) => {
      await ctx.reply(WELCOME, { parse_mode: 'HTML' });
    });

    this.bot.command('help', async (ctx) => {
      await ctx.reply(HELP, { parse_mode: 'HTML' });
    });

    this.bot.command('mcp', async (ctx) => {
      await ctx.reply(renderMcp(this.daemon.mcpServers, this.daemon.mcpTools), {
        parse_mode: 'HTML',
      });
    });

    this.bot.command('stats', async (ctx) => {
      await ctx.reply(renderStats(this.daemon.stats, this.daemon.status), {
        parse_mode: 'HTML',
      });
    });

    this.bot.command('status', async (ctx) => {
      const status = this.daemon.status;
      const lines = [
        status.running ? '✅ <b>Vigyl is running</b>' : '⛔ <b>Vigyl is stopped</b>',
        `Workspace: <code>${escapeHtml(status.workspaceRoot)}</code>`,
        `Model: <code>${escapeHtml(status.model)}</code>`,
        `Version: ${escapeHtml(status.version)}`,
        status.busy ? 'Currently running a command.' : 'Idle.',
      ];
      if (status.pendingApprovals > 0) {
        lines.push(`${status.pendingApprovals} approval(s) waiting.`);
      }
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
    });
  }

  private installMonitorCommand(): void {
    this.bot.command('monitor', async (ctx) => {
      const argument = ctx.match.trim().toLowerCase();
      const chatId = ctx.chat.id;

      if (argument === 'on') {
        const added = this.daemon.enableMonitoring(chatId);
        await ctx.reply(
          added
            ? '🔔 Health alerts are ON for this chat.'
            : '🔔 Health alerts were already on for this chat.',
        );
        return;
      }

      if (argument === 'off') {
        const removed = this.daemon.disableMonitoring(chatId);
        await ctx.reply(
          removed ? '🔕 Health alerts are OFF for this chat.' : '🔕 They were not on.',
        );
        return;
      }

      if (argument === '' || argument === 'status') {
        const { metrics, alerts } = await this.daemon.healthSnapshot();
        await ctx.reply(renderHealthSnapshot(metrics, alerts, this.daemon.isMonitoring(chatId)), {
          parse_mode: 'HTML',
        });
        return;
      }

      await ctx.reply('Usage: /monitor on | off | status');
    });
  }

  /**
   * Deliver alerts to the chats that opted in.
   *
   * Fire-and-forget per chat: one blocked or deleted chat must not stop the
   * others from being told the disk is full.
   */
  private installHealthAlerts(): void {
    this.daemon.onHealthAlerts((chatIds, alerts) => {
      const text = renderHealthAlert(alerts);
      for (const chatId of chatIds) {
        this.bot.api.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch((err: unknown) => {
          logger.warn('Could not deliver a health alert', {
            chatId,
            reason: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });
  }

  private installHistoryCommands(): void {
    this.bot.command('history', async (ctx) => {
      const entries = this.daemon.commandHistory(ctx.chat.id, 10);
      await ctx.reply(renderHistory(entries), { parse_mode: 'HTML' });
    });

    this.bot.command('repeat', async (ctx) => {
      const owner = ctx.chat.id;
      const entry = this.daemon.repeatable(owner);

      if (entry === undefined) {
        await ctx.reply('Nothing to repeat in this chat yet.');
        return;
      }

      // Show what is about to happen before it happens — /repeat on a
      // half-remembered command is otherwise a small act of faith.
      await ctx.reply(`🔁 Repeating: <i>${escapeHtml(entry.userMessage)}</i>`, {
        parse_mode: 'HTML',
      });

      // daemon.repeat re-enters handleCommand with the original message; through the registry, the same text.
      await this.runCommand(ctx, entry.userMessage, (onProgress) => this.daemon.repeat(owner, onProgress, { owner }));
    });
  }

  /**
   * /analyze <path or service> (Month 7). Behind installAuth like every other
   * handler, so a chat that is not allowed never gets here. The daemon limits
   * paths to the workspace and analyze.paths and runs nothing it suggests.
   */
  private installAnalyzeCommand(): void {
    this.bot.command('analyze', async (ctx) => {
      const argument = ctx.match.trim();
      if (argument === '') {
        await ctx.reply('Usage: /analyze <file path or service name>');
        return;
      }
      await ctx.reply('🔎 Reading the logs...').catch(() => undefined);
      try {
        const outcome = await this.daemon.analyze(argument, { owner: ctx.chat.id });
        await ctx.reply(renderAnalysisOutcome(outcome), { parse_mode: 'HTML' });
      } catch (err) {
        await this.reportUnexpected(ctx, err);
      }
    });
  }

  /**
   * /investigate <title or alert id> [--service x] (Month 13). Behind
   * installAuth like every other handler; only read tools and allow-listed
   * read commands run, and nothing it finds is acted on.
   */
  private installInvestigateCommand(): void {
    this.bot.command('investigate', async (ctx) => {
      const argument = ctx.match.trim();
      if (argument === '') {
        await ctx.reply(escapeHtml(INVESTIGATE_USAGE), { parse_mode: 'HTML' });
        return;
      }
      await ctx.reply('🔎 Investigating (read-only)...').catch(() => undefined);
      try {
        const outcome = await this.daemon.investigate(argument, { owner: ctx.chat.id });
        await ctx.reply(clampMessage(escapeHtml(outcome.status === 'investigation' ? outcome.text : '⛔ ' + outcome.message)), { parse_mode: 'HTML' });
      } catch (err) {
        await this.reportUnexpected(ctx, err);
      }
    });
  }

  /**
   * /agent <name> <request> (Month 9). Telegram hands slash commands to their
   * own handlers, so this passes the text to handleCommand, which routes it
   * exactly as it does for the app, Slack and the dashboard terminal.
   */
  private installAgentCommand(): void {
    this.bot.command('agent', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runCommand(ctx, `/agent ${ctx.match.trim()}`);
    });
  }

  /** /k8s heal <namespace> [deployment] (Month 11): routed through handleCommand like /agent. */
  private installK8sCommand(): void {
    this.bot.command('k8s', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runCommand(ctx, `/k8s ${ctx.match.trim()}`);
    });
  }

  /**
   * /previews, /freeze, /canary and /deps (part 2, dev-workflow.ts): the same
   * handleCommand route as /grant. A destructive approval they make (a preview
   * teardown, the final canary promote) is refused here and goes to the app.
   */
  private installDevWorkflowCommands(): void {
    for (const name of ['previews', 'freeze', 'canary', 'deps', 'rollout', 'llmapps'] as const) {
      this.bot.command(name, async (ctx) => {
        await ctx.replyWithChatAction('typing').catch(() => undefined);
        await this.runCommand(ctx, ('/' + name + ' ' + ctx.match.trim()).trim());
      });
    }
  }

  /** /grant and /grants (Month 15, grants.ts): the same handleCommand route as /agent. */
  private installGrantCommands(): void {
    for (const name of ['grant', 'grants'] as const) {
      this.bot.command(name, async (ctx) => {
        await this.runCommand(ctx, ('/' + name + ' ' + ctx.match.trim()).trim());
      });
    }
  }

  /** /ci heal <provider> <id> (Month 12): the same handleCommand route as /agent. */
  private installCiCommand(): void {
    this.bot.command('ci', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runCommand(ctx, `/ci ${ctx.match.trim()}`);
    });
  }

  /**
   * /runbook run <id> [--dry-run] and /runbook list (Month 13). Passed to
   * handleCommand like /agent, so every channel takes the same path; and the
   * suggestions an alert produces, sent with Run buttons.
   */
  private installRunbookCommand(): void {
    this.bot.command('runbook', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runRunbookText(ctx, `/runbook ${ctx.match.trim()}`);
    });
    // Optional: a daemon stand-in without suggestions still gets the command.
    if (typeof this.daemon.onRunbookSuggestions !== 'function') return;
    this.daemon.onRunbookSuggestions((chatIds, suggestions) => {
      const message = renderRunbookSuggestion(suggestions);
      for (const chatId of chatIds) {
        this.bot.api
          .sendMessage(chatId, message.text, { parse_mode: 'HTML', ...(message.keyboard ? { reply_markup: message.keyboard } : {}) })
          .catch((err: unknown) => {
            logger.warn('Could not deliver a runbook suggestion', { chatId, reason: err instanceof Error ? err.message : String(err) });
          });
      }
    });
  }

  /**
   * Month 16: /schedule, /schedules and /workflow, passed to handleCommand
   * like /runbook. A /schedule comes back as an approval (the one-tap
   * confirmation). Schedule and workflow reports go to the creator's chat,
   * or to the private chats when there is no chat creator.
   */
  private installAutomationCommands(): void {
    this.bot.command('schedule', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runRunbookText(ctx, `/schedule ${ctx.match.trim()}`);
    });
    this.bot.command('schedules', async (ctx) => {
      await this.runRunbookText(ctx, '/schedules');
    });
    this.bot.command('workflow', async (ctx) => {
      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runRunbookText(ctx, `/workflow ${ctx.match.trim()}`);
    });
    if (typeof this.daemon.onAutomationReport !== 'function') return;
    this.daemon.onAutomationReport((notice) => {
      const owner = notice.owner;
      const chats = typeof owner === 'number' && this.allowedChatIds.includes(owner) ? [owner] : this.approverChatIds();
      const text = clampMessage('⏰ <b>' + escapeHtml(notice.title) + '</b>' + String.fromCharCode(10) + codeBlock(notice.text));
      for (const chatId of chats) {
        this.bot.api.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch((err: unknown) => {
          logger.warn('Could not deliver a schedule or workflow report', { chatId, reason: err instanceof Error ? err.message : String(err) });
        });
      }
    });
  }

  private async runRunbookText(ctx: Context, text: string): Promise<void> {
    await this.runCommand(ctx, text);
  }

  /**
   * One request from this chat. Registered (TelegramChannel), it goes to the
   * registry's dispatch and is answered through deliver/deliverApproval; it
   * is awaited, so updates are still handled one at a time. Otherwise (a bot
   * built on its own, as in tests) straight to the daemon, as before.
   */
  private async runCommand(
    ctx: Context,
    text: string,
    direct?: (onProgress: (line: string) => void) => Promise<CommandResult>,
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    const presenter = new ProgressPresenter(ctx);
    try {
      const listener = this.listener;
      if (listener !== undefined && chatId !== undefined) {
        const context: TelegramTargetContext = { ctx };
        await listener({
          channel: 'telegram',
          owner: chatId,
          kind: 'run',
          text,
          target: { conversationId: String(chatId), userId: String(ctx.from?.id ?? chatId), context },
          onProgress: (line) => presenter.push(line),
        });
        return;
      }
      const result =
        direct !== undefined
          ? await direct((line) => presenter.push(line))
          : await this.daemon.handleCommand(text, (line) => presenter.push(line), chatId === undefined ? {} : { owner: chatId });
      await this.send(ctx, result);
    } catch (err) {
      await this.reportUnexpected(ctx, err);
    } finally {
      presenter.dispose();
    }
  }

  /**
   * /incident ... and /seen_before (Month 13; Telegram commands cannot hold a
   * dash). Handed to handleCommand, which answers them without the shell path,
   * as it does for the app and Slack.
   */
  private installIncidentCommands(): void {
    for (const name of ['incident', 'seen_before'] as const) {
      this.bot.command(name, async (ctx) => {
        try {
          const result = await this.daemon.handleCommand(`/${name} ${ctx.match.trim()}`, () => undefined, { owner: ctx.chat.id });
          await this.send(ctx, result);
        } catch (err) {
          await this.reportUnexpected(ctx, err);
        }
      });
    }
  }

  /**
   * Part 2 (features 61, 64, 65): /memory, /remember, /forget, /dryrun and
   * /explain. Handed to handleCommand like the incident commands, so the app
   * and Slack get the same answers.
   */
  private installSmartCommands(): void {
    for (const name of ['memory', 'remember', 'forget', 'dryrun', 'explain', 'note', 'notes', 'impact_of'] as const) {
      this.bot.command(name, async (ctx) => {
        const presenter = new ProgressPresenter(ctx);
        try {
          const result = await this.daemon.handleCommand(`/${name} ${ctx.match.trim()}`, (line) => presenter.push(line), { owner: ctx.chat.id });
          await this.send(ctx, result);
        } catch (err) {
          await this.reportUnexpected(ctx, err);
        } finally {
          presenter.dispose();
        }
      });
    }
  }

  /**
   * Part 2 (features 73-78): /health, /uptime, /ports, /servicemap and
   * /forecast, passed to handleCommand like /incident. Read-only; /ports stop
   * only files a destructive command for approval.
   */
  private installBuiltinHealthCommands(): void {
    // Part 2 (97-100): /bans, /ban and /drift go the same way; a ban or restore is only proposed.
    for (const name of ['health', 'uptime', 'ports', 'servicemap', 'forecast', 'bans', 'ban', 'drift'] as const) {
      this.bot.command(name, async (ctx) => {
        await ctx.replyWithChatAction('typing').catch(() => undefined);
        try {
          const result = await this.daemon.handleCommand(('/' + name + ' ' + ctx.match.trim()).trim(), () => undefined, { owner: ctx.chat.id });
          await this.send(ctx, result);
        } catch (err) {
          await this.reportUnexpected(ctx, err);
        }
      });
    }
  }

  private installLogsCommand(): void {
    this.bot.command('logs', async (ctx) => {
      const argument = ctx.match.trim();
      const owner = ctx.chat.id;

      // Part 2: "/logs search <question>" is the natural-language log search, not a stored log id.
      if (argument === 'search' || argument.startsWith('search ')) {
        await ctx.replyWithChatAction('typing').catch(() => undefined);
        try {
          const result = await this.daemon.handleCommand('/logs ' + argument, () => undefined, { owner });
          await this.send(ctx, result);
        } catch (err) {
          await this.reportUnexpected(ctx, err);
        }
        return;
      }

      // No id means "the last thing I ran", which is what people mean.
      const commandId = argument === '' ? this.daemon.lastCommandId(owner) : argument;

      if (commandId === undefined) {
        await ctx.reply('No commands with saved output in this chat yet.');
        return;
      }
      await this.deliverLog(ctx, commandId);
    });
  }

  /**
   * Send a stored log, as a message when small and a file when not.
   *
   * The id is user input either way — typed after /logs, or lifted from a
   * button's callback_data. The daemon validates it before it becomes a path,
   * and an unknown id is reported the same as a malformed one so probing
   * teaches nothing.
   */
  private async deliverLog(ctx: Context, commandId: string): Promise<void> {
    const stored = this.daemon.readLog(commandId);

    if (stored === undefined) {
      await ctx.reply('That log is not available — it may have been pruned, or the ID is wrong.');
      return;
    }

    if (stored.text.length <= LOG_AS_FILE_THRESHOLD) {
      await ctx.reply(codeBlock(stored.text), { parse_mode: 'HTML' }).catch(async () => {
        await ctx.reply(stored.text).catch(() => undefined);
      });
      return;
    }

    try {
      // A file keeps the whole thing intact instead of paginating a build log
      // across a dozen messages.
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(stored.text, 'utf-8'), `vigyl-${commandId}.log`),
        { caption: `Full output (${Math.ceil(stored.bytes / 1024)} KB)` },
      );
    } catch (err) {
      logger.warn('Could not send the log as a document; falling back to text', {
        reason: err instanceof Error ? err.message : String(err),
      });
      await ctx
        .reply(codeBlock(truncateOutput(stored.text, 3_500)), { parse_mode: 'HTML' })
        .catch(() => undefined);
    }
  }

  private installApprovalButtons(): void {
    this.bot.on('callback_query:data', async (ctx) => {
      const parsed = parseCallbackData(ctx.callbackQuery.data);
      if (parsed === undefined) {
        await ctx.answerCallbackQuery({ text: 'Unrecognized button.' });
        return;
      }

      const owner = ctx.chat?.id;

      if (parsed.action === 'log') {
        await ctx.answerCallbackQuery({ text: 'Fetching the full log...' });
        await this.deliverLog(ctx, parsed.approvalId);
        return;
      }

      if (parsed.action === 'runbook' || parsed.action === 'runbook-dry') {
        const dry = parsed.action === 'runbook-dry';
        await ctx.answerCallbackQuery({ text: dry ? 'Dry run, nothing is run.' : 'Starting the runbook.' });
        await this.runRunbookText(ctx, '/runbook run ' + parsed.approvalId + (dry ? ' --dry-run' : ''));
        return;
      }

      if (parsed.action === 'deny') {
        const existed = this.daemon.deny(parsed.approvalId, { owner });
        if (existed) this.settleForwarded(parsed.approvalId, 'denied');
        await ctx.answerCallbackQuery({ text: existed ? 'Cancelled.' : 'Already handled.' });
        await this.clearKeyboard(ctx);
        await ctx.reply(existed ? '❌ Cancelled — nothing was run.' : '❌ That approval is no longer pending.');
        return;
      }

      // The channel rule, before anything else: a destructive (or unknown)
      // request cannot be approved from a chat. The approval is left pending,
      // buttons and all, for Deny here or Approve in the app.
      const verdict = owner === undefined ? undefined : this.decider.assess(parsed.approvalId, TELEGRAM_CAPABILITIES);
      if (verdict !== undefined && !verdict.allowed && !verdict.pending) {
        // Expired or used: nothing to approve here or in the app.
        await ctx.answerCallbackQuery({ text: 'Already handled.' });
        await this.clearKeyboard(ctx);
        await ctx.reply('⚠️ ' + NOT_PENDING_CHAT_REFUSAL);
        return;
      }
      if (owner === undefined || verdict === undefined || !verdict.allowed) {
        logger.warn('Telegram approval of a destructive request refused', { approvalId: parsed.approvalId });
        await ctx.answerCallbackQuery({ text: TELEGRAM_APPROVE_IN_APP });
        await ctx.reply('🔒 ' + DESTRUCTIVE_CHAT_REFUSAL);
        return;
      }

      // Acknowledge immediately: Telegram shows a spinner until we answer, and
      // the command may take minutes.
      await ctx.answerCallbackQuery({ text: 'Approved — running now.' });
      await this.clearKeyboard(ctx);

      const presenter = new ProgressPresenter(ctx);
      try {
        const decision = await this.decider.decide({
          approvalId: parsed.approvalId,
          owner,
          approve: true,
          capabilities: TELEGRAM_CAPABILITIES,
          channel: 'telegram',
          onProgress: (line) => presenter.push(line),
        });
        if (decision.kind !== 'ran') {
          // Its risk changed between the check above and now: still refused, still pending.
          await ctx.reply('🔒 ' + DESTRUCTIVE_CHAT_REFUSAL);
          return;
        }
        const result = decision.result;
        // A refusal (expired, someone else's) leaves the forwarded request waiting.
        if (result.status !== 'rejected' && result.status !== 'busy') this.settleForwarded(parsed.approvalId, result);
        await this.send(ctx, result);
      } catch (err) {
        await this.reportUnexpected(ctx, err);
      } finally {
        presenter.dispose();
      }
    });
  }

  private installNaturalLanguage(): void {
    this.bot.on('message:text', async (ctx) => {
      const text = ctx.message.text.trim();
      if (text === '' || text.startsWith('/')) return; // commands handled above

      await ctx.replyWithChatAction('typing').catch(() => undefined);
      await this.runCommand(ctx, text);
    });
  }

  private installErrorHandler(): void {
    this.bot.catch((err) => {
      const inner = err.error;
      if (inner instanceof GrammyError) {
        logger.error('Telegram API rejected a request', {
          description: inner.description,
          method: inner.method,
        });
      } else if (inner instanceof HttpError) {
        logger.error('Could not reach Telegram', { reason: String(inner) });
      } else {
        logger.error('Unhandled bot error', {
          reason: inner instanceof Error ? inner.message : String(inner),
        });
      }
    });
  }

  /**
   * Send a result, falling back to plain text if Telegram rejects the HTML.
   *
   * The escaping is careful, but command output is arbitrary and Telegram's
   * HTML parser is stricter than it looks. Losing the entire result of a
   * ten-minute deploy because one byte upset the parser is not an acceptable
   * failure mode, so a rejected message is re-sent unformatted.
   */
  private async send(ctx: Context, result: CommandResult, chatMayApprove?: boolean): Promise<boolean> {
    return this.sendVia((text, other) => ctx.reply(text, other), result, chatMayApprove);
  }

  /** send(), to any reply function. True when the result reached the chat. */
  private async sendVia(
    reply: (text: string, other: Record<string, unknown>) => Promise<unknown>,
    result: CommandResult,
    chatMayApprove?: boolean,
  ): Promise<boolean> {
    const rendered =
      result.status === 'approval_required'
        ? renderApprovalPrompt(result, chatMayApprove ?? this.decider.assess(result.approvalId, TELEGRAM_CAPABILITIES).allowed)
        : renderResult(result);
    const markup = rendered.keyboard === undefined ? {} : { reply_markup: rendered.keyboard };

    try {
      await reply(rendered.text, { parse_mode: 'HTML', ...markup });
      return true;
    } catch (err) {
      logger.warn('Formatted reply rejected; retrying as plain text', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await reply(stripHtml(rendered.text), markup);
      return true;
    } catch (err) {
      // Nothing further to try; the result is in the log either way.
      logger.error('Could not deliver the result to Telegram', {
        status: result.status,
        reason: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** Where a Target's reply goes: the update it came from, or an allowed chat by id. */
  private replyFor(target: Target): ((text: string, other: Record<string, unknown>) => Promise<unknown>) | undefined {
    const ctx = contextOf(target);
    if (ctx !== undefined) return (text, other) => ctx.reply(text, other);
    const chatId = Number(target.conversationId);
    if (!Number.isInteger(chatId) || !this.allowedChatIds.includes(chatId)) return undefined;
    return (text, other) => this.bot.api.sendMessage(chatId, text, other);
  }

  // ---------------------------------------------------------------------------
  // The Channel side (channels/telegram.ts)
  // ---------------------------------------------------------------------------

  /** Requests go to this listener (the registry's dispatch) instead of straight to the daemon. */
  setCommandListener(listener: CommandListener): void {
    this.listener = listener;
  }

  /** Use the registry's decider, so Telegram and the other chats read one switch. */
  useDecider(decider: ApprovalDecider): void {
    this.decider = decider;
  }

  /** A result for a Target (Channel.sendResult). */
  async deliver(target: Target, result: Result): Promise<void> {
    const reply = this.replyFor(target);
    if (reply === undefined) return;
    if (result.status === 'notice') {
      await reply(escapeHtml(result.text), { parse_mode: 'HTML' }).catch((err: unknown) => {
        logger.warn('Could not deliver a notice to Telegram', { reason: err instanceof Error ? err.message : String(err) });
      });
      return;
    }
    await this.sendVia(reply, result);
  }

  /** An approval prompt for a Target (Channel.requestApproval), drawn as the registry assessed it. */
  async deliverApproval(target: Target, request: ApprovalRequest): Promise<boolean> {
    const reply = this.replyFor(target);
    if (reply === undefined) return false;
    const { risk: _risk, chatMayApprove, ...result } = request;
    return this.sendVia(reply, result, chatMayApprove);
  }

  /** Remove the buttons so an approval cannot be pressed twice. */
  private async clearKeyboard(ctx: Context): Promise<void> {
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
  }

  private async reportUnexpected(ctx: Context, err: unknown): Promise<void> {
    const reason = err instanceof Error ? err.message : String(err);
    logger.error('Command handling threw', { reason });
    await ctx
      .reply(`⚠️ <b>Something went wrong</b>\n${codeBlock(reason)}`, { parse_mode: 'HTML' })
      .catch(() => undefined);
  }

  /**
   * Send an approval asked for by something with no chat of its own (a REST
   * API key, Month 9) to every authorized private chat, with the usual
   * Approve / Deny buttons. The approval must already name those chats as
   * delegates, or pressing a button is refused as someone else's. Resolves
   * with the result when one of them approves, or 'denied'; an approval left
   * to expire never resolves and is dropped from the map at the next call.
   */
  requestApproval(result: ApprovalRequiredResult, requestedBy: string): Promise<CommandResult | 'denied'> {
    const now = Date.now();
    for (const [id, entry] of this.forwarded) if (entry.expiresAt <= now) this.forwarded.delete(id);
    // Deny only when this chat may not approve it; it then waits for the app (run.ts pushes it there).
    const rendered = renderApprovalPrompt(result, this.mayApprove(result.approvalId));
    const text = clampMessage('🔑 <b>Requested by ' + escapeHtml(requestedBy) + '</b>' + String.fromCharCode(10) + rendered.text);
    const markup = rendered.keyboard === undefined ? {} : { reply_markup: rendered.keyboard };
    for (const chatId of this.approverChatIds()) {
      this.bot.api.sendMessage(chatId, text, { parse_mode: 'HTML', ...markup }).catch((err: unknown) => {
        logger.warn('Could not deliver an API approval request', {
          chatId,
          reason: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return new Promise((resolve) => {
      this.forwarded.set(result.approvalId, { resolve, expiresAt: result.expiresAt });
    });
  }

  /** May this chat approve the pending approval (channels/policy.ts)? */
  mayApprove(approvalId: string): boolean {
    return this.decider.assess(approvalId, TELEGRAM_CAPABILITIES).allowed;
  }

  /** Private chats only: a group member is not the machine owner. */
  approverChatIds(): number[] {
    return this.allowedChatIds.filter((id) => id > 0);
  }

  private settleForwarded(approvalId: string, outcome: CommandResult | 'denied'): void {
    const entry = this.forwarded.get(approvalId);
    if (entry === undefined) return;
    this.forwarded.delete(approvalId);
    entry.resolve(outcome);
  }

  /** Begin long polling. Resolves once polling has started. */
  async start(): Promise<void> {
    // Idempotent: run.ts starts it through the registry, and a second grammY start would throw.
    if (this.polling) return;
    this.polling = true;
    logger.info('Telegram bot starting', { authorizedChats: this.allowedChatIds.length });
    // start() only resolves when the bot STOPS, so it must not be awaited.
    // It must still be caught: an invalid token rejects here, and an
    // unhandled rejection would take the whole daemon down with a stack
    // trace instead of a diagnosis.
    this.bot
      .start({
        onStart: (me) => {
          logger.info('Telegram bot ready', { username: me.username });
          this.onPollingStarted?.();
        },
      })
      .catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        // Not polling any more: a retry's start() must not return early.
        this.polling = false;
        // Do NOT claim the daemon carries on here. Nothing else holds the
        // event loop open, so the process would exit seconds later anyway —
        // silently, leaving a pid file pointing at nothing and 'vigyl start'
        // cheerfully launching a second copy on top of it.
        logger.error('Telegram polling stopped — the bot is unreachable', {
          reason,
          hint: reason.includes('401')
            ? 'The bot token is wrong or has been revoked. Run vigyl init.'
            : 'Check network access to api.telegram.org.',
        });
        this.onPollingStopped?.(reason);
      });
  }

  /**
   * Start polling again after it stopped unexpectedly (telegram-setup.ts
   * retries with backoff). A no-op once stop() has run, so a retry that
   * fires during shutdown cannot bring the bot back.
   */
  async restartPolling(): Promise<void> {
    if (this.halted) return;
    await this.start();
  }

  async stop(): Promise<void> {
    this.halted = true;
    if (!this.polling) return;
    this.polling = false;
    await this.bot.stop();
    logger.info('Telegram bot stopped');
  }
}

const WELCOME = `🌑 <b>Vigyl is ready</b>

Your infrastructure, in your pocket.

Send a command in plain English:
• "check if the server is healthy"
• "show me the last 50 lines of the app log"
• "run the test suite"
• "deploy to staging"

/mcp — connected services and what they can answer
/stats — what this daemon has done since it started
/status — daemon status
/help — command reference`;

const HELP = `<b>Vigyl command reference</b>

<b>Health</b>
• Is the server healthy?
• Check disk usage

<b>Logs</b>
• Show the last 100 lines of the app log
• Any errors in the last 10 minutes?

<b>Build &amp; deploy</b>
• Run the test suite
• Deploy to staging
• Deploy to production <i>(needs approval)</i>

<b>Services</b>
• Restart the API service
• Is Redis running?

<b>Files</b>
• Show me the .env file <i>(needs approval)</i>
• Create a file called notes.txt <i>(needs approval)</i>

/monitor on|off|status — health alerts
/history — recent commands
/repeat — run the last one again
/logs — full output of your last command
/logs &lt;id&gt; — a specific command
/logs search &lt;question&gt; — find log lines, e.g. 500 errors from checkout in the last hour
/health — CPU, memory, disk, load, network, top processes
/uptime — response times, up % and certificates of monitored services
/ports — what listens on which port (/ports stop &lt;pid&gt; asks first)
/servicemap — systemd services, containers and ports, linked
/forecast — when disk, memory or connections will run out
/bans — addresses Vigyl has banned; /ban &lt;ip&gt; proposes one (approve in the app)
/drift — ports, firewall and config files against what was approved (/drift restore &lt;id&gt; asks first)
/analyze &lt;file or service&gt; — what is wrong in a log (commands it suggests are not run)
/investigate &lt;incident or alert id&gt; — likely root causes, checked with read-only tools
/agent &lt;name&gt; &lt;request&gt; — ask one of your custom agents (vigyl agent list)
/k8s heal &lt;namespace&gt; [deployment] — run a Kubernetes playbook (changes ask first)
/ci heal &lt;github|gitlab&gt; &lt;run or job id&gt; — read a failed CI job and propose a fix (asks first)
/runbook run &lt;id&gt; [--dry-run] — walk a runbook; write steps ask first (/runbook list)
/incident help — open, update and list incidents
/seen_before &lt;what you see&gt; — similar past incidents
/schedule &lt;when&gt; &lt;what&gt; — run a request on a schedule, after you confirm it (/schedules, /schedule delete &lt;id&gt;)
/workflow run &lt;name&gt; [--dry-run] — run a workflow; write steps ask first (/workflow list)
/dryrun &lt;request&gt; — show what would run, its risk and what it touches; nothing runs
/explain &lt;command&gt; — what a command does, with a risk rating from Vigyl's own checks
/memory — what Vigyl remembers about this server (/remember &lt;fact&gt;, /forget &lt;id&gt;)

Anything that changes something shows Approve / Deny buttons.
Anything destructive can only be denied here: approve it in the Vigyl app.
If a build fails, I will try to fix it and run it again.`;
