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

type Registrar<C, H> = (name: string, config: C, handler: H) => void;

/**
 * Wrap a server's registerTool so the risk table is the only source of a
 * tool's annotations: each tool is registered with riskAnnotations(risk) and
 * its description prefixed with riskLabel(risk). A tool missing from the table,
 * or one that still passes its own annotations, throws at registration, so a
 * server cannot start with an untagged tool.
 */
export function withRisks<C extends { description: string; annotations?: Record<string, unknown> }, H>(
  register: Registrar<C, H>,
  risks: Readonly<Record<string, Risk>>,
): Registrar<C, H> {
  return (name, config, handler) => {
    const risk = Object.prototype.hasOwnProperty.call(risks, name) ? risks[name] : undefined;
    if (!isRisk(risk)) throw new Error('MCP tool "' + name + '" has no risk in TOOL_RISKS.');
    if (config.annotations !== undefined) {
      throw new Error('MCP tool "' + name + '" sets its own annotations; its risk sets them.');
    }
    register(
      name,
      { ...config, description: riskLabel(risk) + config.description, annotations: { ...riskAnnotations(risk) } },
      handler,
    );
  };
}
