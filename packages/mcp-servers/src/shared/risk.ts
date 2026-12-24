/**
 * Risk tags for MCP tools (Month 11 foundation).
 *
 * Every tool a Vigyl server registers declares one of three risks, and the
 * risk is turned into the MCP annotations the daemon's approval gate already
 * reads (mcp-guy.ts toolGate). Only `read` declares itself read-only, so only
 * `read` tools run without a person: a `write` tool (restart, scale, deploy)
 * waits for approval exactly as any non-read-only tool always has. The
 * expansion guide let `write` run unasked; Vigyl keeps the stricter rule.
 */

export type Risk = 'read' | 'write' | 'destructive';

export const RISKS: readonly Risk[] = ['read', 'write', 'destructive'];

export interface RiskAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
}

export function riskAnnotations(risk: Risk): RiskAnnotations {
  switch (risk) {
    case 'read':
      return { readOnlyHint: true, destructiveHint: false };
    case 'write':
      return { readOnlyHint: false, destructiveHint: false };
    case 'destructive':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
  }
}

/** The risk shown at the start of a tool description, so people see it too. */
export function riskLabel(risk: Risk): string {
  return '[' + risk.toUpperCase() + '] ';
}

export function isRisk(value: unknown): value is Risk {
  return value === 'read' || value === 'write' || value === 'destructive';
}
