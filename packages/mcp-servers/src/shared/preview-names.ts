/**
 * Preview environments (part 2, feature 85): what counts as one, shared by the
 * GitHub, GitLab and Vercel servers and by the daemon's /previews.
 *
 * A GitHub or GitLab environment is a preview when its name is pr-<x> or
 * preview-<x> (case-insensitive). The teardown tools refuse every other name,
 * so "production" can never be deleted through them, whatever a model asks.
 * A Vercel deployment is a preview when Vercel's own target is not
 * "production".
 */

export const PREVIEW_NAME_PATTERN = new RegExp('^(pr|preview)-[A-Za-z0-9._-]{1,100}$', 'i');
const PR_NUMBER = new RegExp('^(?:pr|preview)-([0-9]{1,9})$', 'i');

export function isPreviewName(name: unknown): name is string {
  return typeof name === 'string' && PREVIEW_NAME_PATTERN.test(name);
}

/** pr-42 and preview-42 belong to pull request 42; other names have no number. */
export function previewPrNumber(name: string): number | undefined {
  const match = PR_NUMBER.exec(name);
  return match === null ? undefined : Number(match[1]);
}
