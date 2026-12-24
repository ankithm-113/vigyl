/**
 * Shared rules for the feature-flag servers (part 2, feature 87): LaunchDarkly,
 * Unleash, GrowthBook and Flagsmith.
 *
 * Each server has the same three risks:
 *   - read: list flags, and a flag's state per environment;
 *   - write: turn a flag on or off in a NON-production environment;
 *   - destructive: the same in production, and a roll back (the flag turned
 *     off: the kill switch, which sends users back to the old code path).
 *
 * The write tool refuses a production environment by itself, so a model can
 * never reach production through the lower-risk tool: it has to ask for the
 * destructive one, which the chat channels cannot approve (app only).
 *
 * What is production: a name with a word prod, production, prd or live
 * (split on anything that is not a letter or digit), or a name listed in
 * FLAG_PRODUCTION_ENVIRONMENTS (comma separated). An operator whose
 * production is called "main" lists it there.
 */
import { z } from 'zod';

import { ConfigError, printable } from './cloud-http';

export const PRODUCTION_WORDS: ReadonlySet<string> = new Set(['prod', 'production', 'prd', 'live']);

/** Keys, environment names and project ids as the four products use them. */
export const FLAG_KEY_PATTERN = new RegExp('^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$');

export const flagKey = z.string().regex(FLAG_KEY_PATTERN);

function nameWords(name: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of name.toLowerCase()) {
    const letter = (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9');
    if (letter) current += char;
    else {
      if (current !== '') out.push(current);
      current = '';
    }
  }
  if (current !== '') out.push(current);
  return out;
}

/** The environments the operator named as production, lower-cased. */
export function listedProduction(env: Record<string, string | undefined>): Set<string> {
  const raw = env.FLAG_PRODUCTION_ENVIRONMENTS ?? '';
  return new Set(raw.split(',').map((part) => part.trim().toLowerCase()).filter((part) => part !== ''));
}

/** Is this environment production? Any one of its names counts (a key and a display name). */
export function isProductionEnvironment(names: ReadonlyArray<string | undefined>, env: Record<string, string | undefined>): boolean {
  const listed = listedProduction(env);
  for (const name of names) {
    if (name === undefined || name === '') continue;
    if (listed.has(name.toLowerCase())) return true;
    if (nameWords(name).some((word) => PRODUCTION_WORDS.has(word))) return true;
  }
  return false;
}

export const PRODUCTION_REFUSAL =
  ' is a production environment. This tool only changes non-production environments; production needs the _production tool, which needs approval in the Vigyl app.';

/**
 * A self-hosted base URL: https only, no user name or password, no query or
 * fragment. Returns origin + path without a trailing slash. The message names
 * the variable, never its value.
 */
export function httpsBase(raw: string | undefined, variable: string, fallback?: string): string {
  const value = raw?.trim() || fallback;
  if (!value) throw new ConfigError(variable + ' is not set.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(variable + ' is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new ConfigError(variable + ' must use https.');
  if (url.username || url.password) throw new ConfigError(variable + ' must not contain a user name or password.');
  if (url.search || url.hash) throw new ConfigError(variable + ' must not contain a query or fragment.');
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return url.origin + path;
}

/** A reason for a change, kept short and on one line. */
export const changeReason = z.string().min(1).max(300).refine(printable);
