/**
 * Low-bandwidth mode, the app side (part 2, feature 71).
 *
 * A manual setting (the app has no NetInfo dependency, so there is no
 * automatic switch on a metered or slow connection). When it is on and the
 * server says it can (`low_bandwidth` in hello), each command frame carries
 * `low_bandwidth: true`; the daemon answers with the first and last lines and
 * a count, and keeps the full output for `/logs <request id>`, fetched only
 * when the user taps "Full log".
 *
 * Against a server without the feature, the full output still arrives (the
 * bytes are spent); the screen already shows only the last lines of it.
 */

export const FEATURE_LOW_BANDWIDTH = 'low_bandwidth';
export const FEATURE_LOGS = 'logs';

export interface ResultSummary {
  totalLines: number;
  omittedLines: number;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000_000;
}

/** The daemon's `data.lowBandwidth`, exactly two counts, or null. */
export function parseResultSummary(value: unknown): ResultSummary | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const { totalLines, omittedLines } = value as Record<string, unknown>;
  if (keys.length !== 2 || !count(totalLines) || !count(omittedLines) || omittedLines > totalLines) return null;
  return { totalLines, omittedLines };
}

/** Send the hint only when the user asked for it and this server understands it. */
export function wantsLowBandwidth(setting: boolean, features: readonly string[]): boolean {
  return setting === true && features.includes(FEATURE_LOW_BANDWIDTH);
}

const REQUEST_ID = new RegExp('^[A-Za-z0-9_.:-]{1,128}$');

/** "/logs <request id>", or null for an id the daemon would refuse anyway. */
export function logsCommand(requestId: string): string | null {
  return REQUEST_ID.test(requestId) ? '/logs ' + requestId : null;
}

/** The /logs success data for the request asked about, or null. */
export function parseLogsReply(data: unknown, requestId: string): { output: string; truncated: boolean } | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const { status, id, output, truncated } = data as Record<string, unknown>;
  if (Object.keys(data).length !== 4 || status !== 'logs' || id !== requestId ||
      typeof output !== 'string' || typeof truncated !== 'boolean') return null;
  return { output, truncated };
}

