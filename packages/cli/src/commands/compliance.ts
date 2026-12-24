/**
 * `vigyl compliance export --from <date> --to <date> [--out dir] [--no-zip]`
 * (Month 15, feature 48). Writes an evidence folder and a .zip of it; see
 * compliance-export.ts for what is in it. Secrets in the config are scrubbed
 * from every record by value as well as by shape.
 */
import chalk from 'chalk';
import {
  ConfigError,
  exportCompliance,
  loadConfig,
  parseAuditTime,
  secretValues,
  type VigylConfig,
} from '@vigylx/daemon';

export interface ComplianceCommandOptions {
  loadConfig?: () => VigylConfig;
  now?: () => Date;
}

export interface ComplianceExportFlags {
  from?: string;
  to?: string;
  out?: string;
  zip?: boolean;
}

export function complianceExport(flags: ComplianceExportFlags, options: ComplianceCommandOptions = {}): number {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const from = flags.from === undefined ? undefined : parseAuditTime(flags.from);
  const to = flags.to === undefined ? undefined : parseAuditTime(flags.to, true);
  if (from === undefined || to === undefined) {
    console.error(chalk.red('✗ Give --from and --to as dates (2026-10-01) or ISO times.'));
    return 1;
  }
  if (from > to) {
    console.error(chalk.red('✗ --from must be on or before --to.'));
    return 1;
  }
  try {
    const result = exportCompliance({
      workspaceRoot: config.workspace_root,
      from: new Date(from),
      to: new Date(to),
      ...(flags.out === undefined ? {} : { outDir: flags.out }),
      secrets: secretValues(config),
      channels: { telegramChatIds: config.telegram.allowed_chat_ids, slackUserIds: config.slack?.allowed_user_ids ?? [] },
      zip: flags.zip !== false,
      actor: 'owner',
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    console.log(chalk.green('✓ Evidence written to ' + result.folder));
    if (result.zip !== undefined) console.log('  zip: ' + result.zip);
    console.log('  ' + result.counts.auditEntries + ' audit entries, ' + result.counts.approvals + ' approval events, ' + result.counts.grants + ' grants');
    console.log(result.chain.ok ? '  audit chain: intact' : chalk.red('  audit chain: BROKEN (see audit-chain.json; vigyl audit verify)'));
    console.log(chalk.gray('  Evidence for an auditor, not a certification: README.md maps each file to SOC 2 and ISO 27001 headings.'));
    return result.chain.ok ? 0 : 1;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
}
