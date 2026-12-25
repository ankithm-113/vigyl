/**
 * MCP Apps (part 3, feature 123): a server's own HTML page for a tool,
 * shown only inside a sandbox.
 *
 * The MCP Apps extension (`io.modelcontextprotocol/ui`) lets a tool name a
 * `ui://` resource in `_meta.ui.resourceUri`, served as
 * `text/html;profile=mcp-app`, which a host renders in a sandboxed iframe
 * (https://modelcontextprotocol.io/extensions/apps/overview). The page is
 * written by the server's author, so Vigyl gives it nothing:
 *
 *   - `sandbox=""`: no scripts, no same-origin (an opaque origin, so no
 *     cookies, storage or access to the dashboard), no forms, no popups, no
 *     top navigation. The empty attribute is the whole point; no allow-*
 *     token is ever added.
 *   - a Content-Security-Policy inside the page of `default-src 'none'`,
 *     with inline styles and data: images only: nothing is fetched from
 *     anywhere, whatever `_meta.ui.csp` asks for.
 *   - the page arrives as `srcdoc`, escaped, inside a dashboard page whose
 *     own headers allow no script either.
 *
 * So interactive apps render as static pages: the postMessage bridge
 * (`ui/initialize`, tool calls from the app) is deliberately not
 * implemented, because an app calling tools from inside the page would be a
 * path around the approval gate. The mobile app does not render them yet.
 */

/** The dashboard route that shows one tool's page. */
export const MCP_APP_PATH = '/mcp-app';

/** The MIME type an MCP App resource carries. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** Largest page shown. */
export const MAX_MCP_APP_BYTES = 256 * 1024;

/** The policy inside the sandboxed page. No script-src at all: default-src 'none' covers it. */
export const MCP_APP_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

export interface McpAppPage {
  server: string;
  uri: string;
  html: string;
}

/** The ui:// URI a tool declares in `_meta.ui.resourceUri`, or undefined. */
export function uiResourceUriOf(meta: unknown): string | undefined {
  if (meta === null || typeof meta !== 'object') return undefined;
  const ui = (meta as Record<string, unknown>)['ui'];
  if (ui === null || typeof ui !== 'object') return undefined;
  const uri = (ui as Record<string, unknown>)['resourceUri'];
  if (typeof uri !== 'string' || !uri.startsWith('ui://') || uri.length > 512) return undefined;
  for (const ch of uri) {
    const c = ch.charCodeAt(0);
    if (c <= 32 || c === 127) return undefined;
  }
  return uri;
}

function sameMime(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const compact = value.split(' ').join('').toLowerCase();
  return compact === MCP_APP_MIME_TYPE;
}

/**
 * The HTML out of a resources/read result: only the content whose uri is the
 * one asked for and whose type is an MCP App's; anything else is ignored.
 */
export function readMcpAppHtml(server: string, uri: string, result: unknown): McpAppPage | undefined {
  const contents = (result as { contents?: unknown } | undefined)?.contents;
  if (!Array.isArray(contents)) return undefined;
  for (const item of contents) {
    if (item === null || typeof item !== 'object') continue;
    const entry = item as { uri?: unknown; mimeType?: unknown; text?: unknown };
    if (entry.uri !== uri || !sameMime(entry.mimeType) || typeof entry.text !== 'string') continue;
    if (Buffer.byteLength(entry.text, 'utf8') > MAX_MCP_APP_BYTES) return undefined;
    return { server, uri, html: entry.text };
  }
  return undefined;
}

/** Escape for a double-quoted HTML attribute. */
export function escapeAttribute(value: string): string {
  return value.split('&').join('&amp;').split('"').join('&quot;').split('<').join('&lt;').split('>').join('&gt;');
}

/** The document placed in srcdoc: the CSP first, then the server's page. */
export function sandboxedDocument(html: string): string {
  return '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + escapeAttribute(MCP_APP_CSP) + '">' + html;
}

/** The iframe for a page: sandbox="" and nothing more permissive, ever. */
export function sandboxedAppFrame(page: McpAppPage): string {
  return (
    '<iframe sandbox="" referrerpolicy="no-referrer" loading="lazy"' +
    ' title="' + escapeAttribute(page.server + ' ' + page.uri) + '"' +
    ' style="width:100%;min-height:480px;border:1px solid #ccc"' +
    ' srcdoc="' + escapeAttribute(sandboxedDocument(page.html)) + '"></iframe>'
  );
}

/** The dashboard page body: what this is, then the sandboxed frame. */
export function renderMcpAppBody(page: McpAppPage): string {
  const text = (value: string) => escapeAttribute(value);
  return (
    '<h1>' + text(page.server) + '</h1>' +
    '<p>This page was written by the MCP server <b>' + text(page.server) + '</b> (' + text(page.uri) + '). ' +
    'It is shown in a sandbox with no scripts and no network, so buttons and live parts of it do nothing here.</p>' +
    sandboxedAppFrame(page)
  );
}
