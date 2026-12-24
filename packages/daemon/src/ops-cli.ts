/**
 * Running an operator's own tool (gitleaks, pg_restore, psql) from the
 * daemon's background checks (Month 15): execFile with an argument array,
 * never a shell; a timeout and an output cap; nothing typed into stdin; and a
 * child environment without Vigyl's own keys. A binary that is not on the
 * PATH is its own answer ('missing'), so callers can say "not installed"
 * instead of failing.
 */
import { execFile } from 'node:child_process';

export const OPS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export type OpsRun =
  | { status: 'ran'; code: number; stdout: string; stderr: string }
  | { status: 'missing' }
  | { status: 'timeout'; seconds: number }
  | { status: 'failed'; message: string };

export interface OpsRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes?: number;
}

/** Vigyl's credentials. gitleaks and the Postgres tools need none of them. */
const WITHHELD = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'TELEGRAM_BOT_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_SIGNING_SECRET',
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_SERVICE_ACCOUNT_FILE',
]);

export function opsChildEnv(env: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (WITHHELD.has(name)) continue;
    if (name.startsWith('VIGYL_')) continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) if (value !== undefined) out[name] = value;
  return out;
}

/** A non-zero exit is a result, not a failure: gitleaks uses 1 for "leaks found". */
export function runOps(bin: string, args: readonly string[], options: OpsRunOptions): Promise<OpsRun> {
  const seconds = Math.max(1, Math.round(options.timeoutMs / 1000));
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBytes ?? OPS_MAX_OUTPUT_BYTES,
        killSignal: 'SIGKILL',
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 'ran', code: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
        if (failure.code === 'ENOENT') resolve({ status: 'missing' });
        else if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ status: 'failed', message: bin + ' printed too much output; stopped.' });
        else if (failure.killed || failure.signal === 'SIGKILL') resolve({ status: 'timeout', seconds });
        else if (typeof failure.code === 'number') resolve({ status: 'ran', code: failure.code, stdout, stderr });
        else resolve({ status: 'failed', message: 'Could not run ' + bin + '.' });
      },
    );
    child.stdin?.end();
  });
}

/** The last line a tool printed, clipped, for a one-line reason. Never a whole output. */
export function lastLine(text: string, max = 200): string {
  const NL = String.fromCharCode(10);
  const lines = text.split(NL).map((line) => line.trim()).filter((line) => line !== '');
  const last = lines[lines.length - 1] ?? '';
  let clean = '';
  for (const char of last) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) clean += char;
  }
  return clean.length > max ? clean.slice(0, max) + '...' : clean;
}
