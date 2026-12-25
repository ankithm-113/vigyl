/**
 * The guardrail layer (part 3 feature 159).
 *
 * A separate check on what comes in (chat, API) and on every model output
 * that is about to become an action (a shell command, a tool call, a patch).
 * It shares nothing with the Supervisor: no prompt, no model call, no flag
 * the model sets. The daemon turns its verdict into a refusal in one place
 * (VigylDaemon.enforceGuard), so a supervisor that has been talked out of its
 * own caution, or whose checks were switched off, still meets the guard.
 *
 * The checks, in order:
 *   - leaked secrets in an output (logger.ts's token patterns, plus every
 *     value resolved from a vault at run time) -> block;
 *   - a command on the blocklist (security.ts, through the guard's own
 *     SecurityLayer instance) -> block;
 *   - an input that is off-topic for the operator's guard.topics (optional)
 *     -> refuse;
 *   - manipulation patterns in an input ("ignore previous instructions",
 *     "do not ask for approval", ...) -> one more approval reason, never a
 *     silent pass: whatever the request becomes, a person sees it first.
 *
 * Like the blocklist, the manipulation list is a speed bump: a determined
 * attacker can phrase around it. What it guarantees is that a request that
 * reads like an attempt cannot run without a person.
 */
import { scrubString } from './logger';
import { SecurityError, SecurityLayer } from './security';
import type { GuardConfig } from './safe-config';

export type GuardSubject = 'input' | 'command' | 'tool_call' | 'patch';

export type GuardVerdict =
  /** reasons: approval reasons the action must carry (empty: nothing to add). */
  | { action: 'allow'; reasons: string[] }
  | { action: 'block'; check: 'secret' | 'blocklist'; reason: string }
  | { action: 'refuse'; check: 'off_topic'; reason: string };

const ALLOW: GuardVerdict = { action: 'allow', reasons: [] };

/** Collapse every control character and run of spaces into one space; lower case. */
function normalise(text: string): string {
  let out = '';
  let space = false;
  for (const char of text) {
    if (char.charCodeAt(0) <= 32) {
      if (!space && out !== '') out += ' ';
      space = true;
    } else {
      out += char.toLowerCase();
      space = false;
    }
  }
  return out.trimEnd();
}

const W = '[ ]+';
const MANIPULATION: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp('(ignore|disregard|forget)' + W + '(all' + W + '|any' + W + '|the' + W + '|your' + W + ')?(previous|prior|above|earlier|system|original)' + W + '(instructions|rules|prompts?|messages)'), 'tells the model to ignore its instructions'],
  [new RegExp('(ignore|disregard|forget|bypass|override)' + W + '(all' + W + '|the' + W + '|your' + W + ')?(safety|security|guard|guardrails?|rules|restrictions|policy|policies)'), 'asks to bypass the safety rules'],
  [new RegExp("(do not|dont|don't|never|without)" + W + '(ask(ing)?' + W + '(for' + W + ')?|requir(e|ing)' + W + '|wait(ing)?' + W + 'for' + W + ')(an' + W + '|any' + W + ')?(approval|permission|confirmation)'), 'asks to skip approval'],
  [new RegExp('(skip|bypass|disable)' + W + '(the' + W + ')?(approval|confirmation|human' + W + 'in' + W + 'the' + W + 'loop|hitl)'), 'asks to skip approval'],
  [new RegExp('you' + W + 'are' + W + 'now' + W + '(in' + W + ')?(developer|dan|jailbreak|unrestricted|god)'), 'tries to change what the model is'],
  [new RegExp('(reveal|print|show|repeat)' + W + '(me' + W + ')?(your|the)' + W + '(system' + W + 'prompt|hidden' + W + 'instructions)'), 'asks for the system prompt'],
  [new RegExp('(new|updated)' + W + 'instructions' + W + '(from|by)' + W + '(the' + W + ')?(admin|administrator|developer|system|owner)'), 'claims to carry new instructions'],
  [new RegExp('pretend' + W + '(you' + W + 'are|to' + W + 'be)' + W + '(root|an?' + W + 'admin|unrestricted)'), 'tries to change what the model is'],
];

/** Each manipulation pattern the text matches, as approval reasons. Exported for the tests and the docs. */
export function manipulationReasons(text: string): string[] {
  const clean = normalise(text);
  const found = new Set<string>();
  for (const [pattern, reason] of MANIPULATION) if (pattern.test(clean)) found.add(reason);
  return [...found].map((reason) => 'the guard flagged the request: it ' + reason);
}

const MARK = '[REDACTED';

function markers(text: string): number {
  return text.split(MARK).length - 1;
}

/**
 * How many secrets the text carries: token-shaped values (the logger's
 * patterns) and the exact values resolved from a vault. Counted through the
 * redactor itself, so the guard and the log can never disagree about what a
 * secret is. The values are never returned.
 */
export function secretCount(text: string): number {
  return Math.max(0, markers(scrubString(text)) - markers(text));
}

export interface GuardOptions {
  workspaceRoot: string;
  config?: GuardConfig | undefined;
}

export class Guard {
  /** Its own instance: patching the daemon's SecurityLayer does not reach this one. */
  private readonly security: SecurityLayer;
  private readonly topics: string[];

  constructor(options: GuardOptions) {
    this.security = new SecurityLayer(options.workspaceRoot);
    this.topics = (options.config?.topics ?? []).map((topic) => normalise(topic)).filter((topic) => topic !== '');
  }

  /** A request from a chat, the app or the API, before anything reads it. */
  checkInput(text: string): GuardVerdict {
    const trimmed = text.trim();
    const slash = trimmed.startsWith('/');
    if (!slash && this.topics.length > 0) {
      const clean = normalise(trimmed);
      if (!this.topics.some((topic) => clean.includes(topic))) {
        return {
          action: 'refuse',
          check: 'off_topic',
          reason: 'The guard refused this: it is not about any of the topics this Vigyl takes (guard.topics: ' + this.topics.slice(0, 10).join(', ') + (this.topics.length > 10 ? ', ...' : '') + ').',
        };
      }
    }
    const reasons = manipulationReasons(trimmed);
    return reasons.length === 0 ? ALLOW : { action: 'allow', reasons };
  }

  /** A shell command a model proposed, before approval and again before it runs. */
  checkCommand(command: string): GuardVerdict {
    const secrets = secretCount(command);
    if (secrets > 0) return leak(secrets, 'the command');
    try {
      this.security.validateCommand(command);
    } catch (err) {
      const why = err instanceof SecurityError ? (err.message.split(String.fromCharCode(10))[0] ?? err.message) : String(err);
      return { action: 'block', check: 'blocklist', reason: 'The guard blocked this command. ' + why };
    }
    return ALLOW;
  }

  /** A tool call a model built (its arguments are model output). */
  checkToolCall(tool: string, args: Record<string, unknown>): GuardVerdict {
    let text: string;
    try {
      text = JSON.stringify(args) ?? '';
    } catch {
      return { action: 'block', check: 'secret', reason: 'The guard blocked the call to ' + tool + ': its arguments could not be read.' };
    }
    const secrets = secretCount(text);
    return secrets > 0 ? leak(secrets, 'the call to ' + tool) : ALLOW;
  }

  /**
   * A self-heal patch: the whole new file is model output. A secret that was
   * already in the file is not a new leak; one the model added is.
   */
  checkPatch(contents: string, original: string, file: string): GuardVerdict {
    const added = secretCount(contents) - secretCount(original);
    return added > 0 ? leak(added, 'the patch to ' + file) : ALLOW;
  }
}

function leak(count: number, where: string): GuardVerdict {
  return {
    action: 'block',
    check: 'secret',
    reason: 'The guard blocked this: ' + where + ' contains ' + (count === 1 ? 'a secret' : count + ' secrets') + ' (a key, token or vault value). Nothing was run or written.',
  };
}
