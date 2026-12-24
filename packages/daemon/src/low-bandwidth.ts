/**
 * Low-bandwidth results for the phone (part 2, feature 71).
 *
 * A command frame may carry `low_bandwidth: true` (a weak connection: a
 * train, a rural area, roaming). The daemon then answers with the first and
 * last lines of the output and how many were left out, instead of all of it.
 * The full output is kept in memory for that device only, for its last few
 * summarized requests, and sent on request with `/logs <request id>`.
 *
 * Nothing here runs anything or touches the disk. The cache is per device
 * (the authenticated device id), so one device can never read another's
 * output, and it is bounded by count and size.
 */

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

export const LOW_BANDWIDTH_HEAD_LINES = 5;
export const LOW_BANDWIDTH_TAIL_LINES = 5;
/** A summarized line is cut to this many characters. */
export const LOW_BANDWIDTH_LINE_CHARS = 200;
/** Output this short is sent as it is: summarizing it would save nothing. */
export const LOW_BANDWIDTH_MIN_CHARS = 1500;

/** Kept per device: the last few summarized results. */
export const FULL_OUTPUT_PER_DEVICE = 5;
/** One stored output is cut (from the start) to this many characters. */
export const FULL_OUTPUT_MAX_CHARS = 1_000_000;
/** What one /logs reply carries: the tail, inside the app's 64 KB frame limit. */
export const LOGS_REPLY_MAX_CHARS = 48_000;

export interface OutputSummary {
  totalLines: number;
  omittedLines: number;
}

export interface SummarizedOutput {
  text: string;
  summary: OutputSummary;
}

function lines(output: string): string[] {
  const out = output.split(CR).join('').split(NL);
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

function cut(line: string): string {
  return line.length > LOW_BANDWIDTH_LINE_CHARS ? line.slice(0, LOW_BANDWIDTH_LINE_CHARS - 3) + '...' : line;
}

/**
 * The first and last lines with a count of what was left out, or null when
 * the output is small enough to send whole.
 */
export function summarizeOutput(
  output: string,
  head = LOW_BANDWIDTH_HEAD_LINES,
  tail = LOW_BANDWIDTH_TAIL_LINES,
): SummarizedOutput | null {
  if (typeof output !== 'string') return null;
  const all = lines(output);
  const longLine = all.some((line) => line.length > LOW_BANDWIDTH_LINE_CHARS);
  if (all.length <= head + tail && output.length < LOW_BANDWIDTH_MIN_CHARS && !longLine) return null;
  if (all.length <= head + tail) {
    // Few but long lines: keep them all, cut each.
    return { text: all.map(cut).join(NL), summary: { totalLines: all.length, omittedLines: 0 } };
  }
  const omitted = all.length - head - tail;
  const text = [
    ...all.slice(0, head).map(cut),
    '... ' + omitted + (omitted === 1 ? ' more line' : ' more lines') + ' (full output: /logs) ...',
    ...all.slice(all.length - tail).map(cut),
  ].join(NL);
  return { text, summary: { totalLines: all.length, omittedLines: omitted } };
}

/** What a low-bandwidth reply changes: the event to send, and the full text to keep. */
export interface LowBandwidthResult<E> {
  event: E;
  full?: string;
}

type EventLike = { id: string; type: string; payload: { message?: string; data?: unknown } };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Summarize a success or error event's output. Only `data.output` (a run's
 * terminal output) and a tool result's text are touched; approvals, billing
 * and every other frame pass through unchanged.
 */
export function applyLowBandwidth<E extends EventLike>(event: E): LowBandwidthResult<E> {
  if (event.type !== 'success' && event.type !== 'error') return { event };
  const data = event.payload.data;
  if (!record(data)) return { event };
  if (typeof data.output === 'string') {
    const summarized = summarizeOutput(data.output);
    if (summarized === null) return { event };
    return {
      event: { ...event, payload: { ...event.payload, data: { ...data, output: summarized.text, lowBandwidth: summarized.summary } } },
      full: data.output,
    };
  }
  if (data.status === 'tool_result' && typeof data.text === 'string') {
    const summarized = summarizeOutput(data.text);
    if (summarized === null) return { event };
    return {
      event: {
        ...event,
        payload: { ...event.payload, message: summarized.text, data: { ...data, text: summarized.text, lowBandwidth: summarized.summary } },
      },
      full: data.text,
    };
  }
  return { event };
}

const REQUEST_ID = new RegExp('^[A-Za-z0-9_.:-]{1,128}$');

export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID.test(value);
}

/** The full outputs behind summarized replies, per device, newest last. */
export class FullOutputCache {
  private readonly byDevice = new Map<string, Map<string, string>>();

  constructor(private readonly perDevice = FULL_OUTPUT_PER_DEVICE) {}

  put(deviceId: string, requestId: string, output: string): void {
    if (!isRequestId(requestId) || typeof output !== 'string') return;
    let kept = this.byDevice.get(deviceId);
    if (kept === undefined) {
      kept = new Map();
      this.byDevice.set(deviceId, kept);
    }
    kept.delete(requestId);
    kept.set(requestId, output.length > FULL_OUTPUT_MAX_CHARS ? output.slice(output.length - FULL_OUTPUT_MAX_CHARS) : output);
    while (kept.size > this.perDevice) {
      const oldest = kept.keys().next();
      if (oldest.done) break;
      kept.delete(oldest.value);
    }
  }

  /** This device's output for that request, or its newest one when no id is given. */
  get(deviceId: string, requestId?: string): { id: string; output: string } | undefined {
    const kept = this.byDevice.get(deviceId);
    if (kept === undefined || kept.size === 0) return undefined;
    if (requestId === undefined) {
      const ids = [...kept.keys()];
      const id = ids[ids.length - 1]!;
      return { id, output: kept.get(id)! };
    }
    if (!isRequestId(requestId)) return undefined;
    const output = kept.get(requestId);
    return output === undefined ? undefined : { id: requestId, output };
  }

  /** A revoked device's outputs go with it. */
  forget(deviceId: string): void {
    this.byDevice.delete(deviceId);
  }
}

/** The /logs reply's text: the tail when it is too long for one frame. */
export function logsReplyText(output: string): { output: string; truncated: boolean } {
  if (output.length <= LOGS_REPLY_MAX_CHARS) return { output, truncated: false };
  return { output: output.slice(output.length - LOGS_REPLY_MAX_CHARS), truncated: true };
}
