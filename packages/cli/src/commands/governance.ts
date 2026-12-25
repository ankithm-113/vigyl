/**
 * `vigyl governance export --from <date> --to <date> [--format json|csv|zip]
 * [--out dir] [--allow-broken-chain]` (part 3 feature 190) and
 * `vigyl audit show <seq> [--trail]` (feature 191).
 *
 * The export verifies the audit hash chain first and refuses, with exit 1,
 * when it is broken; see governance-export.ts. Records, not compliance.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  AuditLog,
  ConfigError,
  GOVERNANCE_FORMATS,
  GovernanceChainError,
  TrailStore,
  exportGovernance,
  formatTrail,
  isTrailRef,
  loadConfig,
  parseAuditTime,
  secretValues,
  type GovernanceFormat,
  type VigylConfig,
} from '@vigylx/daemon';

export interface GovernanceCommandOptions {
  loadConfig?: () => VigylConfig;
  now?: () => Date;
  write?: (text: string) => void;
}

export interface GovernanceExportFlags {
  from?: string;
  to?: string;
  format?: string;
  out?: string;
  allowBrokenChain?: boolean;
}

function load(options: GovernanceCommandOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

export function governanceExport(flags: GovernanceExportFlags, options: GovernanceCommandOptions = {}): number {
  const config = load(options);
  if (config === undefined) return 1;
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
  const format = (flags.format ?? 'zip') as GovernanceFormat;
  if (!(GOVERNANCE_FORMATS as readonly string[]).includes(format)) {
    console.error(chalk.red('✗ --format must be json, csv or zip.'));
    return 1;
  }
  try {
    const result = exportGovernance({
      workspaceRoot: config.workspace_root,
      from: new Date(from),
      to: new Date(to),
      format,
      ...(flags.out === undefined ? {} : { outDir: flags.out }),
      secrets: secretValues(config),
      settings: config as unknown as Record<string, unknown>,
      actor: 'owner',
      ...(flags.allowBrokenChain === true ? { allowBrokenChain: true } : {}),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    if (result.broken) console.error(chalk.red('✗ AUDIT CHAIN BROKEN: the pack is marked BROKEN (see chain.json; vigyl audit verify).'));
    else console.log(chalk.green('✓ AI governance evidence written to ' + result.folder));
    if (result.zip !== undefined) console.log('  zip: ' + result.zip);
    console.log('  ' + result.counts.actions + ' actions, ' + result.counts.approvals + ' approvals, ' + result.counts.models + ' models, ' + result.counts.incidents + ' incident entries, ' + result.counts.trails + ' reasoning trails');
    console.log(result.broken ? chalk.red('  audit chain: BROKEN') : '  audit chain: verified intact');
    console.log(chalk.gray('  Records, not compliance and not legal advice: see README.md and docs/AI-GOVERNANCE-STATUS.md.'));
    return result.broken ? 1 : 0;
  } catch (err) {
    if (err instanceof GovernanceChainError) {
      console.error(chalk.red('✗ ' + err.message));
      return 1;
    }
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
}

/** `vigyl audit show <seq> [--trail]`: one entry, and the reasoning trail its trailRef names. */
export function auditShow(seqText: string, flags: { trail?: boolean }, options: GovernanceCommandOptions = {}): number {
  const write = options.write ?? ((text: string) => console.log(text));
  const config = load(options);
  if (config === undefined) return 1;
  const seq = Number(seqText);
  if (!Number.isInteger(seq) || seq < 1) {
    console.error(chalk.red('✗ Give the entry number (seq) from vigyl audit list.'));
    return 1;
  }
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const entry = new AuditLog({ stateDir }).entries().find((item) => item.seq === seq);
  if (entry === undefined) {
    console.error(chalk.red('✗ No audit entry ' + seq + '.'));
    return 1;
  }
  write(JSON.stringify(entry, null, 2));
  if (flags.trail !== true) return 0;
  const ref = entry.detail['trailRef'];
  if (!isTrailRef(ref)) {
    write('No reasoning trail for this entry (it was not written inside a request, or governance.trail is off).');
    return 0;
  }
  const trail = new TrailStore({ stateDir, retentionDays: config.governance?.trail?.retention_days }).load(ref);
  if (trail === undefined) {
    write('The reasoning trail ' + ref + ' is gone (past governance.trail.retention_days, or removed).');
    return 0;
  }
  write('');
  write(formatTrail(trail));
  return 0;
}
