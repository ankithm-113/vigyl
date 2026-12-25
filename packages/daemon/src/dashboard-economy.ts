/**
 * Part 3 features 179 and 180: the dashboard's /purchases (budget, waiting
 * purchases and receipts) and /usage (the metered usage report). Bodies
 * only; dashboard.ts wraps them and serves them to the token session. Both
 * pages read; nothing here approves, pays or sends. Every value is escaped.
 */
import { escapeHtml } from './dashboard-shared';
import { committedThisMonth, formatAmount, type PurchasesFile } from './purchases';
import type { UsageMeterReport } from './usage-metering';

export const PURCHASES_PATH = '/purchases';
export const USAGE_PATH = '/usage';

const NL = String.fromCharCode(10);

export function renderPurchasesBody(view: { file?: PurchasesFile; error?: string }, now: Date = new Date()): string {
  const parts = ['<h1>Agent purchases</h1>', '<p class="note">Every purchase is approved in the Vigyl app, with its biometric check. Nothing here can approve or pay.</p>'];
  if (view.file === undefined) {
    parts.push('<p>' + escapeHtml(view.error ?? 'No purchases.') + '</p>');
    return parts.join(NL);
  }
  const file = view.file;
  if (file.budget === null) parts.push('<p>No budget is set, so nothing can be bought (vigyl purchases budget).</p>');
  else {
    const month = now.toISOString().slice(0, 7);
    parts.push('<p>Budget: ' + escapeHtml(formatAmount(file.budget.monthly_minor, file.budget.currency)) + ' a month, ' +
      escapeHtml(formatAmount(file.budget.per_purchase_minor, file.budget.currency)) + ' a purchase. Committed in ' + escapeHtml(month) + ': ' +
      escapeHtml(formatAmount(committedThisMonth(file, month, file.budget.currency, false), file.budget.currency)) + '.</p>');
  }
  const rows = [...file.purchases].reverse().slice(0, 100);
  if (rows.length === 0) {
    parts.push('<p>No purchases yet.</p>');
    return parts.join(NL);
  }
  parts.push('<table><thead><tr><th>When</th><th>Status</th><th>Amount</th><th>Payee</th><th>Item</th><th>Reason</th><th>Receipt</th></tr></thead><tbody>' +
    rows.map((p) => '<tr><td>' + escapeHtml(p.requested_at) + '</td><td>' + escapeHtml(p.status) + '</td><td>' + escapeHtml(formatAmount(p.amount_minor, p.currency)) +
      '</td><td>' + escapeHtml(p.payee) + '</td><td>' + escapeHtml(p.item) + '</td><td>' + escapeHtml(p.reason + (p.incident === null ? '' : ' (' + p.incident + ')')) +
      '</td><td>' + escapeHtml(p.receipt === null ? (p.note ?? '') : p.receipt.provider + ' ' + p.receipt.reference + ' at ' + p.receipt.paid_at) + '</td></tr>').join('') +
    '</tbody></table>');
  return parts.join(NL);
}

export function renderUsageBody(report: UsageMeterReport): string {
  const row = (name: string, value: number | string) => '<tr><td>' + escapeHtml(name) + '</td><td>' + escapeHtml(value) + '</td></tr>';
  const parts = [
    '<h1>Usage</h1>',
    '<p class="note">' + escapeHtml(report.period) + ', workspace ' + escapeHtml(report.workspace) + '. Counted from the audit log and the model usage ledger on this server; nothing is sent. Export a signed report with: vigyl usage --export usage.json</p>',
    '<table><tbody>' +
      row('Actions', report.actions.total) + row('Commands', report.actions.commands) + row('Tool calls', report.actions.tool_calls) +
      row('Approvals granted', report.actions.approvals_granted) + row('Purchases paid', report.actions.purchases_paid) +
      row('Tasks', report.tasks.total) + row('Workflow runs', report.tasks.workflow_runs) + row('Runbook steps', report.tasks.runbook_steps) +
      row('Schedule runs', report.tasks.schedule_runs) + row('A2A tasks', report.tasks.a2a_tasks) + row('Delegations', report.tasks.delegations) +
      row('Agent time', report.agent_time === null ? 'not recorded' : Math.round(report.agent_time.ms / 1000) + ' s' + (report.agent_time.approximate ? ' (approximate)' : '')) +
      row('Model calls', report.model === null ? 'not recorded' : report.model.calls) + row('Model tokens', report.model === null ? 'not recorded' : report.model.tokens) +
      '</tbody></table>',
  ];
  const agents = Object.entries(report.by_agent);
  if (agents.length > 0) {
    parts.push('<h1>By agent</h1><table><thead><tr><th>Agent</th><th>Actions</th><th>Tasks</th></tr></thead><tbody>' +
      agents.map(([agent, counts]) => '<tr><td>' + escapeHtml(agent) + '</td><td>' + escapeHtml(counts.actions) + '</td><td>' + escapeHtml(counts.tasks) + '</td></tr>').join('') +
      '</tbody></table>');
  }
  for (const note of report.notes) parts.push('<p class="note">' + escapeHtml(note) + '</p>');
  return parts.join(NL);
}
