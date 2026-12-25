/**
 * Part 3 (161-167): how run.ts hands the inbox, image diagnosis and panels
 * to the WebSocket server and the dashboard, in one place so the CLI only
 * spreads two objects. Everything here is read-only: the inbox is a view,
 * an image is only read, a panel calls read tools only (ReadOnlyHub).
 *
 * The computer-use and browser agents are not wired: they are a scaffold
 * with no driver plugged in by default (docs/COMPUTER-USE.md).
 */
import * as path from 'node:path';
import type { VigylConfig } from './config';
import { resolveLlm } from './config';
import { fencedJson } from './change-correlator';
import { buildInbox, type InboxSources } from './inbox';
import { InboxConfigSchema, ImagesConfigSchema, PanelsConfigSchema } from './interfaces-config';
import { diagnoseImage, type ImageDiagnosis } from './image-diagnosis';
import { createProvider, type LlmProvider, type ModelImage } from './llm';
import { resultToText, type McpCallResult } from './mcp-guy';
import { PanelService, readingFromToolJson, type PanelFetchers } from './panels';
import { logger } from './logger';

/** The words the app's deploy badge uses (packages/app deviceStatus.ts). */
const DEPLOY_WORDS = new RegExp('(^|[^a-z])(deploy|deploying|deployment|release|rollout|roll out|ship it|publish)([^a-z]|$)', 'i');

export function isDeployRequest(text: string): boolean {
  return DEPLOY_WORDS.test(text);
}

/** The slice of VigylDaemon this needs. */
export interface InterfacesDaemon {
  inboxSources(): InboxSources;
  readOnlyToolCall(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
  healthSnapshot(): Promise<{ metrics: { cpuPercent: number; memoryPercent: number; diskPercent?: number } }>;
  readonly health: { summaries(): ReadonlyArray<{ name: string; upPercent24h?: number; last?: { up: boolean } }> };
  readonly incidents: { list(): ReadonlyArray<{ id: string; title: string; severity: string; status: string; service?: string }> };
  recentCommands(limit?: number): Array<{ owner: string; entry: { at: number; userMessage: string; status: string } }>;
  readonly mcpTools: ReadonlyArray<{ name: string }>;
}

export interface InterfacesWiring {
  ws: {
    inbox?: { sources: InboxSources; maxItems: number; summaryDays: number };
    images?: { maxBytes: number; diagnose(image: ModelImage, note: string | undefined, owner: string): Promise<ImageDiagnosis> };
    panels?: PanelService;
  };
  dashboard: {
    inbox?: { items(viewer: string): ReturnType<typeof buildInbox> };
    panels?: PanelService;
  };
}

function toolReading(result: McpCallResult): ReturnType<typeof readingFromToolJson> {
  if (result.isError === true) return {};
  return readingFromToolJson(fencedJson(resultToText(result)));
}

/** Read tools a panel may call, when their MCP server is connected. */
export function panelFetchers(daemon: InterfacesDaemon, now: () => number = Date.now): PanelFetchers {
  const has = (name: string): boolean => daemon.mcpTools.some((tool) => tool.name === name);
  return {
    health: async () => (await daemon.healthSnapshot()).metrics,
    uptime: () => daemon.health.summaries(),
    incidents: () => daemon.incidents.list(),
    deploys: () =>
      daemon
        .recentCommands(100)
        .filter((row) => isDeployRequest(row.entry.userMessage))
        .map((row) => ({ at: row.entry.at, what: row.entry.userMessage, status: row.entry.status })),
    ...(has('prom_query')
      ? { prometheus: async (query: string) => toolReading(await daemon.readOnlyToolCall('prom_query', { query })) }
      : {}),
    ...(has('datadog_query_metrics')
      ? {
          datadog: async (query: string, windowSeconds: number) => {
            const to = Math.floor(now() / 1000);
            return toolReading(await daemon.readOnlyToolCall('datadog_query_metrics', { query, from: to - windowSeconds, to }));
          },
        }
      : {}),
  };
}

export function interfacesWiring(daemon: InterfacesDaemon, config: VigylConfig): InterfacesWiring {
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const inboxConfig = InboxConfigSchema.parse(config.inbox ?? {});
  const images = ImagesConfigSchema.parse(config.images ?? {});
  const panelsConfig = PanelsConfigSchema.parse(config.panels ?? {});

  let provider: LlmProvider | undefined;
  const model = (): LlmProvider | undefined => {
    if (provider !== undefined) return provider;
    try {
      provider = createProvider(resolveLlm(config), 'interfaces');
    } catch (err) {
      logger.warn('No model for images and panels', { reason: err instanceof Error ? err.message : String(err) });
    }
    return provider;
  };

  const wiring: InterfacesWiring = { ws: {}, dashboard: {} };
  if (inboxConfig.enabled) {
    const sources = daemon.inboxSources();
    wiring.ws.inbox = { sources, maxItems: inboxConfig.max_items, summaryDays: inboxConfig.summary_days };
    wiring.dashboard.inbox = { items: (viewer) => buildInbox(sources, viewer, { maxItems: inboxConfig.max_items, summaryDays: inboxConfig.summary_days }) };
  }
  if (images.enabled) {
    wiring.ws.images = {
      maxBytes: images.max_bytes,
      diagnose: async (image, note) => {
        const llm = model();
        if (llm === undefined) throw new Error('No model is configured to read images.');
        return diagnoseImage(llm, image, note === undefined ? {} : { note });
      },
    };
  }
  if (panelsConfig.enabled) {
    const llm = model();
    const service = new PanelService({
      stateDir,
      ...(llm === undefined ? {} : { provider: llm }),
      fetchers: panelFetchers(daemon),
      services: panelsConfig.services,
      maxSaved: panelsConfig.max_saved,
    });
    wiring.ws.panels = service;
    wiring.dashboard.panels = service;
  }
  return wiring;
}
