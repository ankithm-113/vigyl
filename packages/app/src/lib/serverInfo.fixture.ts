import type { ServerInfo } from './serverInfo';

export const sampleServer: ServerInfo = {
  status: 'server_info',
  serverId: 'srv_' + 'ab12'.repeat(4),
  name: 'build-box',
  platform: 'linux',
  arch: 'arm64',
  version: '0.6.0',
  startedAt: '2026-12-23T07:00:00.000Z',
  uptimeSeconds: 11520,
  model: { provider: 'openai', name: 'gpt-4o-mini' },
  agents: { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'idle' },
  integrations: ['github', 'database'],
  slack: true,
  telegram: false,
  dashboard: { enabled: true, terminal: false },
  plan: { tier: 'free', used: 12, limit: 100 },
};
