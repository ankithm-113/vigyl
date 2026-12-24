/**
 * Confidence scores (part 2, feature 63; correction X-6).
 *
 * The Supervisor's parse and patch answers carry {confidence 0-1, why}. The
 * score is the model's own opinion of itself, so it is treated as a reason to
 * ask MORE, never less:
 *
 *   - below LOW_CONFIDENCE it adds an approval reason, even for a read;
 *   - at any value it removes nothing. confidenceReasons() returns only
 *     reasons to add, and no code path takes a reason away because a score is
 *     high. A destructive command with confidence 1.0 still asks (X-6: the
 *     feature list's "high confidence on safe actions can run" is not built).
 *
 * A score outside 0..1, or not a number, counts as 0: a model that cannot
 * follow the field's rules is not one to trust about itself.
 */

/** Below this, a person is asked whatever else the command looks like. */
export const LOW_CONFIDENCE = 0.5;

const MAX_WHY_CHARS = 300;

/** A score in 0..1, 0 for anything malformed, undefined when none was given (a test stub). */
export function clampConfidence(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return 0;
  return value;
}

/** One line of plain text: control characters become spaces, capped. */
export function cleanWhy(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let out = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : char;
  }
  out = out.split(' ').filter((word) => word !== '').join(' ');
  if (out === '') return undefined;
  return out.length > MAX_WHY_CHARS ? out.slice(0, MAX_WHY_CHARS - 1) + '…' : out;
}

export interface Confident {
  confidence?: number;
  why?: string;
}

/** What the app, the bot and the API show. */
export interface ConfidenceView {
  score: number;
  why: string;
}

export function confidenceView(subject: Confident): ConfidenceView | undefined {
  const score = clampConfidence(subject.confidence);
  if (score === undefined) return undefined;
  return { score, why: cleanWhy(subject.why) ?? 'no reason given' };
}

/**
 * Reasons this score ADDS to an approval. Never anything else: callers append
 * the result to the reasons they already have, so a high score cannot make
 * the list shorter.
 */
export function confidenceReasons(subject: Confident): string[] {
  const view = confidenceView(subject);
  if (view === undefined || view.score >= LOW_CONFIDENCE) return [];
  return ['the model is not sure this is right (confidence ' + view.score.toFixed(2) + ': ' + view.why + ')'];
}

/** "0.82 (why)" for a card or a result line. */
export function formatConfidence(view: ConfidenceView): string {
  return view.score.toFixed(2) + ' (' + view.why + ')';
}
