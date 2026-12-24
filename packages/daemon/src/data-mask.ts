/**
 * Data masking (part 2, feature 84).
 *
 * Personal data in a tool result, an alert or a prompt is replaced with a
 * placeholder that keeps the shape the model needs: an email keeps its first
 * letter and its whole domain (j***@example.com), a card keeps its last four
 * digits ([card ****4242]), a phone its last two, an IPv4 address its first
 * octet. Replacements never contain a quote, a backslash or a control
 * character, so masked JSON is still JSON.
 *
 * Built in: emails, card-like numbers (13 to 19 digits that pass the Luhn
 * check and start like a card network, so a millisecond timestamp is left
 * alone), JWTs; phones and IPv4 addresses are opt-in. Operators add their own
 * rules in `data_mask.rules`: each pattern is a string compiled with
 * new RegExp (never eval), length-capped, checked when the config loads.
 *
 * Applied in three places, each one line in its module:
 *   - McpHub.callTool (mcp-guy.ts): every tool result, before it reaches the
 *     model, Telegram, Slack or the app;
 *   - cleanAlertString (alerts.ts): every alert to the app;
 *   - createProvider (llm.ts): what is sent to the model, except the requests
 *     whose text is turned into an action (UNMASKED_SCHEMAS): a patch would
 *     write the placeholder into a file, and a command or tool call built from
 *     the operator's own words would act on the placeholder instead of the
 *     real value. Tool results inside those requests were already masked at
 *     the hub.
 */
import { z } from 'zod';

import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';

const NAME = new RegExp('^[a-z0-9][a-z0-9_-]{0,39}$');
const FLAGS = new RegExp('^[imsu]{0,4}$');

function compiles(rule: { pattern: string; flags: string }): boolean {
  try {
    new RegExp(rule.pattern, 'g' + rule.flags);
    return true;
  } catch {
    return false;
  }
}

/** A replacement keeps JSON valid: no quote, backslash or control character. */
function safeReplacement(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 32 || char === '"' || char === String.fromCharCode(92)) return false;
  }
  return true;
}

export const MaskRuleSchema = z
  .object({
    name: z.string().regex(NAME, 'lowercase letters, digits, - and _ (max 40)'),
    /** A JavaScript regular expression, as a string. */
    pattern: z.string().min(1).max(500),
    /** Extra flags: i, m, s, u. g is always on. */
    flags: z.string().regex(FLAGS, 'only i, m, s and u').default(''),
    replacement: z.string().max(100).refine(safeReplacement, 'no quotes, backslashes or control characters').default('[masked]'),
  })
  .strict()
  .refine(compiles, { error: 'the pattern is not a valid regular expression' });

export const DataMaskConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    emails: z.boolean().default(true),
    cards: z.boolean().default(true),
    jwts: z.boolean().default(true),
    phones: z.boolean().default(false),
    ips: z.boolean().default(false),
    /** Mask what is sent to the model too (tool results are masked at the hub either way). */
    llm: z.boolean().default(true),
    rules: z.array(MaskRuleSchema).max(50).default([]),
  })
  .strict();

export type DataMaskConfig = z.infer<typeof DataMaskConfigSchema>;
export type MaskRule = z.infer<typeof MaskRuleSchema>;

/** Above this a text is masked in slices, so one huge string cannot pin a regular expression. */
export const MASK_SLICE_CHARS = 256 * 1024;

const EMAIL = new RegExp('([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@((?:[A-Za-z0-9-]+[.])+[A-Za-z]{2,63})', 'g');
const CARD = new RegExp('(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])', 'g');
const JWT = new RegExp('eyJ[A-Za-z0-9_-]{4,}[.]eyJ[A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]*', 'g');
const PHONE = new RegExp('(?<![0-9A-Za-z+])(?:[+][0-9]{1,3}[ .-]?)?(?:[(][0-9]{2,4}[)][ .-]?|[0-9]{2,4}[ .-])[0-9]{3,4}[ .-][0-9]{3,4}(?![0-9])', 'g');
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
const IPV4 = new RegExp('(?<![0-9.])(' + OCTET + ')[.]' + OCTET + '[.]' + OCTET + '[.]' + OCTET + '(?![0-9]|[.][0-9])', 'g');

/** The Luhn checksum every payment card number passes. */
export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function digitsOf(text: string): string {
  let out = '';
  for (const char of text) if (char >= '0' && char <= '9') out += char;
  return out;
}

interface CompiledRule {
  pattern: RegExp;
  replacement: string;
}

export class DataMasker {
  private readonly rules: CompiledRule[];

  constructor(readonly config: DataMaskConfig) {
    this.rules = config.rules.map((rule) => ({ pattern: new RegExp(rule.pattern, 'g' + rule.flags), replacement: rule.replacement }));
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  mask(text: string): string {
    if (!this.config.enabled || text.length === 0) return text;
    if (text.length <= MASK_SLICE_CHARS) return this.maskSlice(text);
    let out = '';
    for (let i = 0; i < text.length; i += MASK_SLICE_CHARS) out += this.maskSlice(text.slice(i, i + MASK_SLICE_CHARS));
    return out;
  }

  private maskSlice(input: string): string {
    let text = input;
    const c = this.config;
    if (c.jwts) text = text.replace(JWT, '[jwt]');
    if (c.emails) text = text.replace(EMAIL, (_all, first: string, domain: string) => first + '***@' + domain);
    if (c.cards) {
      text = text.replace(CARD, (match) => {
        const digits = digitsOf(match);
        if (digits.length < 13 || digits.length > 19 || !'23456'.includes(digits.charAt(0)) || !luhn(digits)) return match;
        return '[card ****' + digits.slice(-4) + ']';
      });
    }
    if (c.phones) {
      text = text.replace(PHONE, (match) => {
        const digits = digitsOf(match);
        return digits.length >= 9 && digits.length <= 15 ? '[phone **' + digits.slice(-2) + ']' : match;
      });
    }
    if (c.ips) text = text.replace(IPV4, (_all, first: string) => first + '.x.x.x');
    for (const rule of this.rules) {
      rule.pattern.lastIndex = 0;
      text = text.replace(rule.pattern, () => rule.replacement);
    }
    return text;
  }
}

export const DEFAULT_DATA_MASK: DataMaskConfig = DataMaskConfigSchema.parse({});

let active = new DataMasker(DEFAULT_DATA_MASK);

/** Set the daemon's masker from `data_mask` (undefined means the defaults). */
export function configureDataMask(config: DataMaskConfig | undefined): void {
  active = new DataMasker(config ?? DEFAULT_DATA_MASK);
}

export function activeDataMask(): DataMasker {
  return active;
}

export function maskText(text: string): string {
  return active.mask(text);
}

/** A tool result with every text part masked; the same object when nothing changed. */
export function maskToolResult<T extends { content: Array<{ text?: string }> }>(result: T): T {
  if (!active.enabled || !Array.isArray(result?.content)) return result;
  let changed = false;
  const content = result.content.map((part) => {
    if (typeof part?.text !== 'string') return part;
    const text = active.mask(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...result, content } : result;
}

/** Requests whose text becomes an action; see the file comment. */
export const UNMASKED_SCHEMAS: ReadonlySet<string> = new Set(['patch_proposal', 'parsed_command', 'tool_choice', 'agent_step', 'schedule_spec']);

/**
 * The provider with masking on what it sends. Made with Object.create, so
 * `instanceof`, `name` and `model` still answer as the provider itself does.
 */
export function maskingProvider<P extends LlmProvider>(provider: P): P {
  const wrapped = Object.create(provider) as P;
  Object.defineProperty(wrapped, 'structured', {
    value: <S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> => {
      const masker = active;
      if (!masker.enabled || !masker.config.llm || UNMASKED_SCHEMAS.has(req.schemaName)) return provider.structured(req);
      return provider.structured({ ...req, system: masker.mask(req.system), user: masker.mask(req.user) });
    },
  });
  return wrapped;
}
