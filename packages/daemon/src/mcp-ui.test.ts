/**
 * Part 3 feature 123: MCP App pages render only in a sandbox. The checks are
 * on the markup itself: sandbox="" with no allow-* token, a CSP with no way to
 * run or fetch anything, and the server's HTML escaped into srcdoc so none of
 * it is live in the dashboard page.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { McpHub, type McpClientLike } from './mcp-guy';
import {
  MCP_APP_CSP,
  MCP_APP_MIME_TYPE,
  MAX_MCP_APP_BYTES,
  readMcpAppHtml,
  renderMcpAppBody,
  sandboxedAppFrame,
  sandboxedDocument,
  uiResourceUriOf,
} from './mcp-ui';
import { SECURITY_HEADERS } from './dashboard-shared';

const HOSTILE = '<h1>Pods</h1><script>parent.document.cookie</script><img src=x onerror="fetch(1)"><a href="javascript:alert(1)">x</a>"\'';

describe('MCP Apps in a sandbox (feature 123)', () => {
  it('takes only a ui:// resource from _meta.ui.resourceUri', () => {
    assert.equal(uiResourceUriOf({ ui: { resourceUri: 'ui://grafana/panel' } }), 'ui://grafana/panel');
    assert.equal(uiResourceUriOf({ ui: { resourceUri: 'https://evil.example/x' } }), undefined);
    assert.equal(uiResourceUriOf({ ui: { resourceUri: 'ui://a b' } }), undefined);
    assert.equal(uiResourceUriOf({ 'ui/resourceUri': 'ui://x' }), undefined, 'no invented spellings');
    assert.equal(uiResourceUriOf(undefined), undefined);
  });

  it('accepts only the content it asked for, of the MCP App type, within the cap', () => {
    const uri = 'ui://k8s/pods';
    const ok = readMcpAppHtml('k8s', uri, { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>hi</p>' }] });
    assert.equal(ok?.html, '<p>hi</p>');
    assert.equal(readMcpAppHtml('k8s', uri, { contents: [{ uri, mimeType: 'text/html', text: '<p>hi</p>' }] }), undefined);
    assert.equal(readMcpAppHtml('k8s', uri, { contents: [{ uri: 'ui://k8s/other', mimeType: MCP_APP_MIME_TYPE, text: 'x' }] }), undefined);
    assert.equal(readMcpAppHtml('k8s', uri, { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: 'x'.repeat(MAX_MCP_APP_BYTES + 1) }] }), undefined);
  });

  it('the iframe is sandbox="" and grants nothing', () => {
    const frame = sandboxedAppFrame({ server: 'k8s', uri: 'ui://k8s/pods', html: HOSTILE });
    assert.ok(frame.startsWith('<iframe sandbox="" '), frame.slice(0, 40));
    assert.equal(frame.split('sandbox=').length, 2, 'exactly one sandbox attribute');
    assert.ok(!frame.includes('allow-'), 'no allow-scripts, allow-same-origin or any other token');
    assert.ok(!frame.includes(' allow='), 'no permissions policy grants');
    const attributes = frame.slice(0, frame.indexOf(' srcdoc="'));
    assert.ok(!attributes.includes(' src='), 'srcdoc only: nothing is loaded from a URL');
  });

  it("the server's HTML is escaped into srcdoc: nothing of it is live in the page", () => {
    const frame = sandboxedAppFrame({ server: 'k8s', uri: 'ui://k8s/pods', html: HOSTILE });
    assert.ok(!frame.includes('<script'), 'a raw script tag reached the dashboard page');
    assert.ok(!frame.includes('<img'), 'a raw element reached the dashboard page');
    assert.ok(!frame.includes('onerror="'), 'an event handler attribute reached the page unescaped');
    assert.ok(frame.includes('&lt;script&gt;'));
    const attributeQuotes = frame.split('"').length - 1;
    assert.equal(attributeQuotes % 2, 0);
  });

  it('the page inside carries a CSP that runs and fetches nothing', () => {
    assert.ok(MCP_APP_CSP.startsWith("default-src 'none'"));
    assert.ok(!MCP_APP_CSP.includes('script-src'), 'default-src none covers scripts; no script-src is ever added');
    assert.ok(!MCP_APP_CSP.includes('unsafe-eval'));
    assert.ok(!MCP_APP_CSP.includes('http'), 'no origin is allowed');
    for (const directive of ["connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(MCP_APP_CSP.includes(directive), directive);
    const doc = sandboxedDocument('<p>x</p>');
    assert.ok(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy" content="'), 'the CSP comes before any of the server content');
  });

  it('the dashboard page around it allows no script either', () => {
    const csp = SECURITY_HEADERS['Content-Security-Policy'] ?? '';
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(!csp.includes('script-src'));
    const body = renderMcpAppBody({ server: '<b>k8s</b>', uri: 'ui://k8s/pods', html: '<p>x</p>' });
    assert.ok(body.includes('&lt;b&gt;k8s&lt;/b&gt;'), 'the server name is escaped too');
  });

  it('the hub serves only the resource the tool declared', async () => {
    const asked: string[] = [];
    const client: McpClientLike = {
      listTools: async () => ({
        tools: [
          { name: 'k8s_pods', annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: 'ui://k8s/pods' } } },
          { name: 'k8s_plain', annotations: { readOnlyHint: true } },
        ],
      }),
      callTool: async () => ({ content: [] }),
      readResource: async ({ uri }) => {
        asked.push(uri);
        return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: '<p>pods</p>' }] };
      },
      close: async () => undefined,
    };
    const hub = new McpHub([{ name: 'k8s', command: 'x' }], { factory: async () => client });
    await hub.init();
    assert.equal(hub.findTool('k8s_pods')?.uiResourceUri, 'ui://k8s/pods');
    assert.equal((await hub.readAppPage('k8s_pods'))?.html, '<p>pods</p>');
    assert.equal(await hub.readAppPage('k8s_plain'), undefined);
    assert.equal(await hub.readAppPage('nope'), undefined);
    assert.deepEqual(asked, ['ui://k8s/pods']);
    await hub.close();
  });
});
