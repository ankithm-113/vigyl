/**
 * The dashboard's /memory and /infra pages (part 3, features 149 and 153).
 *
 * /memory lists every layer of every scope: the server's, each configured
 * team's, and the short-term notes held by the running daemon. Changes go
 * through `vigyl memory edit|forget` on the server or /remember, /forget and
 * /note in chat, where the role checks and the audit log already are.
 *
 * /infra draws the infrastructure graph as an SVG (no script) and
 * /infra/graph.json is the same graph as JSON. Like /health, both describe
 * the whole server, so only the token-file session (the operator on this
 * machine) sees them.
 */
import { escapeHtml } from './dashboard-shared';
import { renderInfraSvg, toJson, type InfraGraph } from './infra-graph';
import { formatMemoryItems, type MemoryItem, type MemoryScope } from './layered-memory';

export const MEMORY_PATH = '/memory';
export const INFRA_PATH = '/infra';
export const INFRA_JSON_PATH = '/infra/graph.json';

export interface DashboardMemorySource {
  /** Every scope with its items, all layers. */
  memory(): Array<{ scope: MemoryScope; items: MemoryItem[] }>;
  infraGraph(): Promise<InfraGraph>;
}

export function renderMemoryBody(scopes: ReadonlyArray<{ scope: MemoryScope; items: MemoryItem[] }>): string {
  const parts = [
    '<p><a href="/">&larr; History</a></p>',
    '<h1>Memory</h1>',
    '<p class="note">Short-term notes (this incident or session, cleared when it resolves), past incidents and facts, per team. ' +
      'Edit or delete with <code>vigyl memory edit|forget &lt;id&gt; --layer &lt;layer&gt;</code> on the server, or /remember, /forget and /note in chat.</p>',
  ];
  for (const { scope, items } of scopes) {
    parts.push('<h2>' + escapeHtml(scope.kind === 'server' ? 'Server' : scope.label) + ' <span class="note">(' + escapeHtml(scope.key) + ')</span></h2>');
    parts.push('<pre>' + escapeHtml(formatMemoryItems(items, scope)) + '</pre>');
  }
  return parts.join(String.fromCharCode(10));
}

export function renderInfraBody(graph: InfraGraph): string {
  return [
    '<p><a href="/">&larr; History</a></p>',
    '<h1>Infrastructure graph</h1>',
    '<p class="note">' + graph.nodes.length + ' nodes, ' + graph.edges.length + ' edges, built ' + escapeHtml(graph.builtAt) +
      '. A line means the left side needs the right. As JSON: <a href="' + INFRA_JSON_PATH + '">' + INFRA_JSON_PATH + '</a>. ' +
      'Ask <code>/impact-of &lt;node&gt;</code> or run <code>vigyl infra impact &lt;node&gt;</code> for what breaks.</p>',
    '<div style="overflow-x:auto">' + renderInfraSvg(graph) + '</div>',
    graph.notes.length === 0 ? '' : '<p class="note">' + escapeHtml(graph.notes.join('; ')) + '</p>',
  ].join(String.fromCharCode(10));
}

export { toJson as infraJson };
