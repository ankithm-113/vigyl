/**
 * `vigyl shell` (part 2, feature 106): ask the local daemon what went wrong,
 * with one key, after a command fails. No phone needed.
 *
 *   vigyl shell init zsh|bash|fish   print the snippet to add to your rc file
 *   vigyl shell setup                make a read-only key for it (saved 0600)
 *   vigyl shell explain ...          what the key binding runs
 *
 * What the snippet does, and does not do:
 *   - It remembers the last command and its exit code, in shell variables.
 *     Nothing is sent until you press the key (Alt-v by default); there is
 *     no hook that sends anything by itself.
 *   - Output is captured only when you set VIGYL_SHELL_CAPTURE=1 before the
 *     snippet runs (zsh and bash). Then the last ~50 lines since the previous
 *     prompt go too; otherwise only the command and exit code.
 *   - It never evals anything: the answer is printed as text.
 *   - The key is read from a file that must be mode 0600 and yours
 *     (~/.vigyl/shell-key, or VIGYL_SHELL_KEY_FILE); it is a commands:read key
 *     that can explain but cannot run anything.
 *   - The request goes only to the daemon's REST API on this machine
 *     (POST /v1/commands/explain on 127.0.0.1).
 *   - Not on Windows: the snippets are for zsh, bash and fish on macOS and
 *     Linux, and are guarded so an MSYS/Cygwin shell skips them.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ApiKeyStore,
  ConfigError,
  DEFAULT_API_PORT,
  FAILURE_LIMITS,
  lastLines,
  loadConfig,
  type VigylConfig,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const ESC = String.fromCharCode(27);
const Q = "'";

export const SHELLS = ['zsh', 'bash', 'fish'] as const;
export type ShellName = (typeof SHELLS)[number];

export function isShellName(value: string): value is ShellName {
  return (SHELLS as readonly string[]).includes(value);
}

/** The key binding: Alt plus one lower-case letter. "v" by default. */
export function isBindingLetter(value: string): boolean {
  return value.length === 1 && value >= 'a' && value <= 'z';
}

export function defaultKeyFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['VIGYL_SHELL_KEY_FILE'];
  if (override !== undefined && override.trim() !== '') return override;
  return path.join(os.homedir(), '.vigyl', 'shell-key');
}

/** Alt-<letter> as each shell spells it in its bind command: backslash, e, letter. */
function altKey(letter: string): string {
  return BS + 'e' + letter;
}

const HEADER = [
  '# Vigyl shell integration. Press Alt-<key> after a failed command to ask the',
  '# local Vigyl daemon what went wrong. Nothing is sent until you press it.',
  '# Output capture is OFF unless VIGYL_SHELL_CAPTURE=1 is set before this runs.',
  '# Key file: ~/.vigyl/shell-key (mode 0600; make it with: vigyl shell setup).',
];

function zshSnippet(letter: string): string {
  return [
    '# >>> vigyl shell integration (zsh) >>>',
    ...HEADER,
    'if [[ "$OSTYPE" != msys* && "$OSTYPE" != cygwin* ]]; then',
    '  typeset -g __vigyl_last_cmd="" __vigyl_last_status=0 __vigyl_out_from=0 __vigyl_out_to=0 __vigyl_capture_file=""',
    '  if [[ "${VIGYL_SHELL_CAPTURE:-0}" == 1 ]]; then',
    '    __vigyl_capture_file="$(mktemp "${TMPDIR:-/tmp}/vigyl-shell.XXXXXX")" && chmod 600 "$__vigyl_capture_file" &&',
    '      exec > >(tee -a "$__vigyl_capture_file") 2>&1',
    '  fi',
    '  __vigyl_preexec() { __vigyl_last_cmd="$1" }',
    '  __vigyl_precmd() {',
    '    __vigyl_last_status=$?',
    '    if [[ -n "$__vigyl_capture_file" && -f "$__vigyl_capture_file" ]]; then',
    '      __vigyl_out_from=$__vigyl_out_to',
    '      __vigyl_out_to=$(wc -c < "$__vigyl_capture_file" | tr -d " ")',
    '    fi',
    '  }',
    '  autoload -Uz add-zsh-hook',
    '  add-zsh-hook preexec __vigyl_preexec',
    '  precmd_functions=(__vigyl_precmd ${precmd_functions[@]})',
    '  __vigyl_explain() {',
    '    zle -I',
    '    if [[ -z "$__vigyl_last_cmd" ]]; then print -r -- "vigyl: no command to explain yet"; return; fi',
    '    if [[ "$__vigyl_last_status" -eq 0 ]]; then print -r -- "vigyl: the last command succeeded"; return; fi',
    '    local -a capture',
    '    capture=()',
    '    if [[ -n "$__vigyl_capture_file" ]]; then capture=(--output-file "$__vigyl_capture_file" --from "$__vigyl_out_from" --to "$__vigyl_out_to"); fi',
    '    command vigyl shell explain --shell zsh --exit "$__vigyl_last_status" "${capture[@]}" -- "$__vigyl_last_cmd"',
    '    zle reset-prompt',
    '  }',
    '  zle -N __vigyl_explain',
    '  bindkey ' + Q + altKey(letter) + Q + ' __vigyl_explain',
    'fi',
    '# <<< vigyl shell integration (zsh) <<<',
    '',
  ].join(NL);
}

function bashSnippet(letter: string): string {
  return [
    '# >>> vigyl shell integration (bash) >>>',
    ...HEADER,
    'if [[ "$OSTYPE" != msys* && "$OSTYPE" != cygwin* && $- == *i* ]]; then',
    '  __vigyl_last_cmd="" __vigyl_last_status=0 __vigyl_out_from=0 __vigyl_out_to=0 __vigyl_capture_file=""',
    '  if [[ "${VIGYL_SHELL_CAPTURE:-0}" == 1 ]]; then',
    '    __vigyl_capture_file="$(mktemp "${TMPDIR:-/tmp}/vigyl-shell.XXXXXX")" && chmod 600 "$__vigyl_capture_file" &&',
    '      exec > >(tee -a "$__vigyl_capture_file") 2>&1',
    '  fi',
    '  __vigyl_prompt() {',
    '    __vigyl_last_status=$?',
    '    __vigyl_last_cmd="$(HISTTIMEFORMAT= builtin history 1 | sed -e "s/^ *[0-9]* *//")"',
    '    if [[ -n "$__vigyl_capture_file" && -f "$__vigyl_capture_file" ]]; then',
    '      __vigyl_out_from=$__vigyl_out_to',
    '      __vigyl_out_to=$(wc -c < "$__vigyl_capture_file" | tr -d " ")',
    '    fi',
    '  }',
    '  PROMPT_COMMAND="__vigyl_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    '  __vigyl_explain() {',
    '    if [[ -z "$__vigyl_last_cmd" ]]; then echo "vigyl: no command to explain yet"; return; fi',
    '    if [[ "$__vigyl_last_status" -eq 0 ]]; then echo "vigyl: the last command succeeded"; return; fi',
    '    local -a capture=()',
    '    if [[ -n "$__vigyl_capture_file" ]]; then capture=(--output-file "$__vigyl_capture_file" --from "$__vigyl_out_from" --to "$__vigyl_out_to"); fi',
    '    command vigyl shell explain --shell bash --exit "$__vigyl_last_status" "${capture[@]}" -- "$__vigyl_last_cmd"',
    '  }',
    '  bind -x ' + Q + '"' + altKey(letter) + '": __vigyl_explain' + Q,
    'fi',
    '# <<< vigyl shell integration (bash) <<<',
    '',
  ].join(NL);
}

function fishSnippet(letter: string): string {
  return [
    '# >>> vigyl shell integration (fish) >>>',
    ...HEADER,
    '# fish: output capture is not supported; only the command and exit code are sent.',
    'switch (uname -s 2>/dev/null)',
    '  case "MINGW*" "MSYS*" "CYGWIN*"',
    '    # Windows shells: not supported.',
    '  case "*"',
    '    set -g __vigyl_last_cmd ""',
    '    set -g __vigyl_last_status 0',
    '    function __vigyl_postexec --on-event fish_postexec',
    '      set -g __vigyl_last_status $status',
    '      set -g __vigyl_last_cmd $argv[1]',
    '    end',
    '    function __vigyl_explain',
    '      if test -z "$__vigyl_last_cmd"',
    '        echo "vigyl: no command to explain yet"',
    '      else if test "$__vigyl_last_status" -eq 0',
    '        echo "vigyl: the last command succeeded"',
    '      else',
    '        echo',
    '        command vigyl shell explain --shell fish --exit $__vigyl_last_status -- $__vigyl_last_cmd',
    '      end',
    '      commandline -f repaint',
    '    end',
    '    bind ' + altKey(letter) + ' __vigyl_explain',
    'end',
    '# <<< vigyl shell integration (fish) <<<',
    '',
  ].join(NL);
}

/** The snippet for one shell. Pure. */
export function shellSnippet(shell: ShellName, letter = 'v'): string {
  if (!isBindingLetter(letter)) throw new Error('The key is Alt plus one letter a-z.');
  if (shell === 'zsh') return zshSnippet(letter);
  if (shell === 'bash') return bashSnippet(letter);
  return fishSnippet(letter);
}

export interface ShellCommandOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  loadConfig?: () => VigylConfig;
  fetch?: typeof fetch;
  /** uid to compare file owners with; default process.getuid(). */
  uid?: number;
}

export function shellInit(shell: string, flags: { key?: string } = {}, options: ShellCommandOptions = {}): number {
  if ((options.platform ?? process.platform) === 'win32') {
    console.error(chalk.red('✗ The shell integration is for zsh, bash and fish on macOS and Linux; Windows is not supported.'));
    return 1;
  }
  if (!isShellName(shell)) {
    console.error(chalk.red('✗ Choose a shell: ' + SHELLS.join(', ') + '.'));
    return 1;
  }
  const letter = flags.key ?? 'v';
  if (!isBindingLetter(letter)) {
    console.error(chalk.red('✗ --key is one letter a-z (the binding is Alt plus that letter).'));
    return 1;
  }
  process.stdout.write(shellSnippet(shell, letter));
  return 0;
}

// ---------------------------------------------------------------------------
// The key file
// ---------------------------------------------------------------------------

/** Read the key: a regular file, yours, mode 0600 (no group or other bits). Checks are skipped on Windows. */
export function readKeyFile(file: string, options: ShellCommandOptions = {}): { key: string } | { error: string } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { error: `No key file at ${file}. Make one with: vigyl shell setup` };
  }
  if (!stat.isFile()) return { error: `${file} is not a regular file (a symlink is refused).` };
  if ((options.platform ?? process.platform) !== 'win32') {
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
    if (uid !== undefined && stat.uid !== uid) return { error: `${file} is not owned by you.` };
    if ((stat.mode & 0o077) !== 0) return { error: `${file} can be read by others. Run: chmod 600 ${file}` };
  }
  const key = fs.readFileSync(file, 'utf-8').trim();
  if (key === '' || key.length > 200 || key.includes(' ')) return { error: `${file} does not hold an API key.` };
  return { key };
}

function withConfig(options: ShellCommandOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch {
    return undefined;
  }
}

/** Create a commands:read key and save it 0600. The key is never printed. */
export function shellSetup(flags: { force?: boolean; keyFile?: string } = {}, options: ShellCommandOptions = {}): number {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const file = flags.keyFile ?? defaultKeyFile(options.env);
  if (fs.existsSync(file) && flags.force !== true) {
    console.error(chalk.red(`✗ ${file} already exists. Use --force to replace it (revoke the old key with vigyl api-key revoke).`));
    return 1;
  }
  const created = new ApiKeyStore(config.workspace_root).create({ name: 'shell (' + os.hostname().slice(0, 40) + ')', scopes: ['commands:read'] });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, created.key + NL, { encoding: 'utf-8', mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, file);
  console.log(chalk.green(`✓ Saved a read-only API key (${created.record.id}, commands:read) to ${file} (0600).`));
  console.log('  It can ask for explanations; it cannot run anything.');
  if (!config.api.enabled) console.log(chalk.yellow('  The REST API is off: set api.enabled to true in vigyl.config.json and restart the daemon.'));
  console.log('  Next: vigyl shell init zsh >> ~/.zshrc   (or bash / fish), then open a new shell.');
  return 0;
}

// ---------------------------------------------------------------------------
// explain: what the key binding runs
// ---------------------------------------------------------------------------

/** Remove terminal escape sequences and control bytes other than newline and tab. */
export function stripTerminalCodes(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    const code = char.charCodeAt(0);
    if (char === ESC) {
      // CSI: ESC [ ... final byte in @ to ~.
      if (text[i + 1] === '[') {
        let j = i + 2;
        while (j < text.length && !((text.charCodeAt(j) >= 64 && text.charCodeAt(j) <= 126))) j += 1;
        i = j;
      } else {
        i += 1;
      }
      continue;
    }
    if (code === 13) continue;
    if ((code < 32 && code !== 10 && code !== 9) || code === 127) continue;
    out += char;
  }
  return out;
}

/** The daemon's explain URL, on loopback only. VIGYL_API_URL may change the port, never the host. */
export function explainUrl(config: VigylConfig | undefined, env: NodeJS.ProcessEnv = process.env): string | { error: string } {
  const override = env['VIGYL_API_URL'];
  if (override !== undefined && override.trim() !== '') {
    let url: URL;
    try {
      url = new URL(override);
    } catch {
      return { error: 'VIGYL_API_URL is not a URL.' };
    }
    const host = url.hostname.split('[').join('').split(']').join('');
    if (url.protocol !== 'http:' || (host !== '127.0.0.1' && host !== '::1') || url.username !== '' || url.password !== '') {
      return { error: 'VIGYL_API_URL must be http on this machine (127.0.0.1 or ::1): the shell sends only to the local daemon.' };
    }
    return url.origin + '/v1/commands/explain';
  }
  const port = config?.api.port ?? DEFAULT_API_PORT;
  return 'http://127.0.0.1:' + port + '/v1/commands/explain';
}

/** The captured output between two byte offsets, last 50 lines, cleaned. Only from a file of yours. */
export function readCapture(file: string, from: number, to: number, options: ShellCommandOptions = {}): string | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return undefined;
    if ((options.platform ?? process.platform) !== 'win32') {
      const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
      if (uid !== undefined && stat.uid !== uid) return undefined;
    }
    const end = Math.min(Number.isFinite(to) && to > 0 ? to : stat.size, stat.size);
    const start = Math.max(0, Math.min(Number.isFinite(from) ? from : 0, end), end - 256 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(end - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = lastLines(stripTerminalCodes(buffer.toString('utf-8')).trimEnd(), FAILURE_LIMITS.outputLines).trim();
      return text === '' ? undefined : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export interface ShellExplainFlags {
  shell?: string;
  exit?: string;
  outputFile?: string;
  from?: string;
  to?: string;
  keyFile?: string;
}

export async function shellExplain(commandWords: readonly string[], flags: ShellExplainFlags, options: ShellCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const command = commandWords.join(' ').trim();
  if (command === '') {
    console.error(chalk.red('✗ No command to explain.'));
    return 1;
  }
  const exitCode = Number(flags.exit ?? '1');
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
    console.error(chalk.red('✗ --exit is 0 to 255.'));
    return 1;
  }
  const key = readKeyFile(flags.keyFile ?? defaultKeyFile(env), options);
  if ('error' in key) {
    console.error(chalk.red('✗ ' + key.error));
    return 1;
  }
  const url = explainUrl(withConfig(options), env);
  if (typeof url !== 'string') {
    console.error(chalk.red('✗ ' + url.error));
    return 1;
  }
  const body: Record<string, unknown> = {
    command: command.slice(0, FAILURE_LIMITS.commandChars),
    exit_code: exitCode,
    ...(flags.shell !== undefined && (SHELLS as readonly string[]).includes(flags.shell) ? { client: flags.shell } : {}),
  };
  if (flags.outputFile !== undefined) {
    const captured = readCapture(flags.outputFile, Number(flags.from ?? '0'), Number(flags.to ?? '0'), options);
    if (captured !== undefined) body['output'] = captured;
  }

  console.log(chalk.gray('vigyl: asking the local daemon (nothing is run)...'));
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    console.error(chalk.red('✗ Could not reach the daemon at ' + url + '. Is it running with api.enabled set to true?'));
    return 1;
  }
  let answer: Record<string, unknown> = {};
  try {
    answer = (await response.json()) as Record<string, unknown>;
  } catch {
    answer = {};
  }
  if (!response.ok) {
    const message = typeof answer['message'] === 'string' ? answer['message'] : 'HTTP ' + response.status;
    console.error(chalk.red('✗ ' + message));
    return 1;
  }
  const text = typeof answer['explanation'] === 'string' ? answer['explanation'] : '';
  // Printed as text, never evaluated.
  process.stdout.write(stripTerminalCodes(text) + NL);
  return 0;
}
