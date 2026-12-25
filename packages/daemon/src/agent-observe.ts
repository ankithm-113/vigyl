/**
 * Watching the agents (part 3 features 141, 142, 145, 146): the one place
 * that knows the OpenTelemetry GenAI names and feeds the trace record and
 * the usage ledger.
 *
 * A request (handleCommand, approve, deny) runs inside runObserved(), which
 * holds a context in AsyncLocalStorage. Everything the request causes, on
 * any await chain below it, reports here without being handed anything:
 *   - observedProvider(): every model call (llm.ts createProvider wraps it);
 *   - observeToolCall(): every MCP tool call (mcp-guy.ts);
 *   - observeCommand(): every shell command (executor.ts).
 * Each becomes a span (only when telemetry export is configured), an entry
 * in the request's trace record (only when traces are on) and, for model
 * calls, a row in the usage ledger. Outside a request, model calls still
 * get a span of their own and a usage row.
 *
 * None of this may break the work it watches: every side effect is caught,
 * and a span or record that cannot be written is simply not written.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { z } from 'zod/v4';
import { checkClaims, type EvidenceCommand, type EvidenceTool } from './claims';
import { SupervisorError } from './errors';
import type { ExecutionResult } from './executor';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';
import type { LlmUsageLedger } from './llm-usage';
import { logger } from './logger';
import { SPAN_KIND, newSpanId, newTraceId, type AttrValue, type SpanRecord, type SpanSink } from './telemetry';
import {
  addInput,
  cleanParsed,
  cleanTail,
  cleanText,
  newTraceRecord,
  pushBounded,
  type TraceKind,
  type TraceRecord,
  type TraceStore,
} from './traces';

export interface ObservabilityWiring {
  /** Telemetry export; undefined when telemetry.otlp is off. */
  sink?: SpanSink | undefined;
  /** telemetry.otlp.capture_content: prompts, answers, tool arguments and results on spans (scrubbed and masked). */
  captureContent?: boolean | undefined;
  traces?: TraceStore | undefined;
  usage?: LlmUsageLedger | undefined;
  now?: () => number;
  /** Part 3 feature 191: collect what each request saw and did, for the reasoning trail (reasoning-trail.ts). */
  collectTrail?: boolean | undefined;
}

let wiring: ObservabilityWiring = {};

/** Set once by the daemon at start-up, like configureLlmBudget. */
export function configureObservability(next: ObservabilityWiring | undefined): void {
  wiring = next ?? {};
}

export function currentObservability(): ObservabilityWiring {
  return wiring;
}

const now = (): number => (wiring.now ?? Date.now)();

interface RunContext {
  traceId: string;
  rootSpanId: string;
  record?: TraceRecord;
  approvalWaitMs?: number;
  evidence: { commands: EvidenceCommand[]; tools: EvidenceTool[] };
  trail?: TrailBuffer;
}

/**
 * Part 3 feature 191: what a request saw and did so far, for the reasoning
 * trail. Every string is scrubbed and masked as it is added (traces.ts
 * cleanText), and each list is bounded.
 */
export interface TrailBuffer {
  kind: TraceKind;
  request: string;
  owner?: string;
  inputs: Array<{ source: string; text: string }>;
  /** Each model call, with the model's own description and explanation fields, never anything else it produced. */
  model: Array<{ agent: string; feature: string; provider: string; model: string; summary?: Record<string, string>; error?: string }>;
  tools: Array<{ name: string; risk: string; outcome: 'ok' | 'error'; args: unknown; result: string }>;
  commands: Array<{ command: string; exitCode: number; status: string }>;
  truncated: boolean;
}

const TRAIL_MAX_ITEMS = 30;

/**
 * The fields of a parsed answer that are the model's own short account of
 * why: the schema asked for them by name. Hidden reasoning (a provider's
 * thinking blocks) never reaches a parsed answer, so it cannot be kept.
 */
export const REASONING_FIELDS: readonly string[] = ['description', 'explanation', 'reason', 'rationale', 'summary', 'why'];

/** The reasoning fields of a parsed answer, top level and one level down, cleaned and capped. */
export function reasoningSummary(parsed: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const take = (value: unknown, prefix: string): void => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nested === 'string' && REASONING_FIELDS.includes(key) && nested.trim() !== '') out[prefix + key] = cleanText(nested, 500);
    }
  };
  take(parsed, '');
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [key, nested] of Object.entries(parsed as Record<string, unknown>)) {
      if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) take(nested, key + '.');
    }
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function trailPush<T>(trail: TrailBuffer, list: T[], item: T): void {
  if (list.length >= TRAIL_MAX_ITEMS) {
    trail.truncated = true;
    return;
  }
  list.push(item);
}

/** A copy of the current request's trail so far, with its trace id; undefined outside a request or when off. */
export function currentTrail(): (TrailBuffer & { traceId: string }) | undefined {
  const context = storage.getStore();
  if (context?.trail === undefined) return undefined;
  const trail = context.trail;
  return {
    traceId: context.traceId,
    kind: trail.kind,
    request: trail.request,
    ...(trail.owner === undefined ? {} : { owner: trail.owner }),
    inputs: trail.inputs.map((input) => ({ ...input })),
    model: trail.model.map((call) => ({ ...call, ...(call.summary === undefined ? {} : { summary: { ...call.summary } }) })),
    tools: trail.tools.map((tool) => ({ ...tool })),
    commands: trail.commands.map((run) => ({ ...run })),
    truncated: trail.truncated,
  };
}

const storage = new AsyncLocalStorage<RunContext>();

/** The trace id of the request this code runs for, if any. */
export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

function safely(what: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    logger.debug('Observability step skipped', { what, reason: err instanceof Error ? err.message : String(err) });
  }
}

function emit(span: SpanRecord): void {
  const sink = wiring.sink;
  if (sink === undefined) return;
  safely('span', () => sink.emit(span));
}

/** gen_ai.provider.name: the well-known values where one exists. */
export const GEN_AI_PROVIDER: Readonly<Record<string, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gcp.gemini',
  ollama: 'ollama',
  lmstudio: 'lmstudio',
  openai_compatible: 'openai_compatible',
};

function errorKind(err: unknown): string {
  if (err instanceof SupervisorError) return err.kind;
  return err instanceof Error && err.name !== '' ? err.name : 'error';
}

// ---------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------

export function modelSpanAttributes(
  info: { agent: string; feature: string; provider: string; model: string; variant?: string | undefined; maxTokens: number },
  response: StructuredResponse<unknown> | undefined,
  content: { system: string; user: string } | undefined,
): Record<string, AttrValue> {
  const attributes: Record<string, AttrValue> = {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': GEN_AI_PROVIDER[info.provider] ?? info.provider,
    'gen_ai.request.model': info.model,
    'gen_ai.request.max_tokens': info.maxTokens,
    'vigyl.agent': info.agent,
    'vigyl.feature': info.feature,
  };
  if (info.variant !== undefined) attributes['vigyl.ab.variant'] = info.variant;
  if (response !== undefined) {
    attributes['gen_ai.response.finish_reasons'] = [response.stopReason];
    attributes['vigyl.usage.total_tokens'] = response.totalTokens;
    if (response.inputTokens !== undefined) attributes['gen_ai.usage.input_tokens'] = response.inputTokens;
    if (response.outputTokens !== undefined) attributes['gen_ai.usage.output_tokens'] = response.outputTokens;
  }
  if (content !== undefined) {
    attributes['gen_ai.system_instructions'] = [{ type: 'text', content: cleanText(content.system) }];
    attributes['gen_ai.input.messages'] = [{ role: 'user', parts: [{ type: 'text', content: cleanText(content.user) }] }];
    if (response !== undefined) {
      attributes['gen_ai.output.messages'] = [{
        role: 'assistant',
        parts: [{ type: 'text', content: response.parsed === undefined ? '' : JSON.stringify(cleanParsed(response.parsed)) }],
        finish_reason: response.stopReason,
      }];
    }
  }
  return attributes;
}

/**
 * The provider with every call observed. Outside the budget wrapper, so a
 * call the budget refuses is seen (with its error) too.
 */
export function observedProvider(inner: LlmProvider, agent: string, variant?: string): LlmProvider {
  return {
    get name() {
      return inner.name;
    },
    get model() {
      return inner.model;
    },
    get local() {
      return inner.local;
    },
    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      const started = now();
      const run = storage.getStore();
      try {
        const response = await inner.structured(req);
        safely('model call', () => observeModel(run, inner, agent, variant, req, started, response, undefined));
        return response;
      } catch (err) {
        safely('model call', () => observeModel(run, inner, agent, variant, req, started, undefined, err));
        throw err;
      }
    },
  };
}

function observeModel(
  run: RunContext | undefined,
  provider: LlmProvider,
  agent: string,
  variant: string | undefined,
  req: StructuredRequest<z.ZodType>,
  started: number,
  response: StructuredResponse<unknown> | undefined,
  err: unknown,
): void {
  const ended = now();
  const durationMs = Math.max(0, ended - started);
  const error = err === undefined ? undefined : errorKind(err);
  const info = { agent, feature: req.schemaName, provider: provider.name, model: provider.model, variant, maxTokens: req.maxTokens };
  wiring.usage?.record({
    agent,
    feature: req.schemaName,
    provider: provider.name,
    model: provider.model,
    variant,
    ...(provider.local === true ? { local: true } : {}),
    tokens: response?.totalTokens ?? 0,
    inputTokens: response?.inputTokens,
    outputTokens: response?.outputTokens,
    durationMs,
    error,
  });
  if (wiring.sink !== undefined) {
    emit({
      traceId: run?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(run === undefined ? {} : { parentSpanId: run.rootSpanId }),
      name: 'chat ' + provider.model,
      kind: SPAN_KIND.CLIENT,
      startMs: started,
      endMs: ended,
      attributes: modelSpanAttributes(info, response, wiring.captureContent === true ? { system: req.system, user: req.user } : undefined),
      ...(error === undefined ? {} : { error }),
    });
  }
  const trail = run?.trail;
  if (trail !== undefined) {
    if (req.user.trim() !== '') trailPush(trail, trail.inputs, { source: req.schemaName, text: cleanText(req.user, 2000) });
    const summary = response?.parsed === undefined ? undefined : reasoningSummary(response.parsed);
    trailPush(trail, trail.model, {
      agent,
      feature: req.schemaName,
      provider: provider.name,
      model: provider.model,
      ...(summary === undefined ? {} : { summary }),
      ...(error === undefined ? {} : { error }),
    });
  }
  const record = run?.record;
  if (record !== undefined) {
    addInput(record, req.schemaName, req.user);
    pushBounded(record, record.model, {
      agent,
      feature: req.schemaName,
      provider: provider.name,
      model: provider.model,
      ...(variant === undefined ? {} : { variant }),
      durationMs,
      tokens: response?.totalTokens ?? 0,
      ...(response === undefined ? {} : { stopReason: response.stopReason }),
      ...(response?.parsed === undefined ? {} : { parsed: cleanParsed(response.parsed) }),
      ...(error === undefined ? {} : { error }),
    });
  }
}

// ---------------------------------------------------------------------------
// Tool calls and commands
// ---------------------------------------------------------------------------

export interface ToolInfo {
  risk: 'read' | 'write' | 'destructive' | 'unknown';
  server?: string | undefined;
}

function toolText(result: { content?: Array<{ text?: string }> } | undefined): string {
  if (result === undefined || !Array.isArray(result.content)) return '';
  return result.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(String.fromCharCode(10));
}

export async function observeToolCall<T extends { isError?: boolean; content?: Array<{ text?: string }> }>(
  name: string,
  info: ToolInfo,
  args: Record<string, unknown>,
  call: () => Promise<T>,
): Promise<T> {
  const started = now();
  const run = storage.getStore();
  let result: T | undefined;
  let thrown: unknown;
  try {
    result = await call();
    return result;
  } catch (err) {
    thrown = err;
    throw err;
  } finally {
    safely('tool call', () => {
      const ended = now();
      const failed = thrown !== undefined || result?.isError === true;
      const text = thrown !== undefined ? (thrown instanceof Error ? thrown.message : String(thrown)) : toolText(result);
      const attributes: Record<string, AttrValue> = {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': name,
        'gen_ai.tool.type': 'extension',
        'vigyl.tool.risk': info.risk,
        'vigyl.tool.outcome': failed ? 'error' : 'ok',
      };
      if (info.server !== undefined) attributes['vigyl.mcp.server'] = info.server;
      if (wiring.captureContent === true) {
        attributes['gen_ai.tool.call.arguments'] = JSON.stringify(cleanParsed(args));
        attributes['gen_ai.tool.call.result'] = cleanTail(text, 2000);
      }
      if (wiring.sink !== undefined) {
        emit({
          traceId: run?.traceId ?? newTraceId(),
          spanId: newSpanId(),
          ...(run === undefined ? {} : { parentSpanId: run.rootSpanId }),
          name: 'execute_tool ' + name,
          kind: SPAN_KIND.INTERNAL,
          startMs: started,
          endMs: ended,
          attributes,
          ...(failed ? { error: thrown !== undefined ? errorKind(thrown) : 'tool_error' } : {}),
        });
      }
      if (run?.trail !== undefined) {
        trailPush(run.trail, run.trail.tools, { name, risk: info.risk, outcome: failed ? 'error' : 'ok', args: cleanParsed(args), result: cleanTail(text, 500) });
      }
      if (run !== undefined) {
        run.evidence.tools.push({ name, text: text.slice(-20_000), isError: failed });
        if (run.record !== undefined) {
          pushBounded(run.record, run.record.tools, { name, risk: info.risk, outcome: failed ? 'error' : 'ok', durationMs: Math.max(0, ended - started), result: cleanTail(text, 2000) });
        }
      }
    });
  }
}

export async function observeCommand(command: string, run: () => Promise<ExecutionResult>): Promise<ExecutionResult> {
  const started = now();
  const context = storage.getStore();
  let result: ExecutionResult | undefined;
  let thrown: unknown;
  try {
    result = await run();
    return result;
  } catch (err) {
    thrown = err;
    throw err;
  } finally {
    safely('command', () => {
      const ended = now();
      const status: 'completed' | 'failed' | 'timed_out' | 'refused' =
        result === undefined ? 'refused' : result.timedOut ? 'timed_out' : result.exitCode === 0 ? 'completed' : 'failed';
      const exitCode = result?.exitCode ?? -1;
      const attributes: Record<string, AttrValue> = {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'shell',
        'gen_ai.tool.type': 'function',
        'vigyl.command.status': status,
        'vigyl.command.exit_code': exitCode,
      };
      if (context?.approvalWaitMs !== undefined) attributes['vigyl.approval.wait_ms'] = Math.round(context.approvalWaitMs);
      if (wiring.captureContent === true) attributes['vigyl.command.text'] = cleanText(command, 500);
      if (wiring.sink !== undefined) {
        emit({
          traceId: context?.traceId ?? newTraceId(),
          spanId: newSpanId(),
          ...(context === undefined ? {} : { parentSpanId: context.rootSpanId }),
          name: 'execute_tool shell',
          kind: SPAN_KIND.INTERNAL,
          startMs: started,
          endMs: ended,
          attributes,
          ...(status === 'completed' ? {} : { error: status === 'refused' ? errorKind(thrown) : status === 'timed_out' ? 'timeout' : 'exit_code' }),
        });
      }
      if (context?.trail !== undefined) {
        trailPush(context.trail, context.trail.commands, { command: cleanText(command, 500), exitCode, status });
      }
      if (context !== undefined) {
        const output = result?.cleanOutput ?? (thrown instanceof Error ? thrown.message : '');
        context.evidence.commands.push({ command, exitCode, output: output.slice(-20_000) });
        if (context.record !== undefined) {
          pushBounded(context.record, context.record.commands, {
            command: cleanText(command, 500),
            exitCode,
            status,
            durationMs: Math.max(0, ended - started),
            output: cleanTail(output),
            ...(context.approvalWaitMs === undefined ? {} : { approvalWaitMs: Math.round(context.approvalWaitMs) }),
          }, 20);
        }
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface RunMeta {
  kind: TraceKind;
  request: string;
  owner?: string | undefined;
  /** approve() and deny(): the approval this continues. Its trace goes on. */
  approvalId?: string | undefined;
  decision?: 'approved' | 'denied';
}

interface PendingTrace {
  traceId: string;
  requestedAt: number;
}

/**
 * Approval ids are handles to act on; a record keeps the same one-way ref the
 * audit log uses (audit-log.ts approvalRef), never the id itself.
 */
function approvalRef(approvalId: string): string {
  return createHash('sha256').update('vigyl-approval:' + approvalId).digest('hex').slice(0, 16);
}

/** Approval id to the trace that asked for it. Bounded: the oldest go first. */
const pendingApprovals = new Map<string, PendingTrace>();
const MAX_PENDING = 500;

function rememberApproval(approvalId: string, traceId: string): void {
  pendingApprovals.delete(approvalId);
  pendingApprovals.set(approvalId, { traceId, requestedAt: now() });
  while (pendingApprovals.size > MAX_PENDING) {
    const oldest = pendingApprovals.keys().next().value;
    if (oldest === undefined) break;
    pendingApprovals.delete(oldest);
  }
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const item = field(value, key);
  return typeof item === 'string' ? item : undefined;
}

/** The final message an agent gave: where checkable claims live. */
function finalText(result: unknown): string {
  // A custom agent's answer comes back as a tool_result named agent:<name>; any other tool's text is output, not a claim.
  const agentAnswer = stringField(result, 'status') === 'tool_result' && (stringField(result, 'tool') ?? '').startsWith('agent:') ? stringField(result, 'text') : undefined;
  return [stringField(result, 'message'), stringField(result, 'summary'), stringField(result, 'answer'), agentAnswer]
    .filter((t): t is string => t !== undefined)
    .join(String.fromCharCode(10));
}

/**
 * Run one request with observation. The result comes back as a shallow copy
 * with `traceId` (the trace record and the span tree share it) and, when the
 * final message stated checkable facts, `claims`. Nothing else changes.
 */
export async function runObserved<T>(meta: RunMeta, work: () => Promise<T>): Promise<T> {
  const traces = wiring.traces?.enabled === true ? wiring.traces : undefined;
  const collectTrail = wiring.collectTrail === true;
  if (traces === undefined && wiring.sink === undefined && !collectTrail) return work();

  const pending = meta.approvalId === undefined ? undefined : pendingApprovals.get(meta.approvalId);
  if (meta.approvalId !== undefined) pendingApprovals.delete(meta.approvalId);
  const traceId = pending?.traceId ?? newTraceId();
  const started = now();
  let record: TraceRecord | undefined;
  if (traces !== undefined) {
    safely('trace start', () => {
      record = (pending === undefined ? undefined : traces.load(traceId)) ?? newTraceRecord(traceId, meta.kind, meta.request, new Date(started), meta.owner);
    });
  }
  const context: RunContext = {
    traceId,
    rootSpanId: newSpanId(),
    ...(record === undefined ? {} : { record }),
    ...(pending === undefined ? {} : { approvalWaitMs: Math.max(0, started - pending.requestedAt) }),
    evidence: { commands: [], tools: [] },
    ...(collectTrail
      ? { trail: { kind: meta.kind, request: cleanText(meta.request, 2000), ...(meta.owner === undefined ? {} : { owner: cleanText(meta.owner, 200) }), inputs: [], model: [], tools: [], commands: [], truncated: false } }
      : {}),
  };

  let result: T | undefined;
  let thrown: unknown;
  try {
    result = await storage.run(context, work);
  } catch (err) {
    thrown = err;
  }

  let claims: ReturnType<typeof checkClaims> = [];
  safely('trace finish', () => {
    const ended = now();
    const status = thrown !== undefined ? 'error' : stringField(result, 'status') ?? 'done';
    const summary = thrown !== undefined
      ? (thrown instanceof Error ? thrown.message : String(thrown))
      : stringField(result, 'reason') ?? stringField(result, 'description') ?? stringField(result, 'message') ?? '';
    const approvalId = stringField(result, 'approvalId');
    if (status === 'approval_required' && approvalId !== undefined) rememberApproval(approvalId, traceId);
    // An approve() the store refused (another owner, expired, busy) did not approve anything:
    // it is recorded as refused, and the request it named keeps waiting for its real answer.
    const refused = meta.decision === 'approved' && ['rejected', 'busy', 'error', 'limit_reached'].includes(status);
    if (refused && pending !== undefined && meta.approvalId !== undefined) pendingApprovals.set(meta.approvalId, pending);
    if (record !== undefined && meta.decision !== undefined) {
      pushBounded(record, record.approvals, {
        event: refused ? 'refused' : meta.decision,
        at: new Date(started).toISOString(),
        ...(meta.approvalId === undefined ? {} : { approvalId: approvalRef(meta.approvalId) }),
        ...(pending === undefined ? {} : { waitMs: Math.max(0, started - pending.requestedAt) }),
      });
    }
    claims = thrown === undefined ? checkClaims(finalText(result), context.evidence) : [];

    if (record !== undefined && traces !== undefined) {
      if (status === 'approval_required') {
        const reasons = field(result, 'reasons');
        pushBounded(record, record.approvals, {
          event: 'requested',
          at: new Date(ended).toISOString(),
          ...(approvalId === undefined ? {} : { approvalId: approvalRef(approvalId) }),
          ...(Array.isArray(reasons) ? { reasons: reasons.filter((r): r is string => typeof r === 'string').map((r) => cleanText(r, 300)) } : {}),
        });
      }
      const patches = field(result, 'patches');
      const attempts = field(result, 'attempts');
      if ((Array.isArray(patches) && patches.length > 0) || (typeof attempts === 'number' && attempts > 1)) record.kind = 'self_heal';
      record.claims = [...record.claims, ...claims];
      record.endedAt = new Date(ended).toISOString();
      record.durationMs = Math.max(0, ended - Date.parse(record.startedAt));
      record.outcome = { status, summary: cleanText(summary, 1000) };
      traces.save(record);
    }
    if (wiring.sink !== undefined) {
      emit({
        traceId,
        spanId: context.rootSpanId,
        name: 'invoke_workflow vigyl.' + (meta.decision === undefined ? 'request' : 'approval'),
        kind: SPAN_KIND.INTERNAL,
        startMs: started,
        endMs: ended,
        attributes: {
          'gen_ai.operation.name': 'invoke_workflow',
          'gen_ai.agent.name': 'vigyl',
          'vigyl.request.kind': meta.kind,
          'vigyl.outcome': status,
          ...(context.approvalWaitMs === undefined ? {} : { 'vigyl.approval.wait_ms': Math.round(context.approvalWaitMs) }),
        },
        ...(status === 'error' || status === 'failed' ? { error: status } : {}),
      });
    }
  });

  if (thrown !== undefined) throw thrown;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result as T;
  return { ...(result as object), traceId, ...(claims.length > 0 ? { claims } : {}) } as T;
}

/** For tests: forget approvals that were waiting. */
export function resetObservedApprovals(): void {
  pendingApprovals.clear();
}

/** deny() is synchronous: the denial is added to the trace that asked, if there is one. */
export function observeDenial(approvalId: string, denied: boolean): void {
  safely('denial', () => {
    const pending = pendingApprovals.get(approvalId);
    if (pending === undefined || !denied) return;
    pendingApprovals.delete(approvalId);
    const traces = wiring.traces?.enabled === true ? wiring.traces : undefined;
    const record = traces?.load(pending.traceId);
    if (traces === undefined || record === undefined) return;
    const at = now();
    pushBounded(record, record.approvals, { event: 'denied', at: new Date(at).toISOString(), approvalId: approvalRef(approvalId), waitMs: Math.max(0, at - pending.requestedAt) });
    record.outcome = { status: 'denied', summary: 'The approval was denied; nothing ran.' };
    record.endedAt = new Date(at).toISOString();
    traces.save(record);
  });
}
