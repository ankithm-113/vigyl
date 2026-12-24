/**
 * `vigyl audit` — read, check and export the audit log in
 * <workspace>/.vigyl/audit. Nothing here writes to the log or changes it.
 *
 *   verify   recompute the hash chain; exit 1 at the first break
 *   list     entries, newest last, filtered by --type, --actor, --since
 *   export   --format csv|jsonl to stdout or --out; CSV cells that a
 *            spreadsheet would run as a formula are prefixed with a quote
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  AUDIT_EVENT_TYPES,
  AuditLog,
  ConfigError,
  isAuditEventType,
  loadConfig,
  parseAuditTime,
  toCsv,
  toJsonl,
  type AuditEntry,
  type AuditFilter,
  type VigylConfig,
} from '@vigylx/daemon';

export interface AuditCommandOptions {
  loadConfig?: () => VigylConfig;
  /** Where export output goes when --out is not given (tests). */
  write?: (text: string) => void;
}

const NL = String.fromCharCode(10);

function openLog(options: AuditCommandOptions): AuditLog | undefined {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    return new AuditLog({ stateDir: path.join(config.workspace_root, '.vigyl') });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function filterFrom(flags: { type?: string; actor?: string; since?: string; until?: string }): AuditFilter | string {
  const filter: AuditFilter = {};
  if (flags.type !== undefined) {
    if (!isAuditEventType(flags.type)) return 'Unknown --type. One of: ' + AUDIT_EVENT_TYPES.join(', ');
    filter.type = flags.type;
  }
  if (flags.actor !== undefined) filter.actor = flags.actor;
  if (flags.since !== undefined) {
    const since = parseAuditTime(flags.since);
    if (since === undefined) return '--since must be a date (2026-12-01) or an ISO time.';
    filter.since = since;
  }
  if (flags.until !== undefined) {
    const until = parseAuditTime(flags.until, true);
    if (until === undefined) return '--until must be a date (2026-12-31) or an ISO time.';
    filter.until = until;
  }
  return filter;
}

/** One line per entry for the terminal. The detail is JSON, already redacted when written. */
export function formatEntry(entry: AuditEntry): string {
  const detail = Object.keys(entry.detail).length === 0 ? '' : ' ' + chalk.gray(JSON.stringify(entry.detail));
  const target = entry.target === '' ? '' : ' ' + entry.target;
  return (
    chalk.gray(String(entry.seq).padStart(5) + ' ' + entry.at) + ' ' + entry.type.padEnd(20) + ' ' +
    entry.outcome.padEnd(8) + ' ' + chalk.white(entry.actor) + target + detail
  );
}

export function auditVerify(options: AuditCommandOptions = {}): number {
  const log = openLog(options);
  if (log === undefined) return 1;
  const result = log.verify();
  if (result.files.length === 0) {
    console.log(chalk.gray('No audit log yet (' + log.dir + ').'));
    return 0;
  }
  if (result.ok) {
    const range = result.checked === 0 ? 'no entries' : 'entries ' + result.firstSeq + ' to ' + result.lastSeq;
    console.log(chalk.green('✓ Audit log intact: ' + range + ' in ' + result.files.length + ' file(s).'));
    return 0;
  }
  const at = result.break;
  console.error(chalk.red('✗ Audit log broken at entry ' + (at?.seq ?? '?') + ': ' + (at?.reason ?? 'unknown')));
  if (at !== undefined) console.error(chalk.gray('  ' + path.join(log.dir, at.file) + ', line ' + at.line));
  console.error(chalk.gray('  ' + result.checked + ' entries before it check out.'));
  return 1;
}

export function auditList(
  flags: { type?: string; actor?: string; since?: string; limit?: string } = {},
  options: AuditCommandOptions = {},
): number {
  const filter = filterFrom(flags);
  if (typeof filter === 'string') {
    console.error(chalk.red('✗ ' + filter));
    return 1;
  }
  const limit = flags.limit === undefined ? 50 : Number.parseInt(flags.limit, 10);
  if (!Number.isInteger(limit) || limit < 1) {
    console.error(chalk.red('✗ --limit must be a whole number above 0.'));
    return 1;
  }
  const log = openLog(options);
  if (log === undefined) return 1;
  const entries = log.list(filter);
  if (entries.length === 0) {
    console.log(chalk.gray('No matching audit entries.'));
    return 0;
  }
  const shown = entries.slice(-limit);
  for (const entry of shown) console.log(formatEntry(entry));
  if (shown.length < entries.length) {
    console.log(chalk.gray(NL + '  Showing the last ' + shown.length + ' of ' + entries.length + '. Use --limit for more.'));
  }
  return 0;
}

export function auditExport(
  flags: { format?: string; since?: string; until?: string; type?: string; actor?: string; out?: string } = {},
  options: AuditCommandOptions = {},
): number {
  const format = flags.format ?? 'jsonl';
  if (format !== 'csv' && format !== 'jsonl') {
    console.error(chalk.red('✗ --format must be csv or jsonl.'));
    return 1;
  }
  const filter = filterFrom(flags);
  if (typeof filter === 'string') {
    console.error(chalk.red('✗ ' + filter));
    return 1;
  }
  const log = openLog(options);
  if (log === undefined) return 1;
  const entries = log.list(filter);
  const text = format === 'csv' ? toCsv(entries) : toJsonl(entries);
  if (flags.out !== undefined) {
    try {
      // 'wx': never overwrite a file by accident; owner-only like the log itself.
      fs.writeFileSync(flags.out, text, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      console.error(chalk.red('✗ Could not write ' + flags.out + ': ' + (err as Error).message));
      return 1;
    }
    console.error(chalk.green('✓ ' + entries.length + ' entries written to ' + flags.out));
    return 0;
  }
  (options.write ?? ((chunk: string) => process.stdout.write(chunk)))(text);
  return 0;
}
