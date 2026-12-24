/**
 * Built-in server health on the command line (part 2, features 73-78):
 *
 *   vigyl health              the snapshot: CPU, memory, disk per mount, load, network, top processes
 *   vigyl uptime              p50/p95 and up % for 24h/7d per monitored service, and https certificates
 *   vigyl logs search "<q>"   natural-language log search over the configured sources
 *   vigyl ports               listeners, with the ones not in the baseline flagged
 *   vigyl ports baseline      approve what listens now as the baseline (.vigyl/ports-baseline.json)
 *   vigyl service-map         systemd services, containers and ports, linked; unhealthy marked
 *   vigyl forecast            when disk, memory or connections will run out
 *
 * They read this machine directly and the history files the daemon writes
 * (.vigyl/uptime.json, .vigyl/health-history.json); they need no running
 * daemon. Only `ports baseline` writes, and only the baseline file. Every one
 * takes --json.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  BillingManager,
  BuiltinHealth,
  BuiltinHealthConfigSchema,
  ConfigError,
  LogSearchError,
  baselineFrom,
  createProvider,
  listListeners,
  loadConfig,
  logger,
  renderAsciiMap,
  resolveLlm,
  formatSnapshot,
  writePortsBaseline,
  type VigylConfig,
} from '@vigylx/daemon';

export interface HealthCliOptions {
  json?: boolean;
  loadConfig?: () => VigylConfig;
  /** Tests pass a BuiltinHealth with fakes. */
  health?: (config: VigylConfig) => BuiltinHealth;
}

function load(options: HealthCliOptions): VigylConfig | undefined {
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  } finally {
    logger.silent = wasSilent;
  }
}

export function buildHealth(config: VigylConfig): BuiltinHealth {
  return new BuiltinHealth({
    workspaceRoot: config.workspace_root,
    config: config.builtin_health ?? BuiltinHealthConfigSchema.parse({}),
    services: config.monitor.services,
    analyzePaths: config.analyze?.paths ?? [],
    watchFiles: config.analyze?.watch.files ?? [],
    llm: () => createProvider(resolveLlm(config, 'analyzer')),
  });
}

function service(options: HealthCliOptions, config: VigylConfig): BuiltinHealth {
  return (options.health ?? buildHealth)(config);
}

function print(options: HealthCliOptions, json: unknown, text: string): void {
  console.log(options.json === true ? JSON.stringify(json, null, 2) : text);
}

export async function health(options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const snapshot = await service(options, config).snapshot();
  print(options, snapshot, formatSnapshot(snapshot));
  return 0;
}

export async function uptime(options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const builtin = service(options, config);
  const summaries = builtin.summaries();
  const certificates = await builtin.certificates();
  if (options.json === true) {
    console.log(JSON.stringify({ services: summaries, certificates: Object.fromEntries(certificates) }, null, 2));
  } else {
    console.log(await builtin.uptimeText());
  }
  const down = summaries.some((s) => s.last !== undefined && !s.last.up);
  return down ? 1 : 0;
}

export async function logsSearch(question: string, options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const billing = new BillingManager({
    stateDir: path.join(config.workspace_root, '.vigyl'),
    billingUrl: config.billing.url,
    freeLimit: config.billing.free_command_limit,
  });
  await billing.init();
  if (!billing.checkCommandAllowed().allowed) {
    console.error('The monthly free command limit has been reached.');
    return 1;
  }
  billing.recordCommand();
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    const result = await service(options, config).searchLogs(question);
    print(options, { query: result.query, source: result.source.id, ...result.outcome }, result.text);
    return 0;
  } catch (err) {
    billing.refundCommand();
    console.error(err instanceof LogSearchError ? err.message : 'Vigyl could not complete the log search.');
    return 1;
  } finally {
    logger.silent = wasSilent;
  }
}

export async function ports(options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const result = await service(options, config).ports();
  if (!result.ok) {
    console.error(result.reason);
    return 1;
  }
  print(options, result.listeners, result.text);
  // Non-zero when something unexpected listens, so a cron job can alert on it.
  return result.listeners.some((l) => l.unexpected) ? 1 : 0;
}

export interface BaselineOptions extends HealthCliOptions {
  /** Tests: the listeners to approve. */
  listeners?: () => ReturnType<typeof listListeners>;
}

export async function portsBaseline(options: BaselineOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const result = await (options.listeners ?? (() => listListeners()))();
  if (!result.ok) {
    console.error('Listening ports: ' + result.reason + '. No baseline written.');
    return 1;
  }
  const baseline = baselineFrom(result.listeners);
  const file = writePortsBaseline(path.join(config.workspace_root, '.vigyl'), baseline);
  if (options.json === true) console.log(JSON.stringify(baseline, null, 2));
  else {
    console.log(chalk.green('✓ ') + 'Baseline approved: ' + baseline.entries.length + ' listener' + (baseline.entries.length === 1 ? '' : 's') + ', written to ' + file);
    console.log(chalk.gray('  From now on /ports and vigyl ports flag any listener not in it.'));
  }
  return 0;
}

export async function serviceMap(options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const graph = await service(options, config).serviceGraph();
  print(options, graph, renderAsciiMap(graph));
  return graph.nodes.some((n) => !n.healthy) ? 1 : 0;
}

export async function forecast(options: HealthCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const builtin = service(options, config);
  print(options, builtin.forecasts(), builtin.forecastText());
  return 0;
}
