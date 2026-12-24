/**
 * `vigyl saml status|configure|disable` — SAML sign-in for the local dashboard
 * (Month 8, Enterprise licences only).
 *
 * configure writes only the config file's saml block, after checking the IdP
 * files parse (metadata XML, or a PEM certificate) and the result passes the
 * daemon's own schema. It never takes a licence key: that is `vigyl license
 * activate`, which keeps the key out of the shell's history of this command.
 * There is no SP certificate to make: requests are unsigned.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  BillingManager,
  ConfigError,
  SamlConfigSchema,
  loadConfig,
  resolveConfigPath,
  resolveIdp,
  spUrls,
  type SamlConfig,
  type VigylConfig,
} from '@vigylx/daemon';
import { writeConfig } from '../config-wizard';

export interface SamlCommandOptions {
  loadConfig?: () => VigylConfig;
  /** vigyl.config.json; defaults to the one the daemon would load. */
  configPath?: string;
  fetch?: typeof fetch;
}

export interface SamlConfigureFlags {
  metadataFile?: string;
  entryPoint?: string;
  issuer?: string;
  certFile?: string;
  /** Repeatable; replaces the allowed domains when given. */
  domain?: string[];
  /** Repeatable; replaces saml.admin_emails (who may open the Team usage page) when given. */
  admin?: string[];
  required?: boolean;
  sessionHours?: string;
}

function readConfigJson(configPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(configPath + ' must contain a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function blockOf(config: Record<string, unknown>, key: string): Record<string, unknown> {
  const block = config[key];
  return typeof block === 'object' && block !== null && !Array.isArray(block) ? { ...(block as Record<string, unknown>) } : {};
}

function dashboardPortOf(config: Record<string, unknown>): number {
  const port = blockOf(config, 'dashboard')['port'];
  return typeof port === 'number' && Number.isInteger(port) ? port : 8473;
}

function printSpValues(port: number): void {
  const urls = spUrls(port);
  console.log('  Give your IdP these values:');
  console.log('    SP entity id (Audience URI):     ' + urls.entityId);
  console.log('    ACS URL (Single sign-on URL):    ' + urls.acsUrl);
  console.log('    SP metadata (when SAML is on):   ' + urls.metadataUrl);
  console.log('    NameID format: emailAddress; the assertion must be signed.');
}

/** The plan the licence gives now, without throwing. */
async function currentPlan(config: VigylConfig, fetchImpl: typeof fetch | undefined): Promise<string> {
  try {
    const billing = new BillingManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
      ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    });
    await billing.init();
    return billing.getUsageSummary().plan;
  } catch {
    return 'unknown';
  }
}

export async function samlStatus(options: SamlCommandOptions = {}): Promise<number> {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
    return 1;
  }
  const saml = config.saml;
  const plan = await currentPlan(config, options.fetch);
  console.log('SAML: ' + (saml.enabled ? chalk.green('enabled') : 'disabled'));
  console.log(
    'Licence: ' + plan.toUpperCase() +
      (plan === 'enterprise' ? chalk.green(' (ok)') : chalk.yellow(' (SAML needs Enterprise; /saml answers 404 until then)')),
  );
  if (saml.idp.metadata_file !== undefined || saml.idp.entry_point !== undefined) {
    try {
      const idp = resolveIdp(saml.idp);
      console.log('IdP: ' + new URL(idp.entryPoint).host + ' (issuer ' + idp.issuer + ', ' + idp.certs.length + ' signing certificate(s))');
    } catch (err) {
      console.log(chalk.red('IdP: not usable: ' + (err instanceof Error ? err.message : String(err))));
    }
  } else {
    console.log('IdP: not configured. Run: vigyl saml configure --metadata-file <file> --domain <your-domain>');
  }
  console.log('Allowed email domains: ' + (saml.allowed_email_domains.length === 0 ? '(none)' : saml.allowed_email_domains.join(', ')));
  console.log(
    'Team usage admins: ' +
      (saml.admin_emails.length === 0 ? "(none; only this machine's token login sees /team)" : saml.admin_emails.join(', ')),
  );
  console.log('Required: ' + (saml.required ? 'yes (visits go straight to the IdP)' : 'no') + '; sessions last ' + saml.session_hours + ' h');
  printSpValues(config.dashboard.port);
  return 0;
}

export async function samlConfigure(flags: SamlConfigureFlags, options: SamlCommandOptions = {}): Promise<number> {
  const configPath = options.configPath ?? resolveConfigPath();
  const direct = flags.entryPoint !== undefined || flags.issuer !== undefined || flags.certFile !== undefined;
  if (flags.metadataFile !== undefined && direct) {
    console.error(chalk.red('Use either --metadata-file, or --entry-point with --issuer and --cert-file; not both.'));
    return 1;
  }
  if (flags.metadataFile === undefined && (flags.entryPoint === undefined || flags.issuer === undefined || flags.certFile === undefined)) {
    console.error(chalk.red('Give --metadata-file <file>, or all of --entry-point <url> --issuer <id> --cert-file <file>.'));
    return 1;
  }

  let fileConfig: Record<string, unknown>;
  try {
    fileConfig = readConfigJson(configPath);
  } catch (err) {
    console.error(chalk.red('Could not read ' + configPath + ': ' + (err instanceof Error ? err.message : String(err))));
    console.error(chalk.gray('  Run vigyl init first, or run this in the folder that holds vigyl.config.json.'));
    return 1;
  }

  const idp: Record<string, string> =
    flags.metadataFile !== undefined
      ? { metadata_file: path.resolve(flags.metadataFile) }
      : {
          entry_point: flags.entryPoint ?? '',
          issuer: flags.issuer ?? '',
          cert_file: path.resolve(flags.certFile ?? ''),
        };
  const existing = blockOf(fileConfig, 'saml');
  const candidate: Record<string, unknown> = {
    ...existing,
    enabled: true,
    idp,
    ...(flags.domain !== undefined && flags.domain.length > 0 ? { allowed_email_domains: flags.domain } : {}),
    ...(flags.admin !== undefined && flags.admin.length > 0 ? { admin_emails: flags.admin } : {}),
    ...(flags.required === undefined ? {} : { required: flags.required }),
    ...(flags.sessionHours === undefined ? {} : { session_hours: Number(flags.sessionHours) }),
  };

  const parsed = SamlConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    console.error(chalk.red('Not written; the saml settings are not valid:'));
    for (const issue of parsed.error.issues) {
      console.error(chalk.red('  saml.' + (issue.path.join('.') || '(block)') + ': ' + issue.message));
    }
    if (parsed.error.issues.some((issue) => issue.path[0] === 'allowed_email_domains')) {
      console.error(chalk.gray('  Name the domain(s) your team signs in with: --domain example.com'));
    }
    if (parsed.error.issues.some((issue) => issue.path[0] === 'admin_emails')) {
      console.error(chalk.gray('  An admin is the email they sign in with, in an allowed domain: --admin alice@example.com'));
    }
    return 1;
  }
  const saml: SamlConfig = parsed.data;

  let summary: string;
  try {
    const resolved = resolveIdp(saml.idp);
    summary = new URL(resolved.entryPoint).host + ', issuer ' + resolved.issuer + ', ' + resolved.certs.length + ' signing certificate(s)';
  } catch (err) {
    console.error(chalk.red('Not written; the IdP files could not be used: ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }

  try {
    writeConfig(configPath, {
      ...fileConfig,
      saml: {
        ...candidate,
        allowed_email_domains: saml.allowed_email_domains,
        ...('admin_emails' in candidate ? { admin_emails: saml.admin_emails } : {}),
      },
    });
  } catch (err) {
    console.error(chalk.red('Could not write ' + configPath + ': ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
  console.log(chalk.green('SAML enabled in ' + configPath + '.'));
  console.log('  IdP: ' + summary);
  console.log('  Allowed email domains: ' + saml.allowed_email_domains.join(', '));
  if (saml.admin_emails.length > 0) console.log('  Team usage admins: ' + saml.admin_emails.join(', '));
  printSpValues(dashboardPortOf(fileConfig));
  console.log(chalk.gray('  SAML works only with an Enterprise licence (check: vigyl license status).'));
  console.log('Restart the daemon to apply: vigyl stop && vigyl start');
  return 0;
}

export async function samlDisable(options: SamlCommandOptions = {}): Promise<number> {
  const configPath = options.configPath ?? resolveConfigPath();
  try {
    if (!fs.existsSync(configPath)) {
      console.log(chalk.gray('No ' + path.basename(configPath) + ' at ' + configPath + '; nothing to disable.'));
      return 0;
    }
    const fileConfig = readConfigJson(configPath);
    writeConfig(configPath, { ...fileConfig, saml: { ...blockOf(fileConfig, 'saml'), enabled: false } });
  } catch (err) {
    console.error(chalk.red('Could not update ' + configPath + ': ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
  console.log('SAML disabled in ' + configPath + '. SAML sessions end when the daemon restarts.');
  console.log('Restart the daemon to apply: vigyl stop && vigyl start');
  return 0;
}
