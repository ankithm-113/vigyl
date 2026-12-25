/**
 * The `mcp_gateway` config block (part 3, feature 128). Its own module so
 * config.ts can read the schema without loading the gateway's HTTP server.
 */
import { z } from 'zod';

export const DEFAULT_MCP_GATEWAY_PORT = 8476;

/** The only hosts the gateway may listen on: it is a local proxy, never a network service. */
export const MCP_GATEWAY_HOSTS = ['127.0.0.1', '::1', 'localhost'] as const;

export const McpGatewayConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.enum(MCP_GATEWAY_HOSTS, { error: 'the MCP gateway listens only on 127.0.0.1, ::1 or localhost' }).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(DEFAULT_MCP_GATEWAY_PORT),
    /** Tool calls per client key per minute. */
    requests_per_minute: z.number().int().min(1).max(10_000).default(60),
    /**
     * How long a call that needs approval waits for the owner's answer before
     * the client is told nobody answered. 0 means hitl.timeout_seconds.
     */
    approval_wait_seconds: z.number().int().min(0).max(3600).default(0),
  })
  .strict();

export type McpGatewayConfig = z.output<typeof McpGatewayConfigSchema>;
