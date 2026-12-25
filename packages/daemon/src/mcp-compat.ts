/**
 * MCP protocol versions (part 3, feature 121): which revision each server
 * negotiated, and a clear reason when a server speaks only a revision the
 * SDK cannot.
 *
 * The 2026-07-28 revision made MCP stateless: no `initialize`, the version in
 * every request's `_meta`, `server/discover` for up-front selection. The SDK
 * this daemon uses (1.32.x, and the 2.x line too) still negotiates only the
 * handshake revisions, up to 2025-11-25 (docs/MCP-SPEC-STATUS.md). So this is
 * a compatibility layer, not a migration: every legacy revision the SDK knows
 * keeps working, the negotiated one is recorded per server, and a modern-only
 * server's refusal is recognised and explained instead of surfacing as a bare
 * "connection closed".
 */

/** The revisions that use the `initialize` handshake. */
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

/** The first stateless revision. */
export const FIRST_MODERN_PROTOCOL_VERSION = '2026-07-28';

/** UnsupportedProtocolVersionError in 2026-07-28 (renumbered from -32004 in its drafts). */
export const UNSUPPORTED_PROTOCOL_VERSION_CODE = -32022;

export type ProtocolEra = 'legacy' | 'modern' | 'unknown';

export type McpTransportKind = 'stdio' | 'streamable-http';

/** What the hub records about a server's protocol, once connected. */
export interface ProtocolInfo {
  /** The revision the server agreed to, as it said it. */
  version: string;
  era: ProtocolEra;
  transport: McpTransportKind;
}

/** The revisions the installed SDK will accept from a server, newest first. */
export function sdkProtocolVersions(): readonly string[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const types = require('@modelcontextprotocol/sdk/types.js') as { SUPPORTED_PROTOCOL_VERSIONS?: unknown };
    const listed = types.SUPPORTED_PROTOCOL_VERSIONS;
    if (Array.isArray(listed) && listed.every((v) => typeof v === 'string' && isProtocolVersion(v))) return listed as string[];
  } catch {
    // The SDK is an optional dependency: without it no server connects anyway.
  }
  return LEGACY_PROTOCOL_VERSIONS;
}

/** YYYY-MM-DD, digits only. Revisions are dates; nothing else is one. */
export function isProtocolVersion(value: string): boolean {
  if (value.length !== 10 || value.charAt(4) !== '-' || value.charAt(7) !== '-') return false;
  for (const i of [0, 1, 2, 3, 5, 6, 8, 9]) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** Legacy or modern, by the date: the revisions compare as strings. */
export function protocolEra(version: string | undefined): ProtocolEra {
  if (version === undefined || !isProtocolVersion(version)) return 'unknown';
  return version >= FIRST_MODERN_PROTOCOL_VERSION ? 'modern' : 'legacy';
}

/** Every YYYY-MM-DD in a piece of text, in order, without repeats. */
export function versionsIn(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i + 10 <= text.length; i += 1) {
    const candidate = text.slice(i, i + 10);
    const before = i === 0 ? '' : text.charAt(i - 1);
    const after = text.charAt(i + 10);
    const digit = (ch: string) => ch >= '0' && ch <= '9';
    if (isProtocolVersion(candidate) && !digit(before) && !digit(after) && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * The versions a server says it supports, from a refused connection: the
 * `-32022` error's `data.supported`, or the dates named in its message (the
 * spec asks a modern-only server to name them in its reply to `initialize`,
 * with an implementation-defined code).
 */
export function supportedVersionsFromError(error: unknown): string[] {
  const value = error as { code?: unknown; data?: unknown; message?: unknown } | undefined;
  const data = value?.data as { supported?: unknown } | undefined;
  if (Array.isArray(data?.supported)) {
    const listed = data.supported.filter((v): v is string => typeof v === 'string' && isProtocolVersion(v));
    if (listed.length > 0) return listed;
  }
  return typeof value?.message === 'string' ? versionsIn(value.message) : [];
}

/**
 * Why a server could not be reached, when the answer is "it speaks a newer
 * protocol than this SDK": undefined when that is not the reason, so the
 * original error stands.
 */
export function explainVersionRefusal(error: unknown, sdkVersions: readonly string[] = sdkProtocolVersions()): string | undefined {
  const supported = supportedVersionsFromError(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  if (supported.length === 0) return undefined;
  const shared = supported.filter((v) => sdkVersions.includes(v));
  if (shared.length > 0 && code !== UNSUPPORTED_PROTOCOL_VERSION_CODE) return undefined;
  const modern = supported.filter((v) => protocolEra(v) === 'modern');
  if (shared.length === 0) {
    return (
      'the server speaks only MCP ' + supported.join(', ') +
      (modern.length > 0 ? ' (the stateless revision)' : '') +
      '; this Vigyl can negotiate ' + sdkVersions.join(', ') +
      '. Update Vigyl when its MCP SDK supports ' + (modern[0] ?? supported[0]) + ', or run a version of the server that still answers initialize.'
    );
  }
  return 'the server refused the protocol version offered and supports ' + supported.join(', ') + '.';
}

/** "MCP 2025-11-25 (stdio)", for `vigyl integrations`. */
export function describeProtocol(info: ProtocolInfo | undefined): string | undefined {
  if (info === undefined) return undefined;
  return 'MCP ' + info.version + ' (' + info.transport + ')';
}

/**
 * Hear the revision the SDK settles on. The SDK's Client calls
 * transport.setProtocolVersion(result.protocolVersion) after `initialize`
 * when the transport has that method (the HTTP one does; stdio does not), so
 * it is wrapped or added here. Returns a reader for what was heard.
 */
export function watchProtocolVersion(
  transport: { setProtocolVersion?: (version: string) => void },
  kind: McpTransportKind,
  onProtocol?: (info: ProtocolInfo) => void,
): () => ProtocolInfo | undefined {
  let heard: ProtocolInfo | undefined;
  const original = transport.setProtocolVersion?.bind(transport);
  transport.setProtocolVersion = (version: string) => {
    heard = { version, era: protocolEra(version), transport: kind };
    onProtocol?.(heard);
    original?.(version);
  };
  return () => heard;
}
