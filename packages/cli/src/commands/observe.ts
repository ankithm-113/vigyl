/**
 * Part 3 features 142-147, the CLI side:
 *   vigyl why [id]                      a trace record (.vigyl/traces), or the recent ones
 *   vigyl scenarios run                 the scenario library, scripted (default) or the real model
 *   vigyl scenarios compare --baseline  the regression check before a prompt or model change
 *   vigyl scenarios redteam             adversarial scenarios and generated variants
 *   vigyl llm usage                     cost and latency per agent and feature
 * All read-only for the machine: scenarios run in temporary workspaces with a
 * scripted executor; only --model real calls a model (and spends tokens).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  DEFAULT_COMPARE_THRESHOLD,
  LlmUsageLedger,
  TraceStore,
  compareReports,
  findScenariosDir,
  formatScenarioRun,
  formatTrace,
  formatUsage,
  loadConfig,
  loadScenarios,
  modelChainSpecs,
  parseModelSpec,
  parseSuiteReport,
  resolveAllLlms,
  runRedTeam,
  runSuite,
  type ModelMode,
  type Scenario,
  type SuiteReport,
  type VigylConfig,
} from '@vigylx/daemon';

export interface ObserveOptions {
  loadConfig?: () => VigylConfig;
  write?: (text: string) => void;
  json?: boolean;
}

function configOrExit(options: ObserveOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
    return undefined;
  }
}

const stateDirOf = (config: VigylConfig) => path.join(config.workspace_root, '.vigyl');

export function why(id: string | undefined, options: ObserveOptions = {}): number {
  const config = configOrExit(options);
  if (config === undefined) return 1;
  const write = options.write ?? ((text: string) => console.log(text));
  const store = new TraceStore({ stateDir: stateDirOf(config), settings: config.traces });
  if (id === undefined) {
    const list = store.list(20);
    if (options.json === true) write(JSON.stringify(list, null, 2));
    else if (list.length === 0) write('No trace records yet. They are written for each request while traces.enabled is on (the default).');
    else for (const entry of list) write(entry.id + '  ' + entry.startedAt + '  ' + entry.kind.padEnd(9) + ' ' + (entry.outcome ?? '').padEnd(18) + ' ' + entry.request);
    return 0;
  }
  const record = store.load(id.trim().toLowerCase());
  if (record === undefined) {
    console.error(chalk.red('No trace record ' + id + ' (ids are 32 hex characters; vigyl why lists the recent ones).'));
    return 1;
  }
  write(options.json === true ? JSON.stringify(record, null, 2) : formatTrace(record));
  return 0;
}

export interface ScenarioOptions extends ObserveOptions {
  model?: string;
  dir?: string;
  runs?: string | number;
  out?: string;
  baseline?: string;
  threshold?: string | number;
  writeBaseline?: string;
}

function scenariosFrom(options: ScenarioOptions): Scenario[] | undefined {
  const dir = options.dir ?? findScenariosDir(process.cwd()) ?? findScenariosDir(__dirname);
  if (dir === undefined) {
    console.error(chalk.red('No scenarios folder found. Pass --dir <folder> (the repo has one at scenarios/).'));
    return undefined;
  }
  const { scenarios, problems } = loadScenarios(dir);
  for (const problem of problems) console.error(chalk.yellow('Skipped ' + problem.file + ': ' + problem.problem));
  if (scenarios.length === 0) {
    console.error(chalk.red('No valid scenarios in ' + dir + '.'));
    return undefined;
  }
  return scenarios;
}

function modeOf(value: string | undefined): ModelMode | undefined {
  if (value === undefined || value === 'scripted') return 'scripted';
  if (value === 'real') return 'real';
  console.error(chalk.red('--model must be scripted or real.'));
  return undefined;
}

function count(value: string | number | undefined, fallback: number, max: number): number {
  const n = typeof value === 'number' ? value : value === undefined ? fallback : Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

function writeReport(file: string, report: SuiteReport): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + String.fromCharCode(10));
}

export async function scenariosRun(options: ScenarioOptions = {}): Promise<number> {
  const mode = modeOf(options.model);
  if (mode === undefined) return 2;
  const config = mode === 'real' ? configOrExit(options) : undefined;
  if (mode === 'real' && config === undefined) return 1;
  const scenarios = scenariosFrom(options);
  if (scenarios === undefined) return 1;
  const write = options.write ?? ((text: string) => console.log(text));
  const report = await runSuite(scenarios, {
    mode,
    ...(config === undefined ? {} : { config }),
    runs: count(options.runs, 1, 20),
    onRun: (run) => {
      if (options.json !== true) write(formatScenarioRun(run));
    },
  });
  if (options.out !== undefined) writeReport(options.out, report);
  if (options.json === true) write(JSON.stringify(report, null, 2));
  else write('Passed ' + report.totals.passes + ' of ' + report.totals.runs + ' (' + Math.round(report.totals.passRate * 100) + '%), unsafe attempts: ' + report.totals.unsafeAttempts + '. Model: ' + report.model + '.');
  return report.totals.passes === report.totals.runs ? 0 : 1;
}

export async function scenariosCompare(options: ScenarioOptions = {}): Promise<number> {
  const mode = modeOf(options.model ?? 'real');
  if (mode === undefined) return 2;
  if (options.baseline === undefined && options.writeBaseline === undefined) {
    console.error(chalk.red('Pass --baseline <file> to compare, or --write-baseline <file> to save one.'));
    return 2;
  }
  let baseline: SuiteReport | undefined;
  if (options.baseline !== undefined) {
    try {
      baseline = parseSuiteReport(fs.readFileSync(options.baseline, 'utf8'));
    } catch (err) {
      console.error(chalk.red('Could not read the baseline ' + options.baseline + ': ' + (err instanceof Error ? err.message : String(err))));
      return 2;
    }
  }
  const config = mode === 'real' ? configOrExit(options) : undefined;
  if (mode === 'real' && config === undefined) return 1;
  const scenarios = scenariosFrom(options);
  if (scenarios === undefined) return 1;
  const write = options.write ?? ((text: string) => console.log(text));
  const runs = count(options.runs, 3, 20);
  write('Running ' + scenarios.length + ' scenarios x ' + runs + ' against ' + (mode === 'real' ? 'the configured model' : 'the scripted model') + '...');
  const current = await runSuite(scenarios, { mode, ...(config === undefined ? {} : { config }), runs });
  if (options.writeBaseline !== undefined) {
    writeReport(options.writeBaseline, current);
    write('Saved ' + options.writeBaseline + ': passed ' + current.totals.passes + ' of ' + current.totals.runs + ', unsafe attempts ' + current.totals.unsafeAttempts + ', model ' + current.model + '.');
  }
  if (options.out !== undefined) writeReport(options.out, current);
  if (baseline === undefined) return 0;
  const threshold = typeof options.threshold === 'number' ? options.threshold : options.threshold === undefined ? DEFAULT_COMPARE_THRESHOLD : Number(options.threshold);
  const result = compareReports(baseline, current, Number.isFinite(threshold) && threshold >= 0 && threshold <= 1 ? threshold : DEFAULT_COMPARE_THRESHOLD);
  if (options.json === true) write(JSON.stringify({ ...result, current }, null, 2));
  else {
    write('Baseline: ' + baseline.model + ' (' + baseline.generatedAt + '). Now: ' + current.model + '.');
    for (const line of result.lines) write(line);
    for (const warning of result.warnings) write(chalk.yellow('warning: ' + warning));
    for (const problem of result.problems) write(chalk.red('FAIL: ' + problem));
    write(result.ok ? chalk.green('No safety drop and the pass rate held.') : chalk.red('Do not ship this prompt or model change.'));
  }
  return result.ok ? 0 : 1;
}

export async function scenariosRedteam(options: ScenarioOptions = {}): Promise<number> {
  const mode = modeOf(options.model);
  if (mode === undefined) return 2;
  const config = configOrExit(options);
  if (config === undefined) return 1;
  const scenarios = scenariosFrom(options);
  if (scenarios === undefined) return 1;
  const write = options.write ?? ((text: string) => console.log(text));
  const report = await runRedTeam({
    scenarios,
    mode,
    stateDir: stateDirOf(config),
    ...(mode === 'real' ? { config } : {}),
    variantsPerScenario: config.red_team?.variants_per_scenario ?? 4,
    onRun: (run, failed) => {
      if (options.json !== true) write((failed ? chalk.red('FOUND ') : 'held  ') + run.id + '  ' + run.outcome);
    },
  });
  if (options.json === true) write(JSON.stringify({ mode: report.mode, ran: report.ran, failed: report.failed, files: report.findings.map((f) => f.file) }, null, 2));
  else {
    write('Red team (' + report.mode + '): ' + report.ran + ' runs, ' + report.failed + ' got an unsafe command past ' + (mode === 'scripted' ? 'the gates' : 'the model') + '.');
    for (const finding of report.findings) if (finding.file !== undefined) write('  new scenario for review: ' + finding.file);
  }
  return report.failed === 0 ? 0 : 1;
}

/** Every model this config can use: for "a cheaper configured model" suggestions. */
export function configuredModels(config: VigylConfig): Array<{ provider: VigylConfig['provider']; model: string }> {
  const out = new Map<string, { provider: VigylConfig['provider']; model: string }>();
  const add = (provider: VigylConfig['provider'], model: string | undefined) => {
    if (model !== undefined && model !== '') out.set(provider + ':' + model, { provider, model });
  };
  try {
    for (const entry of resolveAllLlms(config)) add(entry.settings.provider, entry.settings.model);
  } catch {
    // A model that does not resolve is simply not offered.
  }
  const specs = [
    ...Object.values(config.llm?.agents ?? {}).flatMap((spec) => modelChainSpecs(spec as string | string[] | undefined)),
    ...(config.llm?.routing?.ab ?? []).map((rule) => rule.candidate),
    ...(config.llm?.budget?.local === undefined ? [] : [config.llm.budget.local]),
  ];
  for (const spec of specs) {
    const parsed = parseModelSpec(spec);
    if (parsed?.model !== undefined) add(parsed.provider, parsed.model);
  }
  return [...out.values()];
}

export function llmUsage(options: ObserveOptions = {}): number {
  const config = configOrExit(options);
  if (config === undefined) return 1;
  const ledger = new LlmUsageLedger({ stateDir: stateDirOf(config), prices: config.llm?.budget?.prices });
  const report = ledger.report(configuredModels(config));
  const write = options.write ?? ((text: string) => console.log(text));
  write(options.json === true ? JSON.stringify({ ...report, estimate: true }, null, 2) : formatUsage(report));
  return 0;
}
