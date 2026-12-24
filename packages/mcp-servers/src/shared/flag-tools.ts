/**
 * The five tools every feature-flag server offers (shared/flags.ts has the
 * rules). A server supplies an adapter for its vendor's API; this file owns
 * the names, the risks, the argument checks and the production refusal, so
 * the four servers cannot drift apart.
 *
 *   <p>_list_flags              read         flags and their on/off state per environment
 *   <p>_flag_state              read         one flag, per environment
 *   <p>_toggle_flag             write        on or off in a non-production environment
 *   <p>_toggle_flag_production  destructive  on or off in any environment, production included
 *   <p>_rollback_flag           destructive  turn the flag off (the kill switch)
 *
 * A change reads the flag's state first and reports it as `previous`, so the
 * daemon can put "on -> off" on an open incident's timeline.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, toolRegistrar } from './cloud-http';
import { PRODUCTION_REFUSAL, changeReason, flagKey, isProductionEnvironment } from './flags';
import type { Risk } from './risk';
import { dataResult } from './untrusted';

export const MAX_FLAGS = 100;

export interface FlagView {
  key: string;
  name?: string;
  description?: string;
  /** Environment key -> on. Only environments the vendor reported. */
  environments: Record<string, boolean>;
}

export interface FlagAdapter {
  /** Shown in messages: "LaunchDarkly". */
  vendor: string;
  /** The variable that gives the default project, when the vendor has projects. */
  projectVar?: string;
  /** Default project when the variable is unset (Unleash: "default"). */
  defaultProject?: string;
  listFlags(project: string | undefined, limit: number): Promise<FlagView[]>;
  flagState(project: string | undefined, flag: string): Promise<FlagView>;
  /** Every name the environment goes by (its key and its display name), for the production check. */
  environmentNames(project: string | undefined, environment: string): Promise<string[]>;
  setFlag(project: string | undefined, flag: string, environment: string, on: boolean, reason: string | undefined): Promise<void>;
}

export function flagToolRisks(prefix: string): Readonly<Record<string, Risk>> {
  return Object.freeze({
    [prefix + '_list_flags']: 'read',
    [prefix + '_flag_state']: 'read',
    [prefix + '_toggle_flag']: 'write',
    [prefix + '_toggle_flag_production']: 'destructive',
    [prefix + '_rollback_flag']: 'destructive',
  } as Record<string, Risk>);
}

/** The tools that change a flag: the daemon records each on an open incident's timeline. */
export function flagChangeTools(prefix: string): string[] {
  return [prefix + '_toggle_flag', prefix + '_toggle_flag_production', prefix + '_rollback_flag'];
}

export function registerFlagToolsFor(
  server: McpServer,
  prefix: string,
  adapter: FlagAdapter,
  risks: Readonly<Record<string, Risk>>,
  env: Record<string, string | undefined>,
): void {
  const tool = toolRegistrar(server, adapter.vendor, risks);
  const project = flagKey.optional();
  const projectOf = (given: string | undefined): string | undefined => {
    const value = given ?? (adapter.projectVar === undefined ? undefined : env[adapter.projectVar]?.trim() || undefined) ?? adapter.defaultProject;
    if (value !== undefined && !flagKey.safeParse(value).success) throw new VendorError((adapter.projectVar ?? 'project') + ' is not a valid project key.');
    return value;
  };
  const projectHelp = adapter.projectVar === undefined ? '' : 'project defaults to ' + adapter.projectVar + '; ';

  const listSchema = z.object({ project, limit: z.number().int().min(1).max(MAX_FLAGS).default(50) });
  const stateSchema = z.object({ project, flag: flagKey });
  const toggleSchema = z.object({ project, flag: flagKey, environment: flagKey, on: z.boolean(), reason: changeReason.optional() });
  const rollbackSchema = z.object({ project, flag: flagKey, environment: flagKey, reason: changeReason.optional() });

  const change = async (
    args: { project?: string | undefined; flag: string; environment: string; reason?: string | undefined },
    on: boolean,
    allowProduction: boolean,
    action: string,
  ) => {
    const p = projectOf(args.project);
    const names = await adapter.environmentNames(p, args.environment);
    const production = isProductionEnvironment([args.environment, ...names], env);
    if (production && !allowProduction) throw new VendorError(args.environment + PRODUCTION_REFUSAL);
    const before = await adapter.flagState(p, args.flag);
    const previous = before.environments[args.environment];
    await adapter.setFlag(p, args.flag, args.environment, on, args.reason);
    return dataResult(adapter.vendor.toLowerCase() + ' flag ' + action, {
      vendor: adapter.vendor,
      ...(p === undefined ? {} : { project: p }),
      flag: args.flag,
      environment: args.environment,
      production,
      on,
      ...(previous === undefined ? {} : { previous }),
      ...(args.reason === undefined ? {} : { reason: args.reason }),
    });
  };

  tool(prefix + '_list_flags', {
    title: 'List ' + adapter.vendor + ' flags',
    description: 'List feature flags with their on/off state per environment (default 50, max ' + MAX_FLAGS + ').',
    schema: listSchema,
    invalid: 'Invalid request: ' + projectHelp + 'limit 1-' + MAX_FLAGS + '.',
  }, async ({ project: given, limit }) => {
    const flags = await adapter.listFlags(projectOf(given), limit);
    return dataResult(adapter.vendor.toLowerCase() + ' flags', flags.slice(0, limit));
  });

  tool(prefix + '_flag_state', {
    title: adapter.vendor + ' flag state',
    description: 'Show one flag and whether it is on in each environment.',
    schema: stateSchema,
    invalid: 'Invalid request: ' + projectHelp + 'flag is the flag key.',
  }, async ({ project: given, flag }) => dataResult(adapter.vendor.toLowerCase() + ' flag', await adapter.flagState(projectOf(given), flag)));

  tool(prefix + '_toggle_flag', {
    title: 'Toggle a ' + adapter.vendor + ' flag (non-production)',
    description: 'Turn a flag on or off in one NON-production environment. Refuses production environments. Requires approval.',
    schema: toggleSchema,
    invalid: 'Invalid request: ' + projectHelp + 'flag and environment are keys, on is true or false, reason up to 300 characters.',
  }, async (args) => change(args, args.on, false, 'toggled'));

  tool(prefix + '_toggle_flag_production', {
    title: 'Toggle a ' + adapter.vendor + ' flag in production',
    description: 'Turn a flag on or off in any environment, production included. Destructive: approve it in the Vigyl app.',
    schema: toggleSchema,
    invalid: 'Invalid request: ' + projectHelp + 'flag and environment are keys, on is true or false, reason up to 300 characters.',
  }, async (args) => change(args, args.on, true, 'toggled'));

  tool(prefix + '_rollback_flag', {
    title: 'Roll back a ' + adapter.vendor + ' flag',
    description: 'Roll a flag back by turning it off in one environment (the kill switch). Destructive: approve it in the Vigyl app.',
    schema: rollbackSchema,
    invalid: 'Invalid request: ' + projectHelp + 'flag and environment are keys, reason up to 300 characters.',
  }, async (args) => change(args, false, true, 'rolled back'));
}

/** For adapters: the project, which this vendor requires. */
export function requireProject(project: string | undefined, variable: string): string {
  if (project === undefined) throw new VendorError('Name the project (or set ' + variable + ').');
  return project;
}

type Obj = Record<string, unknown>;
export const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});
export const list = (value: unknown): Obj[] => (Array.isArray(value) ? value.map(obj) : []);
