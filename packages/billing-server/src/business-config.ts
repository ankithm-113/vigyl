import { readFileSync } from 'node:fs';

// Settings for part 2 features 109-112: credit packs, the student and
// open-source programme, affiliates and the expert directory. Each one is off
// unless its own variables are set, and a bad value turns only that feature
// off (with a warning that never echoes the value), never the licence server.

export interface CreditPack {
  // The pack's name in requests and pages: its credit count as text ("500").
  id: string;
  credits: number;
  stripePrice: string;
}

export interface ProgramsConfig {
  // Extra student email domains on top of .edu and .ac.<country>.
  studentDomains: string[];
  // Approve an open-source application at once when GitHub says the user
  // has admin or maintain permission on the repo. Default on.
  ossAutoApprove: boolean;
}

export interface AffiliateConfig {
  // The affiliate's share of each referred payment, in basis points (2000 = 20%).
  shareBps: number;
  // For how many months after the referred checkout payments count.
  months: number;
}

export interface Expert {
  id: string;
  name: string;
  skills: string[];
  // Free text such as "USD 120 / hour". Nothing is charged from it.
  rate: string;
}

export interface BusinessConfig {
  creditPacks: CreditPack[];
  programs?: ProgramsConfig;
  affiliate?: AffiliateConfig;
  experts: Expert[];
}

export const MAX_PACK_CREDITS = 1_000_000;
export const MAX_EXPERTS = 200;
const PRICE_ID = new RegExp('^[A-Za-z0-9_]{1,200}$');
const DOMAIN = new RegExp('^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$');
const EXPERT_ID = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');

// Printable text only, as msp.ts checks display names.
export function isPrintable(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || !value.length || value.length > max || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

/** CREDIT_PACKS="500:price_a,2000:price_b". Throws a fixed message on anything else. */
export function parseCreditPacks(value: string | undefined): CreditPack[] {
  const packs: CreditPack[] = [];
  for (const entry of (value ?? '').split(',').map(part => part.trim()).filter(Boolean)) {
    const at = entry.indexOf(':');
    const count = at > 0 ? entry.slice(0, at) : '';
    const price = at > 0 ? entry.slice(at + 1) : '';
    const credits = Number(count);
    if (/[^0-9]/.test(count) || !Number.isSafeInteger(credits) || credits < 1 || credits > MAX_PACK_CREDITS ||
        !PRICE_ID.test(price)) {
      throw new Error('each entry must be <credits>:<Stripe price id>, credits 1-' + MAX_PACK_CREDITS);
    }
    if (packs.some(pack => pack.credits === credits || pack.stripePrice === price)) {
      throw new Error('each pack needs its own credit count and its own price');
    }
    packs.push({ id: String(credits), credits, stripePrice: price });
  }
  return packs;
}

export function parseDomains(value: string | undefined): string[] {
  const domains: string[] = [];
  for (const entry of (value ?? '').split(',').map(part => part.trim().toLowerCase()).filter(Boolean)) {
    if (!DOMAIN.test(entry) || entry.length > 253) throw new Error('each entry must be a domain name such as uni.example');
    if (!domains.includes(entry)) domains.push(entry);
  }
  return domains;
}

/** Throws with a fixed message naming the entry; never echoes its values. */
export function parseExperts(raw: unknown): Expert[] {
  const list = raw && typeof raw === 'object' ? (raw as { experts?: unknown }).experts : undefined;
  if (!Array.isArray(list)) throw new Error('the file has no experts list');
  if (list.length > MAX_EXPERTS) throw new Error('at most ' + MAX_EXPERTS + ' experts');
  const experts: Expert[] = [];
  list.forEach((entry, index) => {
    const value = entry && typeof entry === 'object' ? entry as Record<string, unknown> : undefined;
    if (!value || typeof value.id !== 'string' || !EXPERT_ID.test(value.id)) throw new Error('entry ' + index + ' has an invalid id');
    if (!isPrintable(value.name, 80)) throw new Error('entry ' + index + ' has an invalid name');
    if (!isPrintable(value.rate, 60)) throw new Error('entry ' + index + ' has an invalid rate');
    const skills = value.skills;
    if (!Array.isArray(skills) || skills.length > 20 || !skills.every(skill => isPrintable(skill, 40))) {
      throw new Error('entry ' + index + ' needs skills: up to 20 short texts');
    }
    if (experts.some(expert => expert.id === value.id)) throw new Error('entry ' + index + ' repeats an id');
    experts.push({ id: value.id, name: value.name, skills: [...skills] as string[], rate: value.rate });
  });
  return experts;
}

function percent(value: string | undefined, fallback: number, max: number): number | undefined {
  if (value === undefined || !value.trim()) return fallback;
  const number = Number(value.trim());
  return /[^0-9]/.test(value.trim()) || !Number.isSafeInteger(number) || number < 1 || number > max ? undefined : number;
}

const on = (value: string | undefined) => ['on', 'true', '1', 'yes'].includes((value ?? '').trim().toLowerCase());
const off = (value: string | undefined) => ['off', 'false', '0', 'no'].includes((value ?? '').trim().toLowerCase());

/**
 * Reads the part 2 business settings. `taken` holds every price id already in
 * use (plans and paid plugins): a credit pack may not reuse one.
 */
export function loadBusinessConfig(env: NodeJS.ProcessEnv, taken: string[], portal: boolean): BusinessConfig {
  let creditPacks: CreditPack[] = [];
  try {
    creditPacks = parseCreditPacks(env.CREDIT_PACKS);
    if (creditPacks.some(pack => taken.includes(pack.stripePrice))) {
      throw new Error('a pack price is already a plan or plugin price');
    }
  } catch (error) {
    console.warn('Credit packs disabled: CREDIT_PACKS ' + (error instanceof Error ? error.message : 'is invalid'));
    creditPacks = [];
  }

  let programs: ProgramsConfig | undefined;
  if (on(env.STUDENT_OSS_PROGRAM)) {
    if (!portal) {
      console.warn('Student and open-source programme disabled: it needs the customer portal (GitHub sign-in)');
    } else {
      try {
        programs = { studentDomains: parseDomains(env.STUDENT_DOMAINS), ossAutoApprove: !off(env.OSS_AUTO_APPROVE) };
      } catch (error) {
        console.warn('Student and open-source programme disabled: STUDENT_DOMAINS ' +
          (error instanceof Error ? error.message : 'is invalid'));
      }
    }
  }

  let affiliate: AffiliateConfig | undefined;
  if (on(env.AFFILIATE_PROGRAM)) {
    const share = percent(env.AFFILIATE_SHARE_PERCENT, 20, 50);
    const months = percent(env.AFFILIATE_MONTHS, 12, 60);
    if (!portal) {
      console.warn('Affiliate programme disabled: it needs the customer portal (GitHub sign-in)');
    } else if (share === undefined || months === undefined) {
      console.warn('Affiliate programme disabled: AFFILIATE_SHARE_PERCENT must be 1-50 and AFFILIATE_MONTHS 1-60');
    } else {
      affiliate = { shareBps: share * 100, months };
    }
  }

  let experts: Expert[] = [];
  const expertsPath = env.EXPERTS_PATH?.trim();
  if (expertsPath) {
    if (!portal) {
      console.warn('Expert directory disabled: it needs the customer portal (GitHub sign-in)');
    } else {
      try {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(expertsPath, 'utf8'));
        } catch {
          throw new Error('cannot be read as JSON');
        }
        experts = parseExperts(raw);
      } catch (error) {
        console.warn('Expert directory disabled: EXPERTS_PATH ' + (error instanceof Error ? error.message : 'is invalid'));
      }
    }
  }

  return { creditPacks, ...(programs ? { programs } : {}), ...(affiliate ? { affiliate } : {}), experts };
}
