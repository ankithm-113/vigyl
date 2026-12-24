/**
 * How a command looks in the sidebar, a notification and the output panel.
 * approval_required is shown as waiting for a person, with no way to approve
 * from here: the extension holds an API key, and an API key cannot approve.
 */
import type { CommandView, StatusView } from './api-client';
import { redact } from './secret';

export const WAITING_TEXT = 'Waiting for a person: approve on your phone or Telegram';
export const CANNOT_APPROVE = 'VS Code cannot approve it: an API key never can.';

export type CommandState = 'waiting' | 'running' | 'ok' | 'failed' | 'stopped';

export interface CommandLook {
  state: CommandState;
  label: string;
  description: string;
  tooltip: string;
  icon: string;
}

const NL = String.fromCharCode(10);

/** One line, control bytes removed, capped. Text from the daemon is data. */
export function line(value: unknown, limit = 200): string {
  let out = '';
  for (const char of String(value ?? '')) {
    const code = char.charCodeAt(0);
    out += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
  }
  out = out.replace(new RegExp(' +', 'g'), ' ').trim();
  return out.length > limit ? out.slice(0, limit - 1) + '…' : out;
}

export function stateOf(view: CommandView): CommandState {
  switch (view.status) {
    case 'approval_required':
      return 'waiting';
    case 'running':
      return 'running';
    case 'completed':
      return 'ok';
    case 'tool_result':
      return view.success === false ? 'failed' : 'ok';
    case 'denied':
    case 'expired':
    case 'rejected':
    case 'limit_reached':
    case 'busy':
      return 'stopped';
    default:
      return 'failed';
  }
}

const ICONS: Record<CommandState, string> = {
  waiting: 'person',
  running: 'sync',
  ok: 'pass',
  failed: 'error',
  stopped: 'circle-slash',
};

export function describeCommand(view: CommandView): CommandLook {
  const state = stateOf(view);
  const label = line(view.request ?? view.command ?? view.id, 80) || view.id;
  let description: string;
  switch (state) {
    case 'waiting':
      description = WAITING_TEXT;
      break;
    case 'running':
      description = 'running';
      break;
    default:
      description = line(view.status, 40) + (view.exitCode === undefined ? '' : ' (exit ' + view.exitCode + ')');
  }
  const tooltip = [
    label,
    view.command === undefined ? '' : 'Ran: ' + line(view.command),
    view.approval?.command === undefined ? '' : 'Waiting on: ' + line(view.approval.command),
    state === 'waiting' ? WAITING_TEXT + '. ' + CANNOT_APPROVE : '',
    view.message === undefined ? '' : line(view.message, 400),
  ].filter((part) => part !== '').join(NL);
  return { state, label, description, tooltip: redact(tooltip), icon: ICONS[state] };
}

export interface Outcome {
  level: 'info' | 'warning' | 'error';
  text: string;
}

/** The notification after "Vigyl: Run request". */
export function outcomeMessage(view: CommandView): Outcome {
  const state = stateOf(view);
  const what = line(view.request ?? view.command ?? view.id, 80);
  switch (state) {
    case 'waiting':
      return { level: 'info', text: WAITING_TEXT + ' ("' + what + '"). ' + CANNOT_APPROVE };
    case 'running':
      return { level: 'info', text: 'Vigyl is still running "' + what + '". It will appear under Recent commands.' };
    case 'ok':
      return { level: 'info', text: 'Vigyl ran "' + what + '".' };
    case 'stopped':
      return { level: 'warning', text: 'Vigyl did not run "' + what + '": ' + line(view.message ?? view.reason ?? view.status, 200) };
    default:
      return { level: 'error', text: 'Vigyl: "' + what + '" failed' + (view.exitCode === undefined ? '' : ' (exit ' + view.exitCode + ')') + '.' };
  }
}

/** The text for the output panel. */
export function outputText(view: CommandView): string {
  const look = describeCommand(view);
  const head = [
    'Request:  ' + look.label,
    'Status:   ' + line(view.status, 40) + (look.state === 'waiting' ? ' (' + WAITING_TEXT + ')' : ''),
    view.command === undefined ? '' : 'Command:  ' + line(view.command, 400),
    view.exitCode === undefined ? '' : 'Exit:     ' + view.exitCode,
    view.createdAt === undefined ? '' : 'Started:  ' + line(view.createdAt, 40),
    view.finishedAt === undefined ? '' : 'Finished: ' + line(view.finishedAt, 40),
    view.approval?.command === undefined ? '' : 'Waiting on: ' + line(view.approval.command, 400),
    look.state === 'waiting' ? CANNOT_APPROVE : '',
    view.message === undefined ? '' : line(view.message, 400),
  ].filter((part) => part !== '');
  let body = '';
  if (view.output !== undefined) {
    body = view.output + (view.outputTruncated === true ? NL + '(output cut to its last 32 KB)' : '');
  } else if (view.outputOmitted === true) {
    body = '(output omitted: give the key the commands:read scope to see it)';
  }
  return redact(head.join(NL) + (body === '' ? '' : NL + NL + body));
}

export function describeStatus(status: StatusView): Array<{ label: string; description: string }> {
  const rows: Array<{ label: string; description: string }> = [];
  if (status.version !== undefined) rows.push({ label: 'Version', description: line(status.version, 40) });
  if (status.uptimeSeconds !== undefined) rows.push({ label: 'Up', description: formatUptime(status.uptimeSeconds) });
  if (status.plan !== undefined) rows.push({ label: 'Plan', description: line(status.plan, 40) });
  if (status.busy !== undefined) rows.push({ label: 'Busy', description: status.busy ? 'yes' : 'no' });
  for (const [agent, state] of Object.entries(status.agents ?? {})) rows.push({ label: line(agent, 40), description: line(state, 40) });
  return rows;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (days > 0) return days + 'd ' + hours + 'h';
  if (hours > 0) return hours + 'h ' + minutes + 'm';
  return minutes + 'm';
}
