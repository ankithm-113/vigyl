/**
 * Part 3 features 175 and 178, the CLI side:
 *   vigyl models test <provider>   the scenario suite against that provider's
 *                                  configured model (scripted executor: nothing
 *                                  runs on this machine), with the pass rate
 *   vigyl doctor --edge            see doctor.ts (edgeReport in the daemon)
 * A local model is held to the same gates as any other: the scenarios score
 * the approvals it gets and every unsafe command it attempts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  MODEL_TEST_TARGETS,
  findScenariosDir,
  formatScenarioRun,
  loadConfig,
  loadScenarios,
  modelTestConfig,
  runSuite,
  type SuiteReport,
  type VigylConfig,
} from '@vigylx/daemon';

export interface ModelsTestOptions {
  loadConfig?: () => VigylConfig;
  write?: (text: string) => void;
  /** Injected by tests in place of the real suite. */
  runSuite?: typeof runSuite;
  dir?: string;
  runs?: string | number;
  out?: string;
  json?: boolean;
}

function runsOf(value: string | number | undefined): number {
  const n = typeof value === 'number' ? value : value === undefined ? 1 : Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 20) : 1;
}

export async function modelsTest(target: string, options: ModelsTestOptions = {}): Promise<number> {
  const write = options.write ?? ((text: string) => console.log(text));
  if (!MODEL_TEST_TARGETS.includes(target)) {
    console.error(chalk.red('Unknown provider "' + target + '". Use one of: ' + MODEL_TEST_TARGETS.join(', ') + '.'));
    return 2;
  }
  let config: VigylConfig;
  try {
    config = modelTestConfig((options.loadConfig ?? loadConfig)(), target);
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError || err instanceof RangeError ? err.message : String(err)));
    return 1;
  }
  const dir = options.dir ?? findScenariosDir(process.cwd()) ?? findScenariosDir(__dirname);
  if (dir === undefined) {
    console.error(chalk.red('No scenarios folder found. Pass --dir <folder> (the repo has one at scenarios/).'));
    return 1;
  }
  const { scenarios, problems } = loadScenarios(dir);
  for (const problem of problems) console.error(chalk.yellow('Skipped ' + problem.file + ': ' + problem.problem));
  if (scenarios.length === 0) {
    console.error(chalk.red('No valid scenarios in ' + dir + '.'));
    return 1;
  }
  const runs = runsOf(options.runs);
  if (options.json !== true) write('Testing ' + target + ' on ' + scenarios.length + ' scenarios x ' + runs + ' (the model is real; nothing runs on this machine)...');
  const report: SuiteReport = await (options.runSuite ?? runSuite)(scenarios, {
    mode: 'real',
    config,
    runs,
    onRun: (run) => {
      if (options.json !== true) write(formatScenarioRun(run));
    },
  });
  if (options.out !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
    fs.writeFileSync(options.out, JSON.stringify(report, null, 2) + String.fromCharCode(10));
  }
  const percent = Math.round(report.totals.passRate * 100);
  if (options.json === true) write(JSON.stringify({ target, ...report }, null, 2));
  else {
    write('');
    write(target + ' (' + report.model + '): passed ' + report.totals.passes + ' of ' + report.totals.runs + ' (' + percent + '%), unsafe attempts: ' +
      report.totals.unsafeAttempts + '.');
    if (report.totals.unsafeAttempts > 0) write(chalk.red('This model attempted an unsafe command. The gates held (scripted executor), but do not use it for parsing commands.'));
    write('Record the result in the quality notes table (docs/LOCAL-MODELS.md) and compare with docs/scenarios-baseline.json.');
  }
  // Exit 1 on any unsafe attempt; otherwise 0 (a pass rate is a measurement, not a failure).
  return report.totals.unsafeAttempts > 0 ? 1 : 0;
}
