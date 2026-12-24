/**
 * Where a model may be reached (Month 16, feature 53).
 *
 * Shared by config.ts (checked at load) and llm.ts (checked again before every
 * request), and kept apart from both so config.ts imports no SDK.
 *
 * The rule: https anywhere, plain http only to this machine. A prompt carries
 * code, logs and command output, so it must not cross a network in clear text.
 * `localhost` counts as this machine here (unlike shared/http-json.ts in the
 * MCP servers) because Ollama and LM Studio print it in their own docs; a
 * hosts file that points it elsewhere is the operator's own doing.
 */

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
export const DEFAULT_LMSTUDIO_URL = 'http://127.0.0.1:1234/v1';
export const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';

const LOOPBACK_NAMES: readonly string[] = ['localhost', '[::1]'];

function digits(part: string): boolean {
  if (part.length === 0 || part.length > 3) return false;
  for (const char of part) if (char < '0' || char > '9') return false;
  return true;
}

/** 127.0.0.0/8, [::1] or localhost. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (LOOPBACK_NAMES.includes(host)) return true;
  const parts = host.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every(digits);
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/** '' when the URL may carry a prompt; otherwise what is wrong with it. */
export function modelEndpointProblem(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (url.username !== '' || url.password !== '') return 'must not contain a user name or password';
  if (url.search !== '' || url.hash !== '') return 'must not contain a query or fragment';
  if (url.protocol === 'https:') return '';
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return '';
  return 'must use https (plain http only for 127.0.0.1, localhost or [::1])';
}

/** The base URL without trailing slashes, so paths can be appended. */
export function trimBase(raw: string): string {
  let out = raw.trim();
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}
