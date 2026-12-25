/**
 * The config blocks of part 2 "Security and trust" (features 97-101). Every
 * block is optional and read with defaults; everything that watches or bans
 * is OFF until the operator turns it on. config.ts imports this file, which
 * imports only zod, so no import cycle reaches it.
 */
import { z } from 'zod';

const AbsolutePath = z.string().min(1).max(4096).refine((value) => value.startsWith('/') || new RegExp('^[A-Za-z]:').test(value), {
  error: 'must be an absolute path',
});

/** Feature 97: the SSH and login watcher. */
export const LoginWatchConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** How often the auth log is read. */
    interval_seconds: z.number().int().min(10).max(3600).default(60),
    /** Linux: auth log files to read; empty means /var/log/auth.log or /var/log/secure, whichever exists, else the journal. */
    files: z.array(AbsolutePath).max(8).default([]),
    /** Linux: systemd units read with journalctl when no file is readable. */
    journal_units: z.array(z.string().regex(new RegExp('^[A-Za-z0-9@._-]{1,128}$')).refine((unit) => !unit.startsWith('-'))).max(4).default(['ssh', 'sshd']),
    brute_force: z
      .object({
        /** This many failed logins from one address... */
        failures: z.number().int().min(2).max(1000).default(5),
        /** ...within this many minutes is brute force. */
        window_minutes: z.number().int().min(1).max(1440).default(10),
      })
      .strict()
      .prefault({}),
    odd_login: z
      .object({
        /** A new address or /24 for a user is flagged once the user has a first login on record. */
        new_network: z.boolean().default(true),
        /** Hours outside the user's usual window are flagged only after this many days of history. */
        history_days: z.number().int().min(1).max(365).default(14),
      })
      .strict()
      .prefault({}),
    /** Offer a ban (an approval in the app) with a brute-force alert. */
    propose_ban: z.boolean().default(true),
  })
  .strict();
export type LoginWatchConfig = z.infer<typeof LoginWatchConfigSchema>;

export const BAN_BACKENDS = ['auto', 'nftables', 'ufw', 'pf', 'windows'] as const;
export type BanBackendName = (typeof BAN_BACKENDS)[number];

/** Feature 98: bans. Proposed and approved in the app; automatic only when enabled, above a high threshold. */
export const AutoBanConfigSchema = z
  .object({
    /** Ban without asking, ONLY for brute force at or above `threshold`. Off by default. */
    enabled: z.boolean().default(false),
    threshold: z
      .object({
        failures: z.number().int().min(10).max(10_000).default(30),
        window_minutes: z.number().int().min(1).max(1440).default(10),
      })
      .strict()
      .prefault({}),
    /** Every ban expires after this many hours. */
    duration_hours: z.number().int().min(1).max(720).default(24),
    /** Addresses or CIDR ranges that can never be banned. */
    allow: z.array(z.string().min(2).max(64)).max(256).default([]),
    /** Private, loopback and link-local addresses are never banned unless this is true. */
    ban_private: z.boolean().default(false),
    backend: z.enum(BAN_BACKENDS).default('auto'),
  })
  .strict();
export type AutoBanConfig = z.infer<typeof AutoBanConfigSchema>;

/** Features 99 and 100: ports, firewall and config file drift. */
export const DriftConfigSchema = z
  .object({
    ports: z
      .object({
        enabled: z.boolean().default(false),
        interval_seconds: z.number().int().min(30).max(86_400).default(300),
      })
      .strict()
      .prefault({}),
    firewall: z
      .object({
        enabled: z.boolean().default(false),
        interval_seconds: z.number().int().min(30).max(86_400).default(300),
      })
      .strict()
      .prefault({}),
    config: z
      .object({
        /** Check the files added with `vigyl drift add`. */
        enabled: z.boolean().default(true),
        interval_seconds: z.number().int().min(60).max(86_400).default(900),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type DriftConfig = z.infer<typeof DriftConfigSchema>;

/** Feature 101: what the junior and contractor roles may run without an admin. */
export const SafeModeConfigSchema = z
  .object({
    /**
     * Allowed beyond read-only actions: a regular expression over the command
     * (policy.json's pattern rules), or "tool:<name>" for one MCP tool.
     */
    allow: z.array(z.string().min(1).max(500)).max(100).default([]),
    /** Read-only actions are allowed too (the default). */
    allow_read: z.boolean().default(true),
    /** Who approves everything else: policy approver entries. */
    escalate_to: z.array(z.string().min(1).max(256)).min(1).max(8).default(['role:admin']),
  })
  .strict();
export type SafeModeConfig = z.infer<typeof SafeModeConfigSchema>;
