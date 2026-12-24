/**
 * `vigyl certs` and `vigyl backup verify [job]` (Month 15, features 45 and 46).
 *
 * `vigyl certs` connects to each cert_watch host now and prints the table:
 * certificate expiry, issuer, name match, trust, and the domain's expiry from
 * RDAP. It sends no alert and changes nothing (the daemon's daily check is
 * what alerts).
 *
 * `vigyl backup verify` runs the backup_verify jobs now, prints pass/fail per
 * step and records the run in .vigyl/backup-verify.json like the daemon does.
 * It works whether or not backup_verify.enabled is set: that switch is only
 * for the daily schedule.
 */
import chalk from 'chalk';
import {
  BackupVerifier,
  BackupVerifyConfigSchema,
  BackupVerifyError,
  CertWatchConfigSchema,
  CertWatcher,
  ConfigError,
  backupVerifyPath,
  formatBackupRun,
  formatCertTable,
  loadConfig,
  type BackupRun,
  type CertRow,
  type VigylConfig,
} from '@vigylx/daemon';

export interface CertsOptions {
  json?: boolean;
  loadConfig?: () => VigylConfig;
  /** Tests pass a fake that returns rows. */
  rows?: (config: VigylConfig) => Promise<CertRow[]>;
}

function load(loader: (() => VigylConfig) | undefined): VigylConfig | undefined {
  try {
    return (loader ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

export async function certs(options: CertsOptions = {}): Promise<number> {
  const config = load(options.loadConfig);
  if (config === undefined) return 1;
  const watch = config.cert_watch ?? CertWatchConfigSchema.parse({});
  if (watch.hosts.length === 0) {
    console.log('No hosts in cert_watch.hosts. See docs/CERT-WATCH.md.');
    return 0;
  }
  const rows = options.rows
    ? await options.rows(config)
    : await new CertWatcher({ config: { ...watch, enabled: true } }).rows();
  if (options.json === true) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log('');
    console.log(formatCertTable(rows));
    console.log('');
  }
  const thresholds = watch.thresholds_days;
  const worst = Math.max(...thresholds);
  const due = rows.some((r) => r.error !== undefined || (r.certDaysLeft !== undefined && r.certDaysLeft <= worst) || (r.domainDaysLeft !== undefined && r.domainDaysLeft <= worst) || r.cert?.nameMatches === false);
  return due ? 1 : 0;
}

export interface BackupVerifyOptions {
  json?: boolean;
  loadConfig?: () => VigylConfig;
  /** Tests pass a fake verifier run. */
  verify?: (config: VigylConfig, job: string | undefined) => Promise<BackupRun[]>;
}

export async function backupVerify(job: string | undefined, options: BackupVerifyOptions = {}): Promise<number> {
  const config = load(options.loadConfig);
  if (config === undefined) return 1;
  const settings = config.backup_verify ?? BackupVerifyConfigSchema.parse({});
  if (settings.jobs.length === 0) {
    console.log('No jobs in backup_verify.jobs. See docs/BACKUP-VERIFY.md.');
    return 0;
  }
  let runs: BackupRun[];
  try {
    runs = options.verify
      ? await options.verify(config, job)
      : await new BackupVerifier({
          config: settings,
          workspace: config.workspace_root,
          historyFile: backupVerifyPath(config.workspace_root),
        }).verifyAll(job);
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof BackupVerifyError ? err.message : String(err))));
    return 1;
  }
  if (options.json === true) {
    console.log(JSON.stringify(runs, null, 2));
  } else {
    for (const run of runs) {
      const text = formatBackupRun(run);
      console.log(run.ok ? chalk.green(text) : chalk.red(text));
    }
  }
  return runs.every((r) => r.ok) ? 0 : 1;
}
