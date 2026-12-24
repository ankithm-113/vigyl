import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

const PlanSchema = z.enum(['free', 'pro', 'team', 'enterprise']);
const IsoDateSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

// Printable text only, as the billing server checks it: no control characters.
function printable(value: string): boolean {
  if (value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

function httpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** An MSP client org's branding (Month 16), from the licence reply. */
const BrandingSchema = z.object({
  display_name: z.string().min(1).max(80).refine(printable),
  logo_url: z.string().max(512).refine(httpsUrl).optional(),
  accent_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});
const OrgSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().min(1).max(80).refine(printable),
});
const CreditsSchema = z.object({ total: z.number().int().nonnegative().max(1_000_000_000) });
const ExpertRequestSchema = z.object({
  id: z.string().regex(/^xr_[0-9a-f]{16}$/),
  expert: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), name: z.string().min(1).max(80).refine(printable) }),
  scope: z.string().min(1).max(140),
  minutes: z.number().int().min(1).max(480),
});
const DetailsSchema = z.object({
  plan: PlanSchema,
  validUntil: IsoDateSchema,
  // null means unlimited, and only an Enterprise licence may say so: a PRO or
  // TEAM reply with null seats is malformed, never a free upgrade.
  seats: z.number().int().positive().nullable().optional(),
  teamId: z.string().optional(),
  // Month 16, all optional. A malformed value is dropped rather than failing
  // the reply: a bad logo URL must never take a paid plan away.
  org: OrgSchema.optional().catch(undefined),
  branding: BrandingSchema.optional().catch(undefined),
  plugins: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(500).optional().catch(undefined),
  // Part 2 feature 109: a pay-as-you-go credits key's total (bought minus
  // refunded). The daemon subtracts its own use. Dropped when malformed.
  credits: CreditsSchema.optional().catch(undefined),
  // Part 2 feature 112: expert sessions the owner asked for in the portal,
  // waiting for approval here. Dropped when malformed.
  expert_requests: z.array(ExpertRequestSchema).max(10).optional().catch(undefined),
});
const unlimitedOnlyForEnterprise = (details: { plan: Plan; seats?: number | null }): boolean =>
  details.seats !== null || details.plan === 'enterprise';
// Invalid licences intentionally return only { valid: false }; do not require paid details.
const ReplySchema = z.discriminatedUnion('valid', [
  z.object({ valid: z.literal(false) }),
  DetailsSchema.extend({ valid: z.literal(true) }),
]).refine((reply) => !reply.valid || unlimitedOnlyForEnterprise(reply));
// A 0.5.0 cache file (pro or team, integer seats) still parses unchanged.
const LicenseSchema = DetailsSchema.partial({ validUntil: true }).extend({
  cachedAt: z.iso.datetime(),
}).refine((status) => (status.plan === 'free' || status.validUntil !== undefined) &&
  unlimitedOnlyForEnterprise(status));
const UsageSchema = z.object({
  month: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/),
  commandCount: z.number().int().nonnegative(),
  lastReset: z.iso.datetime(),
  // Part 2 feature 109: this month's commands paid with a credit.
  creditCommands: z.number().int().nonnegative().optional(),
});
// Never reset: credits do not expire, so their use is counted for good.
const CreditUseSchema = z.object({ used: z.number().int().nonnegative() });

export type Plan = z.infer<typeof PlanSchema>;
export type Branding = z.infer<typeof BrandingSchema>;
export type RefreshResult = 'valid' | 'invalid' | 'unavailable' | 'malformed' | 'none';
export type PluginCheckout = { ok: true; url: string } | { ok: false; message: string };
export type LicenseStatus = z.infer<typeof LicenseSchema>;
export type UsageRecord = z.infer<typeof UsageSchema>;
export type ExpertRequest = z.infer<typeof ExpertRequestSchema>;

/** Part 2 feature 114: counts only, sent with the licence check of an MSP client server. */
export interface HealthSummary {
  open_incidents: number;
  failed_checks: number;
}

export interface BillingOptions {
  stateDir: string;
  billingUrl: string;
  fetch?: typeof fetch;
  now?: () => Date;
  freeLimit?: number;
  /** Part 2 feature 114: sent only while this server runs on an MSP client licence. */
  healthSummary?: () => HealthSummary | undefined;
}

export type CommandAllowance = { allowed: true } | { allowed: false; message: string };
export interface UsageSummary {
  plan: Plan;
  used: number;
  limit: number | null;
  month: string;
  resetsInDays: number;
  validUntil?: string;
  keyHint?: string;
  /** Part 2 feature 109: credits left, when this is a credits key. */
  credits?: number;
}

export interface ActivationResult {
  success: boolean;
  message: string;
}

type Validation =
  | { kind: 'valid'; status: LicenseStatus }
  | { kind: 'invalid' | 'unavailable' | 'malformed' };

const DAY_MS = 24 * 60 * 60 * 1000;
const validKey = (key: string): boolean =>
  key.length >= 8 && key.length <= 200 && !/[^A-Za-z0-9_-]/.test(key);

function readJson<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function privateWrite(file: string, value: string): void {
  fs.writeFileSync(file, value, { mode: 0o600 });
  // chmod also repairs permissions on an existing file. Windows ignores POSIX modes.
  fs.chmodSync(file, 0o600);
}

export class BillingManager {
  private readonly licensePath: string;
  private readonly keyPath: string;
  private readonly usagePath: string;
  private readonly creditsPath: string;
  private creditUse: { used: number } = { used: 0 };
  private readonly request: typeof fetch;
  private readonly now: () => Date;
  private readonly freeLimit: number;
  private status: LicenseStatus;
  private usage: UsageRecord;
  private keyHint: string | undefined;

  constructor(private readonly options: BillingOptions) {
    this.licensePath = path.join(options.stateDir, 'license.json');
    this.keyPath = path.join(options.stateDir, 'license.key');
    this.usagePath = path.join(options.stateDir, 'usage.json');
    this.creditsPath = path.join(options.stateDir, 'credits.json');
    this.request = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.freeLimit = options.freeLimit ?? 100;
    this.status = this.freeStatus();
    this.usage = this.emptyUsage();
  }

  async init(): Promise<void> {
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    this.usage = readJson(this.usagePath, UsageSchema) ?? this.emptyUsage();
    this.creditUse = readJson(this.creditsPath, CreditUseSchema) ?? { used: 0 };
    this.resetUsageIfNewMonth();
    await this.loadAndValidateLicense();
  }

  /**
   * The order is fixed: a paid plan never counts; then the free monthly
   * quota; then pay-as-you-go credits (part 2 feature 109); then blocked.
   */
  checkCommandAllowed(): CommandAllowance {
    this.resetUsageIfNewMonth();
    if (this.effectivePlan() !== 'free' || this.usage.commandCount < this.freeLimit || this.creditsRemaining() > 0) {
      return { allowed: true };
    }
    const hadCredits = this.status.credits !== undefined;
    return {
      allowed: false,
      message: [
        `Free tier limit reached (${this.freeLimit} commands this month)` + (hadCredits ? ' and no command credits left.' : '.'),
        `Resets in ${this.daysUntilReset()} days.`,
        'Upgrade at vigyl.dev/pricing, buy command credits at vigyl.dev/credits, or if you already have a key: vigyl license activate <key>',
      ].join(String.fromCharCode(10)),
    };
  }

  recordCommand(): void {
    this.resetUsageIfNewMonth();
    // Past the free quota on the free plan, the command is paid with a credit.
    const paidWithCredit = this.effectivePlan() === 'free' && this.usage.commandCount >= this.freeLimit &&
      this.creditsRemaining() > 0;
    this.usage.commandCount++;
    if (paidWithCredit) {
      this.usage.creditCommands = (this.usage.creditCommands ?? 0) + 1;
      this.creditUse.used++;
      this.saveCredits();
    }
    this.saveUsage();
  }

  /** Credits left on a credits key: its total minus what this server used. Never below zero. */
  creditsRemaining(): number {
    const total = this.effectivePlan() === 'free' ? this.status.credits?.total : undefined;
    return total === undefined ? 0 : Math.max(0, total - this.creditUse.used);
  }

  /** Part 2 feature 112: expert sessions waiting for this owner's approval, from the last licence check. */
  expertRequests(): ExpertRequest[] {
    return this.effectivePlan() === 'free' ? [] : (this.status.expert_requests ?? []).map((request) => ({ ...request, expert: { ...request.expert } }));
  }

  /**
   * Part 2 feature 114: re-validate an MSP client licence so its counts
   * reach the MSP's board. Does nothing for any other licence.
   */
  async reportHealth(): Promise<RefreshResult | 'skipped'> {
    if (this.status.org === undefined) return 'skipped';
    return this.refresh();
  }

  /**
   * Give back a command that ran nothing because Vigyl itself said no (the
   * model's refusal, or the security policy). Found on the Month 4 phone
   * test: a refusal used up one of three free commands.
   */
  refundCommand(): void {
    this.resetUsageIfNewMonth();
    if (this.usage.commandCount === 0) return;
    // The last command was paid with a credit when it ran past the free quota.
    if ((this.usage.creditCommands ?? 0) > 0 && this.usage.commandCount > this.freeLimit && this.creditUse.used > 0) {
      this.usage.creditCommands = (this.usage.creditCommands ?? 0) - 1;
      this.creditUse.used--;
      this.saveCredits();
    }
    this.usage.commandCount--;
    this.saveUsage();
  }

  /** Seats the licence allows; null means unlimited (Enterprise). */
  seatLimit(): number | null {
    switch (this.effectivePlan()) {
      case 'free': return 1;
      case 'pro': return this.status.seats ?? 1;
      case 'team': return this.status.seats ?? 10;
      case 'enterprise': return null;
    }
  }

  getUsageSummary(): UsageSummary {
    this.resetUsageIfNewMonth();
    const plan = this.effectivePlan();
    return {
      plan,
      used: this.usage.commandCount,
      limit: plan === 'free' ? this.freeLimit : null,
      month: this.usage.month,
      resetsInDays: this.daysUntilReset(),
      ...(this.status.validUntil === undefined ? {} : { validUntil: this.status.validUntil }),
      ...(this.keyHint === undefined ? {} : { keyHint: this.keyHint }),
      ...(plan === 'free' && this.status.credits !== undefined ? { credits: this.creditsRemaining() } : {}),
    };
  }

  /**
   * The client org's branding when this server runs on an MSP client licence
   * (Month 16), while its plan is in force; undefined otherwise.
   */
  branding(): Branding | undefined {
    const branding = this.effectivePlan() === 'free' ? undefined : this.status.branding;
    return branding === undefined ? undefined : { ...branding };
  }

  /** Paid plugins this licence has bought, while its plan is in force. */
  purchasedPlugins(): string[] {
    return this.effectivePlan() === 'free' ? [] : [...(this.status.plugins ?? [])];
  }

  /**
   * Validate the saved key now, ignoring the day-long cache: a plugin bought a
   * minute ago must be seen. Handles each outcome as start-up does.
   */
  async refresh(): Promise<RefreshResult> {
    const key = this.savedKey();
    if (key === undefined) return 'none';
    const result = await this.validate(key);
    if (result.kind === 'valid') {
      this.saveLicense(key, result.status);
    } else if (result.kind === 'invalid') {
      fs.rmSync(this.licensePath, { force: true });
      fs.rmSync(this.keyPath, { force: true });
      this.status = this.freeStatus();
      this.keyHint = undefined;
    }
    return result.kind;
  }

  /** A Stripe Checkout URL for a paid plugin, for the saved licence. Nothing is charged here. */
  async pluginCheckout(plugin: string): Promise<PluginCheckout> {
    const key = this.savedKey();
    if (key === undefined) return { ok: false, message: 'Activate a licence first: vigyl license activate <key>' };
    let reply: Response;
    let data: unknown;
    try {
      reply = await this.request(`${this.options.billingUrl}/checkout/plugin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plugin, key }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      data = await reply.json();
    } catch {
      return { ok: false, message: 'Could not reach the billing server. Try again later.' };
    }
    const url = data && typeof data === 'object' ? (data as Record<string, unknown>).url : undefined;
    if (reply.ok && typeof url === 'string' && httpsUrl(url)) return { ok: true, url };
    switch (reply.status) {
      case 409: return { ok: false, message: 'This licence has already bought ' + plugin + '.' };
      case 403: return { ok: false, message: 'Your licence is not valid. Check it with: vigyl license status' };
      case 400: return { ok: false, message: plugin + ' is not sold by this billing server.' };
      case 404: return { ok: false, message: 'This billing server sells no plugins.' };
      default: return { ok: false, message: 'Could not start the checkout. Try again later.' };
    }
  }

  /**
   * What the licence check reports back (part 2): credits used, for a credits
   * key, so a refund takes back only unused ones; and, for an MSP client
   * licence only, two counts for its MSP's board. Never hostnames or text.
   */
  private reports(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (this.status.credits !== undefined || this.creditUse.used > 0) out.credits_used = this.creditUse.used;
    if (this.status.org !== undefined) {
      try {
        const summary = this.options.healthSummary?.();
        if (summary !== undefined) {
          out.health_summary = {
            open_incidents: Math.max(0, Math.trunc(summary.open_incidents)),
            failed_checks: Math.max(0, Math.trunc(summary.failed_checks)),
          };
        }
      } catch {
        // A failing count must never stop the licence check.
      }
    }
    return out;
  }

  private saveCredits(): void {
    privateWrite(this.creditsPath, JSON.stringify(this.creditUse, null, 2));
  }

  private savedKey(): string | undefined {
    try {
      const key = fs.readFileSync(this.keyPath, 'utf8').trim();
      return validKey(key) ? key : undefined;
    } catch {
      return undefined;
    }
  }

  async activateLicense(key: string): Promise<ActivationResult> {
    key = key.trim();
    if (!validKey(key)) {
      return { success: false, message: 'Invalid license key format: use 8-200 letters, digits, underscores or hyphens.' };
    }
    const result = await this.validate(key);
    switch (result.kind) {
      case 'invalid':
        return { success: false, message: 'Invalid or expired license key.' };
      case 'unavailable':
        return { success: false, message: 'Could not reach billing server. Try again later.' };
      case 'malformed':
        return { success: false, message: 'Billing server returned an invalid response.' };
      case 'valid':
        try {
          // The guide saved the status but forgot the key, making renewal impossible.
          this.saveLicense(key, result.status);
        } catch {
          return { success: false, message: 'Could not save license files.' };
        }
        if (result.status.plan === 'free' && result.status.credits !== undefined) {
          return {
            success: true,
            message: `Activated command credits: ${this.creditsRemaining()} left. They are used after the free monthly commands and do not expire.`,
          };
        }
        return {
          success: true,
          message: `Activated ${result.status.plan.toUpperCase()} plan. Valid until ${result.status.validUntil}.`,
        };
    }
  }

  private async validate(key: string): Promise<Validation> {
    const signal = AbortSignal.timeout(10_000);
    let reply: Response;
    try {
      reply = await this.request(`${this.options.billingUrl}/license/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, ...this.reports() }),
        signal,
        redirect: 'error',
      });
    } catch {
      // Do not include exception text: some clients include request contents.
      return { kind: 'unavailable' };
    }
    if (reply.status >= 500) return { kind: 'unavailable' };

    let data: unknown;
    try {
      data = await reply.json();
    } catch (err) {
      // A connection may fail after headers arrive, while the body is read.
      const unavailable = signal.aborted || err instanceof TypeError;
      return { kind: unavailable ? 'unavailable' : 'malformed' };
    }
    const parsed = ReplySchema.safeParse(data);
    if (!parsed.success) return { kind: 'malformed' };
    if (!parsed.data.valid) return { kind: 'invalid' };
    const { valid: _, ...details } = parsed.data;
    if (Date.parse(details.validUntil) <= this.now().getTime()) {
      return { kind: 'invalid' };
    }
    if (!reply.ok) return { kind: 'malformed' };
    return { kind: 'valid', status: { ...details, cachedAt: this.now().toISOString() } };
  }

  private async loadAndValidateLicense(): Promise<void> {
    this.status = this.freeStatus();
    this.keyHint = undefined;
    const saved = readJson(this.licensePath, LicenseSchema);
    if (!saved) return;
    let key: string;
    try {
      key = fs.readFileSync(this.keyPath, 'utf8').trim();
    } catch {
      return;
    }
    if (!validKey(key)) return;

    this.keyHint = '*'.repeat(key.length - 4) + key.slice(-4);
    const age = this.now().getTime() - Date.parse(saved.cachedAt);
    if (age >= 0 && age < DAY_MS) {
      this.status = saved;
      return;
    }
    const result = await this.validate(key);
    if (result.kind === 'valid') {
      this.saveLicense(key, result.status);
    } else if (result.kind === 'unavailable') {
      // Offline tolerance is not a grace period beyond the local expiry date.
      this.status = saved;
    } else if (result.kind === 'invalid') {
      fs.rmSync(this.licensePath, { force: true });
      fs.rmSync(this.keyPath, { force: true });
      this.keyHint = undefined;
    }
    // Malformed responses cannot grant a plan. Leave stale files for a retry.
  }

  private saveLicense(key: string, status: LicenseStatus): void {
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    privateWrite(this.keyPath, key);
    privateWrite(this.licensePath, JSON.stringify(status, null, 2));
    this.status = status;
    this.keyHint = '*'.repeat(key.length - 4) + key.slice(-4);
  }

  private effectivePlan(): Plan {
    const expiry = this.status.validUntil;
    return expiry !== undefined && Date.parse(expiry) <= this.now().getTime()
      ? 'free'
      : this.status.plan;
  }

  private freeStatus(): LicenseStatus {
    return { plan: 'free', cachedAt: this.now().toISOString() };
  }

  /**
   * Credits left, read from the saved files without a network call, for
   * `vigyl status`. Undefined when this is not a credits key.
   */
  static readCredits(stateDir: string): number | undefined {
    const saved = readJson(path.join(stateDir, 'license.json'), LicenseSchema);
    if (saved === undefined || saved.plan !== 'free' || saved.credits === undefined) return undefined;
    const use = readJson(path.join(stateDir, 'credits.json'), CreditUseSchema) ?? { used: 0 };
    return Math.max(0, saved.credits.total - use.used);
  }

  private emptyUsage(): UsageRecord {
    const now = this.now().toISOString();
    return { month: now.slice(0, 7), commandCount: 0, lastReset: now };
  }

  private resetUsageIfNewMonth(): void {
    if (this.usage.month !== this.now().toISOString().slice(0, 7)) {
      this.usage = this.emptyUsage();
      this.saveUsage();
    }
  }

  private saveUsage(): void {
    privateWrite(this.usagePath, JSON.stringify(this.usage, null, 2));
  }

  private daysUntilReset(): number {
    const now = this.now();
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    return Math.ceil((next - now.getTime()) / DAY_MS);
  }
}
