/**
 * Plain markdown rendering for chat channels (Discord, Teams).
 *
 * Output is untrusted: it is sanitized the way Slack's is (ANSI and control
 * bytes stripped, secrets redacted, bidi overrides removed), truncated from
 * the front (errors come last), and put in a fenced block whose backtick runs
 * are broken so it cannot close its own fence. Prose fields (descriptions,
 * reasons) are flattened to one line with markdown characters neutralised.
 */
import { explainStopReason } from '../bot';
import { neutraliseFences, sanitizeOutput, tailTruncate } from '../slack';
import type { ApprovalRequest, Result } from './types';

const NL = String.fromCharCode(10);
const BACKTICK = String.fromCharCode(96);
const FENCE = BACKTICK + BACKTICK + BACKTICK;
const ELLIPSIS = String.fromCharCode(0x2026);
const DASH = String.fromCharCode(0x2014);
const BULLET = String.fromCharCode(0x2022);

/** Characters that start markdown in Discord or Teams prose. */
const MARKDOWN_SPECIALS = new Set(['*', '_', '~', '|', '>', '<', '[', ']', '(', ')', '#', '@', BACKTICK, String.fromCharCode(92)]);

/** One line of untrusted text for prose: sanitized, single-line, capped, markdown neutralised. */
export function plainInline(raw: string, max = 300): string {
  const flat = sanitizeOutput(raw).split(NL).join(' ').split(String.fromCharCode(9)).join(' ').trim();
  const capped = flat.length <= max ? flat : flat.slice(0, max) + ELLIPSIS;
  let out = '';
  for (const ch of capped) out += MARKDOWN_SPECIALS.has(ch) ? ' ' : ch;
  return out.split('  ').join(' ');
}

/** A fenced block of sanitized, fence-proof text, at most `budget` characters with the fences. */
export function fenced(raw: string, budget: number): string {
  const clean = sanitizeOutput(raw).trim();
  if (clean === '') return '';
  const inner = Math.max(64, budget - (FENCE.length * 2 + 2));
  let keep = inner;
  for (;;) {
    const body = neutraliseFences(tailTruncate(clean, keep));
    if (body.length <= inner || keep <= 32) return FENCE + NL + body.slice(-inner) + NL + FENCE;
    keep = Math.max(32, keep - (body.length - inner) - 1);
  }
}

/** A command result (or notice) as markdown, at most about `max` characters. */
export function renderResultMarkdown(result: Result, max: number): string {
  const outputBudget = Math.max(200, max - 500);
  const lines: string[] = [];
  switch (result.status) {
    case 'notice':
      return plainInline(result.text, max);
    case 'completed':
    case 'failed': {
      const done = result.status === 'completed';
      lines.push((done ? 'Done ' : 'Failed ') + DASH + ' ' + plainInline(result.description, 200));
      lines.push('Exit code ' + result.exitCode + ', ' + result.attempts + ' attempt(s)' + (done && result.attempts > 1 ? ', fixed by self-heal' : ''));
      if (!done) lines.push(plainInline(explainStopReason(result.reason), 200));
      if (!done && result.message !== undefined && result.message.trim() !== '') lines.push(fenced(result.message, 400));
      if (result.patches.length > 0) lines.push('Patched: ' + plainInline(result.patches.map((p) => p.proposedPath).join(', '), 200));
      lines.push('Command:', fenced(result.command, 300));
      const output = fenced(result.output, outputBudget);
      if (output !== '') lines.push(output);
      break;
    }
    case 'approval_required':
      lines.push('Needs approval ' + DASH + ' ' + plainInline(result.description, 200));
      break;
    case 'rejected':
      lines.push('Refused', fenced(result.reason, 600));
      if (result.command !== undefined && result.command.trim() !== '') lines.push('Command:', fenced(result.command, 300));
      break;
    case 'limit_reached':
      lines.push(plainInline(result.message, 400));
      break;
    case 'busy':
      lines.push('Busy ' + DASH + ' ' + plainInline(result.reason, 300));
      break;
    case 'error':
      lines.push('Something went wrong', fenced(result.reason, 600));
      break;
    case 'tool_result': {
      lines.push((result.isError ? 'Service error ' : 'Service answer ') + DASH + ' ' + plainInline(result.description, 200));
      const body = fenced(result.text, outputBudget);
      if (body !== '') lines.push(body);
      break;
    }
  }
  const text = lines.filter((line) => line !== '').join(NL);
  return text.length <= max ? text : text.slice(0, max - 20) + NL + ELLIPSIS + ' [truncated]';
}

/** The text of an approval prompt (the channel adds its own buttons). */
export function renderApprovalMarkdown(req: ApprovalRequest, now: number = Date.now()): string {
  const secondsLeft = Math.max(0, Math.round((req.expiresAt - now) / 1000));
  const lines = [
    'This needs approval (' + req.risk + ') ' + DASH + ' ' + plainInline(req.description, 200),
    'Command:',
    fenced(req.command, 700),
    'Why:',
    ...req.reasons.slice(0, 8).map((reason) => BULLET + ' ' + plainInline(reason, 200)),
    'Expires in ' + secondsLeft + ' s. Only the person who asked can decide.',
  ];
  if (!req.chatMayApprove) lines.push('This chat can only deny it: approve it in the Vigyl app.');
  return lines.join(NL);
}
