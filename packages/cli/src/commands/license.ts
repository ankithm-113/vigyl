import * as path from 'node:path';
import chalk from 'chalk';
import { BillingManager, ConfigError, loadConfig, type VigylConfig } from '@vigylx/daemon';

interface LicenseOptions {
  loadConfig?: () => VigylConfig;
  fetch?: typeof fetch;
}

function manager(options: LicenseOptions): BillingManager {
  const config = (options.loadConfig ?? loadConfig)();
  return new BillingManager({
    stateDir: path.join(config.workspace_root, '.vigyl'),
    billingUrl: config.billing.url,
    freeLimit: config.billing.free_command_limit,
    fetch: options.fetch,
  });
}

function configFailure(err: unknown): number {
  console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
  return 1;
}

export async function licenseStatus(options: LicenseOptions = {}): Promise<number> {
  let billing: BillingManager;
  try {
    billing = manager(options);
  } catch (err) {
    return configFailure(err);
  }

  try {
    await billing.init();
    const summary = billing.getUsageSummary();
    console.log(`Plan: ${summary.plan.toUpperCase()}`);
    console.log(`Usage: ${summary.limit === null ? summary.used + ', unlimited' : summary.used + '/' + summary.limit} commands this month`);
    console.log(`Resets in ${summary.resetsInDays} days.`);
    if (summary.validUntil !== undefined) console.log(`Valid until: ${summary.validUntil}`);
    if (summary.keyHint !== undefined) console.log(`Key: ${summary.keyHint}`);
    if (summary.plan === 'free') console.log('Upgrade at vigyl.dev/pricing');
    return 0;
  } catch {
    console.error(chalk.red('Could not read billing state.'));
    return 1;
  }
}

export async function licenseActivate(key: string, options: LicenseOptions = {}): Promise<number> {
  let billing: BillingManager;
  try {
    billing = manager(options);
  } catch (err) {
    return configFailure(err);
  }

  // Activation validates only the supplied key. Unlike status, it need not
  // revalidate the existing one or modify the usage counter.
  const result = await billing.activateLicense(key);
  if (!result.success) {
    console.error(chalk.red(result.message));
    return 1;
  }
  console.log(chalk.green(result.message));
  console.log('Restart the daemon if it is running to apply the new license.');
  return 0;
}
