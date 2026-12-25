import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderLlmUsageBody, renderWhyBody } from './dashboard-why';
import { newTraceRecord } from './traces';
import { newTraceId } from './telemetry';
import { toEvent } from './ws-server';

describe('the trace id reaches the app and the dashboard', () => {
  it('every event that has one carries payload.traceId, approvals included', () => {
    const traceId = newTraceId();
    const approval = toEvent('1', { status: 'approval_required', approvalId: 'a', description: 'Restart', reasons: [], traceId });
    assert.equal(approval.type, 'hitl_request');
    assert.equal(approval.payload.traceId, traceId);
    assert.equal(toEvent('2', { status: 'completed', description: 'Done', traceId }).payload.traceId, traceId);
    assert.equal(toEvent('3', { status: 'rejected', reason: 'No', traceId }).payload.traceId, traceId);
    assert.equal(toEvent('4', { status: 'completed', description: 'Done' }).payload.traceId, undefined, 'additive: absent when there is none');
  });

  it('the /why page escapes everything it shows', () => {
    const record = newTraceRecord(newTraceId(), 'command', '<script>alert(1)</script>', new Date());
    record.commands.push({ command: '<b>rm</b>', exitCode: 0, status: 'completed', durationMs: 1, output: '<img src=x>' });
    record.outcome = { status: 'completed', summary: '<i>done</i>' };
    const html = renderWhyBody(record);
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<b>rm'));
    assert.ok(html.includes('&lt;script&gt;'));
  });

  it('the /llm page renders an empty month and rows', () => {
    const empty = renderLlmUsageBody({ month: '2026-12', totalUsd: 0, tokens: 0, calls: 0, rows: [], byAgent: [], byFeature: [], suggestions: [] });
    assert.ok(empty.includes('No model calls recorded'));
    const row = { agent: 'supervisor', feature: 'parsed_command', model: 'm', provider: 'openai' as const, calls: 2, errors: 0, tokens: 10, usd: 0.5, p50Ms: 100, p95Ms: 200 };
    const full = renderLlmUsageBody({ month: '2026-12', totalUsd: 0.5, tokens: 10, calls: 2, rows: [row], byAgent: [{ name: 'supervisor', calls: 2, tokens: 10, usd: 0.5, p50Ms: 100, p95Ms: 200 }], byFeature: [], mostCostly: row, suggestions: [] });
    assert.ok(full.includes('Most costly: parsed_command by supervisor'));
    assert.ok(full.includes('200 ms'));
  });
});
