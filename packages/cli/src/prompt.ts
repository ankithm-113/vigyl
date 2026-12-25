/**
 * Every question the CLI asks at the terminal goes through here.
 *
 * Why: `vigyl plugin enable x < /dev/null` crashed with ERR_USE_AFTER_CLOSE.
 * inquirer 8 registers a process 'exit' handler (onForceClose); when stdin
 * ends, readline closes, the event loop empties, and that handler calls
 * rl.pause() on the closed interface. Any prompt could do it in a script, a
 * pipe or CI. So: no terminal, a stdin that closes mid-question, Ctrl-C and any
 * prompt error all come back as "no answer", never as an exception, and a
 * safety confirmation with no answer is a no.
 */
import { PassThrough, Writable, type Readable } from 'node:stream';
import chalk from 'chalk';
import inquirer from 'inquirer';

export type NoAnswerReason = 'no_terminal' | 'closed' | 'cancelled' | 'error';
export type PromptResult<T> = { answered: true; value: T } | { answered: false; reason: NoAnswerReason };

export const NOT_CONFIRMED = 'Not confirmed: nothing changed (use --yes in scripts where the command offers it)';

type TerminalInput = Readable & { isTTY?: boolean };

/** Where questions are read from and written to. Tests swap it. */
export interface PromptTerminal {
  input: () => TerminalInput;
  output: () => NodeJS.WritableStream;
}

const realTerminal: PromptTerminal = { input: () => process.stdin, output: () => process.stdout };
let terminal: PromptTerminal = realTerminal;

/** Replace the terminal (tests); no argument restores the real one. */
export function setPromptTerminal(next?: PromptTerminal): void {
  terminal = next ?? realTerminal;
}

/** Whether stdin is an interactive terminal (through the same seam as the questions). */
export function stdinIsTTY(): boolean {
  return terminal.input().isTTY === true;
}

/** A terminal whose stdin is a TTY that closes before anyone answers (tests). */
export function closedTerminal(): PromptTerminal {
  return {
    input: () => {
      const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
      stream.isTTY = true;
      stream.end();
      return stream;
    },
    output: () => new Writable({ write: (_chunk, _encoding, done) => done() }),
  };
}

export interface Question {
  type: 'input' | 'password' | 'confirm';
  message: string;
  default?: string | boolean;
  mask?: string;
  validate?: (value: string) => true | string;
}

/** The parts of inquirer's PromptUI used here (not in its type definitions). */
interface PromptUi {
  rl?: NodeJS.EventEmitter;
  onForceClose?: () => void;
  close?: () => void;
}

/** Ask one question. Never throws: no terminal, a closed stdin, Ctrl-C and errors are "no answer". */
export async function ask<T>(question: Question): Promise<PromptResult<T>> {
  const input = terminal.input();
  if (input.isTTY !== true) return { answered: false, reason: 'no_terminal' };

  let pending: Promise<{ value: T }> & { ui?: PromptUi };
  try {
    // The real stdin/stdout, or a test stream: inquirer only needs the stream parts.
    const streams = { input, output: terminal.output() } as unknown as inquirer.StreamOptions;
    const promptModule = inquirer.createPromptModule(streams);
    pending = promptModule<{ value: T }>([{ ...question, name: 'value' } as inquirer.DistinctQuestion]) as unknown as typeof pending;
  } catch {
    return { answered: false, reason: 'error' };
  }

  return new Promise<PromptResult<T>>((resolve) => {
    let settled = false;
    const finish = (result: PromptResult<T>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const ui = pending.ui;
    const rl = ui?.rl;
    if (ui !== undefined && rl !== undefined) {
      const forceClose = ui.onForceClose;
      // Ctrl-C: inquirer would kill the process with SIGINT; answer "cancelled" instead.
      if (forceClose !== undefined) rl.removeListener('SIGINT', forceClose);
      rl.on('SIGINT', () => {
        finish({ answered: false, reason: 'cancelled' });
        try {
          ui.close?.();
        } catch {
          // already closed
        }
      });
      rl.once('close', () => {
        // The handler that crashed: it must not run on a closed readline.
        if (forceClose !== undefined) process.removeListener('exit', forceClose);
        // An answered prompt closes readline too, a few microtasks before its
        // answer resolves; wait a turn so a real answer wins.
        setImmediate(() => finish({ answered: false, reason: 'closed' }));
      });
    }
    pending.then(
      (answers) => finish({ answered: true, value: answers.value }),
      () => finish({ answered: false, reason: 'error' }),
    );
  });
}

/** Free text (or a hidden secret). Undefined when there was no answer. */
export async function askText(
  message: string,
  options: { default?: string; secret?: boolean; validate?: (value: string) => true | string } = {},
): Promise<string | undefined> {
  const result = await ask<string>({
    type: options.secret === true ? 'password' : 'input',
    message,
    ...(options.secret === true ? { mask: '*' } : {}),
    ...(options.default === undefined ? {} : { default: options.default }),
    ...(options.validate === undefined ? {} : { validate: options.validate }),
  });
  return result.answered ? String(result.value ?? '') : undefined;
}

/** A y/n question. Undefined when there was no answer (the default is NOT used then). */
export async function askYesNo(message: string, defaultValue: boolean): Promise<boolean | undefined> {
  const result = await ask<boolean>({ type: 'confirm', message, default: defaultValue });
  return result.answered ? result.value === true : undefined;
}

/** Say that a safety confirmation got no answer. */
export function notConfirmed(): void {
  console.error(chalk.yellow(NOT_CONFIRMED));
}

/** A safety confirmation as y/N. No answer is a no, and says so. */
export async function confirmYesNo(question: string): Promise<boolean> {
  const answer = await askYesNo(question, false);
  if (answer === undefined) {
    notConfirmed();
    return false;
  }
  return answer;
}

/**
 * "Type yes to ...": only the word yes is a yes. No answer (undefined from the
 * prompt, or a prompt that throws) is a no, and says so.
 */
export async function confirmTypedYes(
  question: string,
  prompt?: (message: string) => Promise<string | undefined>,
): Promise<boolean> {
  let answer: string | undefined;
  try {
    answer = await (prompt ?? ((message: string) => askText(message)))(question);
  } catch {
    answer = undefined;
  }
  if (answer === undefined) {
    notConfirmed();
    return false;
  }
  return answer.trim().toLowerCase() === 'yes';
}
