/**
 * `vigyl release-notes` and `vigyl freeze` (part 2, features 86 and 88).
 *
 *   release-notes <from>..<to>   markdown from git (and, with --github or
 *                                --gitlab, the merged pull requests' titles
 *                                and labels); --polish lets the configured
 *                                model reword the entries, marked as a draft
 *   freeze list|add|remove       <workspace>/.vigyl/freezes.json
 *
 * The freeze calendar is read by the daemon on every deploy, so a change here
 * takes effect at once; nothing has to be restarted.
 */
import * as fs from 'node:fs';
import chalk from 'chalk';
import {
  ConfigError,
  ReleaseNotesError,
  activeFreeze,
  createProvider,
  describeFreeze,
  freezesPath,
  generateReleaseNotes,
  isLocalDateTime,
  loadConfig,
  loadFreezes,
  logger,
  newFreezeId,
  renderMarkdown,
  resolveLlm,
  saveFreezes,
  validFreezeReason,
  weekMinute,
  type Forge,
  type Freeze,
  type GitRunner,
  type VigylConfig,
} from '@vigylx/daemon';

export interface DevCommandOptions {
  loadConfig?: () => VigylConfig;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  git?: GitRunner;
  fetcher?: typeof fetch;
  /** Tests: a model in place of the configured one. */
  llm?: Parameters<typeof generateReleaseNotes>[0]['llm'];
  now?: () => Date;
}

function workspace(options: DevCommandOptions): string | undefined {
  try {
    return (options.loadConfig ?? loadConfig)().workspace_root;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// release-notes
// ---------------------------------------------------------------------------

export interface ReleaseNotesFlags {
  github?: string;
  gitlab?: string;
  polish?: boolean;
  out?: string;
  dir?: string;
}

export async function releaseNotes(range: string, flags: ReleaseNotesFlags = {}, options: DevCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  if (flags.github !== undefined && flags.gitlab !== undefined) {
    console.error(chalk.red('✗ Give --github or --gitlab, not both.'));
    return 2;
  }
  let forge: Forge | undefined;
  if (flags.github !== undefined) forge = { kind: 'github', repo: flags.github, ...(env.GITHUB_TOKEN?.trim() ? { token: env.GITHUB_TOKEN.trim() } : {}) };
  if (flags.gitlab !== undefined) {
    const base = env.GITLAB_URL?.trim().replace(new RegExp('/+$'), '');
    forge = { kind: 'gitlab', project: flags.gitlab, ...(env.GITLAB_TOKEN?.trim() ? { token: env.GITLAB_TOKEN.trim() } : {}), ...(base ? { base } : {}) };
  }
  let llm = options.llm;
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    if (flags.polish === true && llm === undefined) {
      llm = createProvider(resolveLlm((options.loadConfig ?? loadConfig)(), 'analyzer'));
    }
    const notes = await generateReleaseNotes({
      workspace: flags.dir ?? options.cwd ?? process.cwd(),
      range,
      ...(forge === undefined ? {} : { forge }),
      ...(llm === undefined ? {} : { llm }),
      ...(options.git === undefined ? {} : { git: options.git }),
      ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }),
    });
    const markdown = renderMarkdown(notes);
    if (flags.out !== undefined) {
      fs.writeFileSync(flags.out, markdown, { encoding: 'utf8', flag: 'w' });
      console.error(chalk.green('✓ Wrote ' + flags.out + ' (' + notes.entries.length + ' entries' + (notes.polishedBy === undefined ? '' : ', a draft polished by ' + notes.polishedBy) + ').'));
    } else {
      process.stdout.write(markdown);
    }
    return 0;
  } catch (err) {
    if (err instanceof ReleaseNotesError) console.error(chalk.red('✗ ' + err.message));
    else if (err instanceof ConfigError) console.error(chalk.red('✗ --polish needs a configured model: ' + err.message));
    else console.error(chalk.red('✗ Could not write the release notes: ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  } finally {
    logger.silent = wasSilent;
  }
}

// ---------------------------------------------------------------------------
// freeze
// ---------------------------------------------------------------------------

export function freezeList(options: DevCommandOptions = {}): number {
  const root = workspace(options);
  if (root === undefined) return 1;
  const load = loadFreezes(root);
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ ' + freezesPath(root) + ' is invalid. While it is, the daemon refuses every deploy:'));
    for (const error of load.errors) console.error('  - ' + error);
    return 1;
  }
  const check = activeFreeze(load, (options.now ?? (() => new Date()))());
  if (load.freezes.length === 0) console.log(chalk.gray('No deploy freezes (' + freezesPath(root) + ').'));
  for (const freeze of load.freezes) console.log('  ' + describeFreeze(freeze));
  console.log(check.frozen && 'freeze' in check ? chalk.yellow('A freeze is on now: ' + check.freeze.reason + ' (' + check.freeze.id + ').') : chalk.green('No freeze is on now.'));
  return 0;
}

export interface FreezeAddFlags {
  reason?: string;
  tz?: string;
  start?: string;
  end?: string;
  weeklyFrom?: string;
  weeklyTo?: string;
}

export function freezeAdd(flags: FreezeAddFlags, options: DevCommandOptions = {}): number {
  const root = workspace(options);
  if (root === undefined) return 1;
  const load = loadFreezes(root);
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ ' + freezesPath(root) + ' is invalid; fix it first (vigyl freeze list shows why).'));
    return 1;
  }
  if (!validFreezeReason(flags.reason)) {
    console.error(chalk.red('✗ --reason is required: 1-200 characters on one line.'));
    return 2;
  }
  const tz = flags.tz ?? 'UTC';
  const weekly = flags.weeklyFrom !== undefined || flags.weeklyTo !== undefined;
  const once = flags.start !== undefined || flags.end !== undefined;
  if (weekly === once) {
    console.error(chalk.red('✗ Give --start and --end (a one-time freeze), or --weekly-from and --weekly-to (every week).'));
    return 2;
  }
  if (once && (!isLocalDateTime(flags.start ?? '') || !isLocalDateTime(flags.end ?? ''))) {
    console.error(chalk.red('✗ --start and --end are local times in --tz: YYYY-MM-DDTHH:MM, for example 2026-12-24T00:00.'));
    return 2;
  }
  if (weekly && (weekMinute(flags.weeklyFrom ?? '') === undefined || weekMinute(flags.weeklyTo ?? '') === undefined)) {
    console.error(chalk.red('✗ --weekly-from and --weekly-to are "<Day> HH:MM", for example "Fri 16:00" and "Mon 08:00".'));
    return 2;
  }
  const freeze: Freeze = {
    id: newFreezeId(),
    reason: flags.reason,
    tz,
    ...(once ? { start: flags.start!, end: flags.end! } : { weekly: { from: flags.weeklyFrom!, to: flags.weeklyTo! } }),
    createdBy: 'cli',
  };
  try {
    saveFreezes(root, [...load.freezes, freeze]);
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message.replace('Refusing to write an invalid freezes.json: ', '') : String(err))));
    return 1;
  }
  console.log(chalk.green('✓ Added ' + describeFreeze(freeze)));
  return 0;
}

export function freezeRemove(id: string, options: DevCommandOptions = {}): number {
  const root = workspace(options);
  if (root === undefined) return 1;
  const load = loadFreezes(root);
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ ' + freezesPath(root) + ' is invalid; fix it by hand (vigyl freeze list shows why).'));
    return 1;
  }
  const kept = load.freezes.filter((freeze) => freeze.id !== id);
  if (kept.length === load.freezes.length) {
    console.error(chalk.red('✗ No freeze ' + id + '.'));
    return 1;
  }
  saveFreezes(root, kept);
  console.log(chalk.green('✓ Removed ' + id + '.'));
  return 0;
}
