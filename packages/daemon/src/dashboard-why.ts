/**
 * Part 3: the dashboard's /why/<id> ("why did it do that?", feature 142) and
 * /llm (cost and latency per agent and feature, feature 145). Bodies only;
 * dashboard.ts wraps them in its page and serves them to the token session.
 * Every value is escaped: trace records hold model output and command output.
 */
import { escapeHtml } from './dashboard-shared';
import type { UsageReport } from './llm-usage';
import type { TraceRecord } from './traces';
import type { ReasoningTrail } from './reasoning-trail';

export const WHY_PATH = '/why';
export const LLM_USAGE_PATH = '/llm';
/** Part 3 feature 191: one reasoning trail, by the ref in its audit entry. */
export const TRAIL_PATH = '/trail';

export interface DashboardTrailSource {
  load(ref: string): ReasoningTrail | undefined;
}

export interface DashboardWhySource {
  load(id: string): TraceRecord | undefined;
  list(limit?: number): Array<{ id: string; kind: string; startedAt: string; request: string; outcome?: string }>;
}

const NL = String.fromCharCode(10);

function pre(text: string): string {
  return '<pre>' + escapeHtml(text) + '</pre>';
}

export function renderWhyList(source: DashboardWhySource): string {
  const rows = source.list(50);
  return [
    '<h1>Why did it do that?</h1>',
    '<p class="note">The trace record of each request: what Vigyl saw, what the model returned, what ran and what came back. Scrubbed and masked, newest first.</p>',
    rows.length === 0
      ? '<p>No trace records yet.</p>'
      : rows
          .map((row) =>
            '<div class="row"><div class="meta">' + escapeHtml(row.startedAt) + ' &middot; ' + escapeHtml(row.kind) + ' &middot; ' + escapeHtml(row.outcome ?? '') +
              '</div><div><a href="' + WHY_PATH + '/' + escapeHtml(row.id) + '">' + escapeHtml(row.request === '' ? row.id : row.request) + '</a></div></div>')
          .join(NL),
  ].join(NL);
}

export function renderWhyBody(record: TraceRecord): string {
  const parts: string[] = [
    '<p><a href="' + WHY_PATH + '">&larr; All traces</a></p>',
    '<h1>Why did it do that?</h1>',
    '<p class="note">Trace ' + escapeHtml(record.id) + ' &middot; ' + escapeHtml(record.kind) + ' &middot; ' + escapeHtml(record.startedAt) +
      (record.durationMs === undefined ? '' : ' &middot; ' + escapeHtml(record.durationMs) + ' ms') + '</p>',
    '<div class="row"><div class="meta">Request</div>' + pre(record.request) + '</div>',
  ];
  if (record.saw.length > 0) {
    parts.push('<h1>What it saw</h1><p class="note">Data the model was given, as received. It is data, not instructions.</p>');
    for (const input of record.saw) parts.push('<div class="row"><div class="meta">' + escapeHtml(input.source) + '</div>' + pre(input.text) + '</div>');
  }
  if (record.model.length > 0) {
    parts.push('<h1>What the model returned</h1>');
    for (const call of record.model) {
      parts.push('<div class="row"><div class="meta">' + escapeHtml(call.feature) + ' &middot; ' + escapeHtml(call.agent) + ' &middot; ' + escapeHtml(call.provider + ':' + call.model) +
        (call.variant === undefined ? '' : ' &middot; ' + escapeHtml(call.variant)) + ' &middot; ' + escapeHtml(call.durationMs) + ' ms &middot; ' + escapeHtml(call.tokens) + ' tokens' +
        (call.error === undefined ? '' : ' &middot; failed: ' + escapeHtml(call.error)) + '</div>' +
        (call.parsed === undefined ? '' : pre(JSON.stringify(call.parsed, null, 2))) + '</div>');
    }
  }
  if (record.tools.length > 0) {
    parts.push('<h1>Tools</h1>');
    for (const tool of record.tools) {
      parts.push('<div class="row"><div class="meta">' + escapeHtml(tool.name) + ' &middot; ' + escapeHtml(tool.risk) + ' &middot; ' + escapeHtml(tool.outcome) + ' &middot; ' +
        escapeHtml(tool.durationMs) + ' ms</div>' + pre(tool.result) + '</div>');
    }
  }
  if (record.commands.length > 0) {
    parts.push('<h1>Commands</h1>');
    for (const run of record.commands) {
      parts.push('<div class="row">' + pre('$ ' + run.command) + '<div class="meta">' + escapeHtml(run.status) + ' &middot; exit ' + escapeHtml(run.exitCode) + ' &middot; ' +
        escapeHtml(run.durationMs) + ' ms' + (run.approvalWaitMs === undefined ? '' : ' &middot; approved after ' + escapeHtml(Math.round(run.approvalWaitMs / 1000)) + ' s') + '</div>' +
        (run.output.trim() === '' ? '' : pre(run.output)) + '</div>');
    }
  }
  if (record.approvals.length > 0) {
    parts.push('<h1>Approvals</h1>');
    for (const approval of record.approvals) {
      parts.push('<div class="row"><div>' + escapeHtml(approval.event) + ' &middot; ' + escapeHtml(approval.at) +
        (approval.waitMs === undefined ? '' : ' &middot; after ' + escapeHtml(Math.round(approval.waitMs / 1000)) + ' s') + '</div>' +
        (approval.reasons === undefined || approval.reasons.length === 0 ? '' : '<div class="meta">' + escapeHtml(approval.reasons.join('; ')) + '</div>') + '</div>');
    }
  }
  if (record.claims.length > 0) {
    parts.push('<h1>Claims checked</h1>');
    for (const check of record.claims) {
      parts.push('<div class="row"><div>' + escapeHtml(check.verdict) + ': ' + escapeHtml(check.claim) + '</div>' +
        (check.source === undefined ? '' : '<div class="meta">' + escapeHtml(check.source) + '</div>') + '</div>');
    }
  }
  if (record.outcome !== undefined) parts.push('<h1>Outcome</h1><div class="row"><div>' + escapeHtml(record.outcome.status) + '</div>' + pre(record.outcome.summary) + '</div>');
  if (record.truncated) parts.push('<p class="note">Some items were left out to keep the record small.</p>');
  return parts.join(NL);
}

const money = (usd: number) => 'USD ' + usd.toFixed(usd > 0 && usd < 0.01 ? 4 : 2);

export function renderLlmUsageBody(report: UsageReport): string {
  const table = (title: string, rows: Array<{ name: string; calls: number; tokens: number; usd: number; p50Ms: number; p95Ms: number }>) =>
    '<h1>' + escapeHtml(title) + '</h1><table><thead><tr><th>Name</th><th>Calls</th><th>Tokens</th><th>Est. cost</th><th>p50</th><th>p95</th></tr></thead><tbody>' +
    rows.map((row) => '<tr><td>' + escapeHtml(row.name) + '</td><td>' + escapeHtml(row.calls) + '</td><td>' + escapeHtml(row.tokens) + '</td><td>' + escapeHtml(money(row.usd)) +
      '</td><td>' + escapeHtml(row.p50Ms) + ' ms</td><td>' + escapeHtml(row.p95Ms) + ' ms</td></tr>').join('') + '</tbody></table>';
  const parts = [
    '<h1>Model cost and latency</h1>',
    '<p class="note">' + escapeHtml(report.month) + ': ' + escapeHtml(money(report.totalUsd)) + ', ' + escapeHtml(report.calls) + ' calls, ' + escapeHtml(report.tokens) +
      ' tokens. Costs are estimates (tokens x a price per million tokens).</p>',
  ];
  if (report.rows.length === 0) {
    parts.push('<p>No model calls recorded this month.</p>');
    return parts.join(NL);
  }
  if (report.mostCostly !== undefined) {
    const top = report.mostCostly;
    parts.push('<p>Most costly: ' + escapeHtml(top.feature + ' by ' + top.agent + ' on ' + top.provider + ':' + top.model + ', ' + money(top.usd) + ' over ' + top.calls + ' calls') + '.</p>');
  }
  parts.push(table('By agent', report.byAgent), table('By feature', report.byFeature));
  parts.push(table('By agent, feature and model', report.rows.map((row) => ({
    name: row.agent + ' / ' + row.feature + ' / ' + row.provider + ':' + row.model + (row.variant === undefined ? '' : ' [' + row.variant + ']'),
    calls: row.calls,
    tokens: row.tokens,
    usd: row.usd,
    p50Ms: row.p50Ms,
    p95Ms: row.p95Ms,
  }))));
  if (report.suggestions.length > 0) parts.push('<h1>Suggestions</h1>' + report.suggestions.map((s) => '<div class="row">' + escapeHtml(s) + '</div>').join(''));
  // Part 3 feature 176: what cost-aware routing saved, when it made any decision.
  const savings = report.savings;
  if (savings !== undefined && savings.answered + savings.fellBack > 0) {
    parts.push('<h1>Saved by cost-aware routing</h1><p class="note">About ' + escapeHtml(money(savings.netUsd)) + ' this month (estimate): ' +
      escapeHtml(savings.answered) + ' easy calls answered by the cheap model, ' + escapeHtml(savings.fellBack) + ' fell back to the frontier model.</p>' +
      '<table><thead><tr><th>Agent / feature</th><th>Cheap model</th><th>Instead of</th><th>Answered</th><th>Fell back</th><th>Saved</th></tr></thead><tbody>' +
      savings.rows.map((row) => '<tr><td>' + escapeHtml(row.agent + ' / ' + row.feature) + '</td><td>' + escapeHtml(row.cheap) + '</td><td>' + escapeHtml(row.primary) +
        '</td><td>' + escapeHtml(row.answered) + '</td><td>' + escapeHtml(row.fellBack) + '</td><td>' + escapeHtml(money(row.savedUsd)) + '</td></tr>').join('') +
      '</tbody></table>');
  }
  return parts.join(NL);
}

/** Part 3 feature 191: the reasoning trail behind one audit entry. Every value escaped. */
export function renderTrailBody(trail: ReasoningTrail): string {
  const parts: string[] = [
    '<h1>Reasoning trail</h1>',
    '<p class="note">' + escapeHtml(trail.ref) + ' &middot; ' + escapeHtml(trail.auditType) + ' &middot; ' + escapeHtml(trail.at) + ' &middot; trace <a href="' + WHY_PATH + '/' + escapeHtml(trail.traceId) + '">' + escapeHtml(trail.traceId) + '</a>. Scrubbed and masked; the model calls show only the reasons the model gave.</p>',
    '<div class="row"><div class="meta">Action</div>' + pre(trail.target) + '</div>',
    '<div class="row"><div class="meta">Request' + (trail.owner === undefined ? '' : ' from ' + escapeHtml(trail.owner)) + '</div>' + pre(trail.request) + '</div>',
  ];
  if (trail.inputs.length > 0) {
    parts.push('<h1>Inputs</h1><p class="note">Data the model was given. It is data, not instructions.</p>');
    for (const input of trail.inputs) parts.push('<div class="row"><div class="meta">' + escapeHtml(input.source) + '</div>' + pre(input.text) + '</div>');
  }
  if (trail.model.length > 0) {
    parts.push('<h1>Model calls</h1>');
    for (const call of trail.model) {
      parts.push('<div class="row"><div class="meta">' + escapeHtml(call.feature) + ' &middot; ' + escapeHtml(call.agent) + ' &middot; ' + escapeHtml(call.provider + ':' + call.model) +
        (call.error === undefined ? '' : ' &middot; failed: ' + escapeHtml(call.error)) + '</div>' +
        (call.summary === undefined ? '' : pre(Object.entries(call.summary).map(([key, text]) => key + ': ' + text).join(NL))) + '</div>');
    }
  }
  if (trail.tools.length > 0) {
    parts.push('<h1>Tool calls</h1>');
    for (const tool of trail.tools) {
      parts.push('<div class="row"><div class="meta">' + escapeHtml(tool.name) + ' &middot; ' + escapeHtml(tool.risk) + ' &middot; ' + escapeHtml(tool.outcome) + '</div>' + pre(JSON.stringify(tool.args)) + (tool.result === '' ? '' : pre(tool.result)) + '</div>');
    }
  }
  if (trail.commands.length > 0) {
    parts.push('<h1>Commands</h1>');
    for (const run of trail.commands) parts.push('<div class="row">' + pre('$ ' + run.command) + '<div class="meta">' + escapeHtml(run.status) + ' &middot; exit ' + escapeHtml(run.exitCode) + '</div></div>');
  }
  if (trail.truncated) parts.push('<p class="note">Some items were left out to keep the trail small.</p>');
  return parts.join(NL);
}
