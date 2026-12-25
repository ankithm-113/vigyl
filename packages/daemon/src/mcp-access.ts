/**
 * Enterprise-managed MCP access (part 3, feature 125): which requesters may
 * use which MCP server.
 *
 * The roadmap asked for an allow-list per identity-provider group. Vigyl's
 * SAML sign-in (saml.ts) yields only a verified email, no group attributes,
 * so the list is keyed on the requester's resolved role (policy.ts
 * resolveRole: team roles from `vigyl team`, policy `roles`, owner, api,
 * system). A server named in `mcp_access.servers` is open only to the roles
 * listed for it; a server not named follows `default`.
 *
 * Fails closed: an enabled block with `default: "deny"` refuses every server
 * it does not name, and a role missing from a server's list is refused even
 * when the tool would not need approval.
 */
import { z } from 'zod';
import type { RequesterRole } from './policy';

/** policy.ts POLICY_ROLES plus 'api' and 'system'; spelled out so mcp-guy need not load the policy engine. */
export const MCP_ACCESS_ROLES = ['owner', 'admin', 'member', 'viewer', 'api', 'system'] as const satisfies readonly RequesterRole[];

export const McpAccessConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** A server this block does not name: allowed or refused. */
    default: z.enum(['allow', 'deny']).default('allow'),
    servers: z
      .record(
        z.string().min(1),
        z.object({ roles: z.array(z.enum(MCP_ACCESS_ROLES)).min(1, 'name at least one role') }).strict(),
      )
      .default({}),
  })
  .strict();

export type McpAccessConfig = z.output<typeof McpAccessConfigSchema>;

export type McpAccessVerdict = { allowed: true } | { allowed: false; reason: string };

/** May `role` call tools on `server`? */
export function checkMcpAccess(access: McpAccessConfig | undefined, server: string, role: RequesterRole): McpAccessVerdict {
  if (access === undefined || access.enabled !== true) return { allowed: true };
  const rule = Object.prototype.hasOwnProperty.call(access.servers, server) ? access.servers[server] : undefined;
  if (rule === undefined) {
    return access.default === 'deny'
      ? { allowed: false, reason: 'mcp_access does not list the server "' + server + '", and its default is deny' }
      : { allowed: true };
  }
  if ((rule.roles as readonly string[]).includes(role)) return { allowed: true };
  return {
    allowed: false,
    reason: 'mcp_access allows the server "' + server + '" only for ' + rule.roles.join(', ') + ', and this request comes from the ' + role + ' role',
  };
}
