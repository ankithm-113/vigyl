/**
 * The dashboard's /health page (part 2, features 73-78): the snapshot, the
 * service map as an SVG drawn by service-map.ts (no library, no script), and
 * the uptime and forecast tables. /health/map.json is the same graph as JSON.
 *
 * Only the token-file session sees it (the operator on this machine): it
 * describes the whole server, not one person's requests.
 */
import { escapeHtml } from './dashboard-shared';
import { formatSnapshot, type HealthSnapshot } from './host-stats';
import { renderSvgMap, type ServiceGraph } from './service-map';

export const HEALTH_PATH = '/health';
export const HEALTH_MAP_PATH = '/health/map.json';

/** What the page reads; the daemon's BuiltinHealth provides it. */
export interface DashboardHealthSource {
  snapshot(): Promise<HealthSnapshot>;
  serviceGraph(): Promise<ServiceGraph>;
  uptimeText(): Promise<string>;
  forecastText(): string;
}

export function renderHealthBody(snapshot: HealthSnapshot, graph: ServiceGraph, uptime: string, forecast: string): string {
  const unhealthy = graph.nodes.filter((n) => !n.healthy);
  return [
    '<p><a href="/">&larr; History</a></p>',
    '<h1>Server health</h1>',
    '<p class="note">Read-only, collected by the daemon now. Map as JSON: <a href="' + HEALTH_MAP_PATH + '">' + HEALTH_MAP_PATH + '</a></p>',
    '<pre>' + escapeHtml(formatSnapshot(snapshot)) + '</pre>',
    '<h1>Service map</h1>',
    unhealthy.length === 0
      ? '<p class="note">Everything on the map is healthy.</p>'
      : '<p class="note">Unhealthy (red): ' + escapeHtml(unhealthy.map((n) => n.kind + ' ' + n.label).join(', ')) + '</p>',
    '<div style="overflow-x:auto">' + renderSvgMap(graph) + '</div>',
    graph.notes.length === 0 ? '' : '<p class="note">' + escapeHtml(graph.notes.join('; ')) + '</p>',
    '<h1>Uptime</h1>',
    '<pre>' + escapeHtml(uptime) + '</pre>',
    '<h1>Forecasts</h1>',
    '<pre>' + escapeHtml(forecast) + '</pre>',
  ].join(String.fromCharCode(10));
}
