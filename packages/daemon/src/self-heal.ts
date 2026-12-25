/**
 * The self-healing loop: run -> classify -> patch -> retry.
 *
 * SECURITY. This is the only file in the daemon that writes to disk on the
 * strength of something a language model said, so it is the highest-risk code
 * in the project. Two invariants:
 *
 *   1. Every write goes through applyPatch(), and applyPatch() begins with
 *      SecurityLayer.validatePath(). There is no other fs write in this file.
 *      The build guide instead did
 *          fs.writeFileSync(path.join(workspace_root, patch.filePath), ...)
 *      with no check at all, so a filePath of "../../.ssh/authorized_keys"
 *      wrote successfully. The model does not have to be malicious for that to
 *      happen — it only has to be wrong, and build output (which any
 *      dependency's postinstall script can write to) is part of its prompt.
 *
 *   2. Retries are capped by HARD_MAX_RETRIES regardless of config. A runaway
 *      loop here means repeated LLM spend and repeated overwrites of a real
 *      file, so config can lower the cap but never raise it.
 *
 * Overwritten files are backed up first, so a bad patch is recoverable.
 *
 * Part 3 feature 155: with a PatchVerifier (self_heal.sandbox docker or copy,
 * or a clone-and-test), a proposed patch is NOT written. It is held as
 * pending, laid over the files the model is shown next, and the command is
 * run in the verifier's copy with every pending patch applied. Only when that
 * passes are the pending patches written (through writePrepared, the one
 * write), followed by one confirming run in the real workspace; in 'defer'
 * mode nothing is written at all and the caller gets the pending set to put
 * to a person. A sandbox that cannot run stops the loop with the real
 * workspace untouched.
 *
 * Feature 159: options.checkPatch is the guard's patch check; a block stops
 * the loop before anything is held or written. Feature 160: the task limits
 * (task-limits.ts) are checked at every run and after every model call.
 */
import { guidanceForModel, readRepoGuidance } from './repo-guidance';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';
import { limitHit, type LimitHit } from './task-limits';
import { Monitor, classifyError, type ErrorContext, type ErrorType } from './monitor';
import { SecurityError, SecurityLayer } from './security';
import type { Executor } from './executor';
import { SupervisorError } from './supervisor';
import type { Supervisor, UnvalidatedPatch } from './supervisor';
import type { VigylConfig } from './config';
import type { AgentStateReporter } from './agent-state';
import { LOW_CONFIDENCE } from './confidence';
import { InjectionScope, currentInjectionScope, injectionReason, withInjectionScope } from './injection-shield';
import { compactLines, compactionEnabled } from './compactor';

/** Absolute ceiling on retries. Config may lower this; nothing may raise it. */
export const HARD_MAX_RETRIES = 3;

/** Never read more than this into an LLM prompt as "the relevant source". */
const MAX_CODE_CONTEXT_BYTES = 200_000;
/** A single file larger than this is not shown, and so cannot be patched. */
const MAX_FILE_BYTES = 60_000;
/** How many locally imported files to show alongside the error location. */
const MAX_RELATED_FILES = 5;
/**
 * How many import hops to follow from the error location. A failing test
 * usually sits two hops from the bug (test -> module -> helper); the live
 * cart scenario had the bug at exactly that depth.
 */
const MAX_IMPORT_DEPTH = 3;

// Built from char codes: backslash escapes do not survive saving in this repo.
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const BS = String.fromCharCode(92);

/**
 * Relative module specifiers in require(), import ... from, and import().
 * Only ./ and ../ paths: packages live in node_modules and are never patched.
 */
const LOCAL_IMPORT = new RegExp(
  '(?:require' + BS + '(' + BS + 's*|from' + BS + 's+|import' + BS + 's*' + BS + '(' + BS +
    's*|import' + BS + 's+)([' + "'" + '"])([.]{1,2}/[^' + "'" + '"]+)' + BS + '1',
  'g',
);
const TS_SOURCE_FOR: ReadonlyArray<readonly [string, string]> = [
  ['.js', '.ts'],
  ['.js', '.tsx'],
  ['.mjs', '.mts'],
  ['.cjs', '.cts'],
];
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js'];

/**
 * The source handed to the model, plus the exact set of files it was shown.
 *
 * Patches replace a file wholesale, so the model may only patch a file it saw
 * in full. Handing it a 40-line excerpt and accepting "the complete file" back
 * would silently delete every line it never saw.
 */
export interface CodeContext {
  text: string;
  /** Canonical paths of every file included in full. */
  shown: ReadonlySet<string>;
}

/**
 * Failure kinds a single-file edit cannot fix.
 *
 * A missing dependency needs an install, a permission error needs the operator,
 * and a network error needs the network. Asking for a patch anyway wastes a
 * call and invites the model to invent an edit to an unrelated file — and a
 * wrong patch overwrites something real.
 */
const NOT_PATCHABLE: ReadonlySet<ErrorType> = new Set<ErrorType>([
  'dependency_missing',
  'permission_error',
  'network_error',
  // No edit frees memory or disk. Retrying the same command will not help
  // either, but that is the operator's call, not a patch's.
  'resource_exhausted',
]);

export type StopReason =
  | 'success'
  | 'disabled'
  | 'not_auto_fixable'
  | 'no_patch_offered'
  | 'rate_limited'
  | 'patch_rejected'
  | 'patch_write_failed'
  | 'repeated_failure'
  | 'retries_exhausted'
  /** Feature 155: the sandbox could not run at all; nothing was written. */
  | 'sandbox_unavailable'
  /** Feature 159: the guard blocked the patch. */
  | 'guard_blocked'
  /** Feature 160: a task limit was reached. */
  | 'limit_reached';

/** A patch for a verifier's copy: workspace-relative path, whole new contents. */
export interface VerifierPatch {
  relativePath: string;
  contents: string;
}

/** One run in a sandbox or a clone (features 155, 156), as the self-heal events report it. */
export interface SandboxRun {
  mode: 'docker' | 'copy' | 'clone';
  passed: boolean;
  exitCode: number;
  /** Mapped back to the real workspace's paths. */
  output: string;
  timedOut: boolean;
  durationMs: number;
  /** Set when the sandbox itself could not run (no docker, copy failed): not a verdict on the patch. */
  unavailable?: string;
  /** Clone-and-test: recorded requests replayed, and how many matched. */
  replay?: { total: number; passed: number; failures: string[] };
}

/** Tests a set of patches in a copy of the workspace, never in the workspace itself. */
export interface PatchVerifier {
  readonly mode: SandboxRun['mode'];
  verify(patches: readonly VerifierPatch[], command: string): Promise<SandboxRun>;
}

/** A validated patch, not yet written. */
export interface PendingPatch {
  proposedPath: string;
  resolvedPath: string;
  relativePath: string;
  contents: string;
  explanation: string;
  attempt: number;
  /** sha256 of the real file when the patch was prepared: a commit refuses a file changed since. */
  diskSha256: string;
  confidence?: number;
  why?: string;
}

export interface HealOptions {
  /** Feature 155/156: test every patch here first. */
  verifier?: PatchVerifier;
  /** 'verifier' runs even the first attempt in the copy (clone-and-test); default 'real'. */
  firstRun?: 'real' | 'verifier';
  /** 'defer' never writes: a verified set is returned as `pending` (clone-and-test's approval). Default 'auto'. */
  commit?: 'auto' | 'defer';
  /** Feature 159: the guard's patch check. A string is the block reason. */
  checkPatch?: (contents: string, original: string, file: string) => string | undefined;
  /** The check the verifier runs, when it is not the command itself (clone-and-test's service test). */
  verifyCommand?: string;
}

export interface AppliedPatch {
  /** Path exactly as the model proposed it. */
  proposedPath: string;
  /** Canonical path actually written, after validation. */
  resolvedPath: string;
  explanation: string;
  backupPath: string;
  attempt: number;
  /** The model's score for this fix (feature 63), when it gave one. */
  confidence?: number;
  why?: string;
}

export interface HealResult {
  success: boolean;
  /** How many times the command was run, including the first. */
  attempts: number;
  finalExitCode: number;
  stoppedBecause: StopReason;
  errorType?: ErrorType;
  /** The last error line, for showing a human. */
  message?: string;
  /** Cleaned output of the final run, for showing a human. */
  output: string;
  patches: AppliedPatch[];
  /** Feature 155: every sandbox run, in order. */
  sandbox?: SandboxRun[];
  /** Feature 156 ('defer'): the verified patches waiting for a person. */
  pending?: PendingPatch[];
  /** Feature 160: the limit that stopped it. */
  limit?: LimitHit;
}

export type ProgressReporter = (message: string) => void;

/**
 * Stable identity for a failure, used to notice a patch that changed nothing.
 *
 * Built from the headline message AND the tail of the output. The message
 * alone was not enough: an assertion keeps its message ("total should be
 * 110") while its actual value moves (1100 -> 110.00000000000001), so a patch
 * that made real progress looked like no progress and the loop quit. The
 * detail lines that carry "actual"/"expected" values now count too.
 *
 * Volatile fragments are normalised out first, or every run would look new
 * and the loop would burn all its retries on one unchanged error. npm ends
 * every failure with a path to a fresh, timestamped debug log; test runners
 * print durations; stacks carry pids and epoch millis. Short numbers survive,
 * so a TS error code, a line number or an assertion value still count.
 */
export function errorSignature(context: ErrorContext): string {
  const normalise = (text: string): string =>
    text
      .replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9TZ_:.-]+/g, '<timestamp>')
      .replace(/[0-9]+(?:[.][0-9]+)? ?(?:ms|s)[)]?$/g, '<duration>')
      .replace(/[0-9]{5,}/g, '<number>')
      .trim();
  const detail = context.rawLines
    .slice(-SIGNATURE_TAIL_LINES)
    .map(normalise)
    .filter((line) => line !== '' && !line.includes('<timestamp>'))
    .join('|');
  return `${context.type}::${normalise(context.message)}::${detail}`;
}

/** Output lines, from the end, that contribute to a failure's identity. */
const SIGNATURE_TAIL_LINES = 30;

export class SelfHealingLoop {
  private readonly executor: Executor;
  private readonly supervisor: Supervisor;
  private readonly security: SecurityLayer;
  private readonly config: VigylConfig;
  private readonly maxRetries: number;

  private agentState?: AgentStateReporter;

  /** Report activity to the app's agent pipeline. Optional: works without. */
  attachAgentState(reporter: AgentStateReporter): void {
    this.agentState = reporter;
  }

  private suspects?: (lines: readonly string[]) => Promise<string | undefined>;

  /**
   * Part 3 feature 152: on a failure the loop could not fix, name the likely
   * files and their owners from the repo graph (one progress line). Never
   * part of a prompt, and a failing hook changes nothing.
   */
  attachSuspects(hook: (lines: readonly string[]) => Promise<string | undefined>): void {
    this.suspects = hook;
  }

  constructor(executor: Executor, supervisor: Supervisor, config: VigylConfig) {
    this.executor = executor;
    this.supervisor = supervisor;
    this.config = config;
    this.security = new SecurityLayer(config.workspace_root);

    const configured = config.self_heal.max_retries;
    // Feature 160: limits.retries can lower it too; nothing raises it past the hard 3.
    this.maxRetries = Math.max(0, Math.min(configured, config.limits?.retries ?? HARD_MAX_RETRIES, HARD_MAX_RETRIES));
    if (configured > HARD_MAX_RETRIES) {
      logger.warn('self_heal.max_retries clamped to the hard limit', {
        configured,
        applied: this.maxRetries,
        hardLimit: HARD_MAX_RETRIES,
      });
    }
  }

  /**
   * Run `command`, and on failure try to fix it and run again.
   *
   * Always resolves. A failure the loop could not fix is a HealResult with
   * success:false and a stoppedBecause explaining why, not an exception —
   * callers (Telegram, the CLI) need to report the reason either way.
   */
  async runWithHealing(command: string, onProgress: ProgressReporter, options: HealOptions = {}): Promise<HealResult> {
    const result = await this.runLoop(command, onProgress, options);
    if (!result.success && this.suspects !== undefined && result.stoppedBecause !== 'disabled') {
      try {
        const text = await this.suspects(result.output.split(String.fromCharCode(10)));
        if (text !== undefined && text.trim() !== '') onProgress(text);
      } catch {
        // The report is a courtesy.
      }
    }
    return result;
  }

  private async runLoop(command: string, onProgress: ProgressReporter, options: HealOptions = {}): Promise<HealResult> {
    const patches: AppliedPatch[] = [];
    const seenFailures = new Set<string>();
    const totalRuns = this.maxRetries + 1;
    const verifier = options.verifier;
    const deferred = options.commit === 'defer';
    // Feature 155: patches proven only in the copy so far, and what the model sees for those files.
    const pending: PendingPatch[] = [];
    const overlay = new Map<string, string>();
    const sandbox: SandboxRun[] = [];
    // Pending patches are handed back only with a verified pass (below), never with a failure.
    const extras = (): Pick<HealResult, 'sandbox'> => (sandbox.length === 0 ? {} : { sandbox: [...sandbox] });

    let attempt = 0;
    let lastExitCode = 1;
    let lastOutput = '';
    let lastContext: ErrorContext | undefined;
    let confirmNext = false;

    while (attempt < totalRuns || confirmNext) {
      const hit = limitHit();
      if (hit !== undefined) {
        onProgress('⛔ ' + hit.message);
        return { ...this.failure(attempt, lastExitCode, 'limit_reached', lastContext, patches, lastOutput), ...extras(), limit: hit };
      }
      const confirming = confirmNext;
      confirmNext = false;
      attempt++;

      const monitor = new Monitor();
      const useVerifier = verifier !== undefined && !confirming && (attempt > 1 || options.firstRun === 'verifier');
      let exitCode: number;
      if (useVerifier) {
        onProgress(`🧪 Testing in the ${verifier.mode} sandbox (attempt ${attempt}/${totalRuns}): ${options.verifyCommand ?? command}`);
        const run = await verifier.verify(pending.map((patch) => ({ relativePath: patch.relativePath, contents: patch.contents })), options.verifyCommand ?? command);
        sandbox.push(run);
        lastOutput = run.output;
        if (run.unavailable !== undefined) {
          onProgress(`⚠ The ${verifier.mode} sandbox could not run (${run.unavailable}). Nothing was written to the workspace.`);
          return { ...this.failure(attempt, run.exitCode === 0 ? 1 : run.exitCode, 'sandbox_unavailable', lastContext, patches, run.output), ...extras() };
        }
        onProgress(run.passed ? `✓ The ${verifier.mode} sandbox passed.` : `✗ The ${verifier.mode} sandbox failed (exit ${run.exitCode}${run.timedOut ? ', timed out' : ''}).`);
        if (run.passed) {
          if (deferred) {
            return { success: true, attempts: attempt, finalExitCode: 0, stoppedBecause: 'success', output: run.output, patches, ...extras(), ...(pending.length === 0 ? {} : { pending: [...pending] }) };
          }
          if (pending.length === 0) {
            // Nothing to apply: the command passes in a clean copy (flaky, or fixed meanwhile). Confirm for real.
            confirmNext = true;
            continue;
          }
          const committed = this.commitPending(pending);
          if (typeof committed === 'string') {
            onProgress('✗ ' + committed);
            return { ...this.failure(attempt, 1, 'patch_write_failed', lastContext, patches, run.output), ...extras() };
          }
          for (const applied of committed) {
            patches.push(applied);
            onProgress(`✍ Patched ${applied.proposedPath}: ${applied.explanation}`);
          }
          pending.length = 0;
          overlay.clear();
          confirmNext = true;
          continue;
        }
        exitCode = run.exitCode === 0 ? 1 : run.exitCode;
        monitor.feed(run.output);
        monitor.release();
      } else {
        onProgress(`▶ Running (attempt ${attempt}/${totalRuns}${confirming ? ', confirming the sandboxed fix' : ''}): ${command}`);
        if (this.agentState) monitor.attachAgentState(this.agentState);
        const onData = (chunk: string): void => monitor.feed(chunk);
        this.executor.on('data', onData);

        let result;
        try {
          result = await this.executor.execute(command);
        } finally {
          this.executor.off('data', onData);
          // This run's watching ends; a refused run had none to end, so it
          // cannot idle another run's monitor (found in review).
          monitor.release();
        }

        exitCode = result.exitCode;
        lastOutput = result.cleanOutput;

        if (result.exitCode === 0) {
          monitor.onExit(0);
          onProgress('✓ Success — exit code 0');
          return {
            success: true,
            attempts: attempt,
            finalExitCode: 0,
            stoppedBecause: 'success',
            output: result.cleanOutput,
            patches,
            ...extras(),
          };
        }
      }
      lastExitCode = exitCode;

      // workspaceRoot: the location must be a file inside the workspace, so a
      // stack frame in a global tool or outside the sandbox is never the target.
      let context = monitor.classify(exitCode, this.config.self_heal.context_lines, {
        workspaceRoot: this.security.workspaceRoot,
      });
      // Feature 150: the error scrolled out of the last context_lines lines
      // (cleanup output after it, say). Classify the compacted whole output
      // instead, which keeps every error line. Only when the window found
      // nothing, so a classification that worked before is never changed.
      const budget = this.config.self_heal.context_lines;
      if (compactionEnabled() && context.type === 'unknown' && monitor.lines.length > budget) {
        const compacted = compactLines(monitor.lines, { maxLines: budget, tailLines: Math.max(1, Math.floor(budget / 2)), workspaceRoot: this.security.workspaceRoot });
        const second = classifyError(compacted.lines.filter((line) => !line.startsWith('[vigyl: ')), exitCode, { workspaceRoot: this.security.workspaceRoot });
        if (second.type !== 'unknown') context = { ...second, rawLines: context.rawLines };
      }
      lastContext = context;
      onProgress(
        `✗ Failed (exit ${exitCode}) — ${context.type}: ${truncate(context.message, 160)}`,
      );

      if (!this.config.self_heal.enabled) {
        onProgress('⚠ Self-healing is disabled in config.');
        return { ...this.failure(attempt, lastExitCode, 'disabled', context, patches, lastOutput), ...extras() };
      }

      if (attempt >= totalRuns) break;

      if (NOT_PATCHABLE.has(context.type)) {
        onProgress(`⚠ ${context.type} cannot be fixed by editing a file. Stopping.`);
        return { ...this.failure(attempt, lastExitCode, 'not_auto_fixable', context, patches, lastOutput), ...extras() };
      }

      const signature = errorSignature(context);
      if (seenFailures.has(signature)) {
        // The previous patch was applied but changed nothing observable.
        onProgress('⚠ The same failure came back unchanged after a patch. Stopping.');
        return { ...this.failure(attempt, lastExitCode, 'repeated_failure', context, patches, lastOutput), ...extras() };
      }
      seenFailures.add(signature);

      // Healing: asking for a patch and writing it. Every return inside, and
      // any throw, resets the machine peer to idle.
      const healing = this.agentState?.begin('machinePeer', 'healing');
      try {
        onProgress('🔧 Asking the model for a fix...');

        const code = this.gatherCodeContext(context, overlay);
        // Feature 102: the output and code the model sees are fenced and scanned
        // in a scope of their own; hits are passed up to the request's scope.
        const parent = currentInjectionScope();
        const shield = new InjectionScope((hit) => parent?.record(hit));
        const proposal = await withInjectionScope(shield, () => this.requestPatch(context, code, [...monitor.lines]));
        // Suspicious content can only add "a person should look": self-heal has
        // nobody to ask mid-run, so, as for a low-confidence fix, it stops.
        if (shield.suspicious) {
          onProgress('⚠ ' + injectionReason(shield.findings) + '. Not applying a fix automatically.');
          return this.failure(attempt, lastExitCode, 'no_patch_offered', context, patches, lastOutput);
        }
        const afterCall = limitHit();
        if (afterCall !== undefined) {
          onProgress('⛔ ' + afterCall.message);
          return { ...this.failure(attempt, lastExitCode, 'limit_reached', context, patches, lastOutput), ...extras(), limit: afterCall };
        }
        if (proposal === 'rate_limited') {
          onProgress('⚠ LLM rate limit reached. Stopping so you can retry shortly.');
          return { ...this.failure(attempt, lastExitCode, 'rate_limited', context, patches, lastOutput), ...extras() };
        }
        if (proposal === undefined) {
          onProgress('⚠ No confident fix available. Stopping.');
          return { ...this.failure(attempt, lastExitCode, 'no_patch_offered', context, patches, lastOutput), ...extras() };
        }
        // Feature 63: a fix the model itself is unsure of is not written.
        // Self-heal has nobody to ask mid-run, so "ask me" means stop here.
        if (proposal.confidence !== undefined && proposal.confidence < LOW_CONFIDENCE) {
          onProgress(`⚠ The model is not sure of its fix (confidence ${proposal.confidence.toFixed(2)}: ${proposal.why ?? 'no reason given'}). Not applying it.`);
          return { ...this.failure(attempt, lastExitCode, 'no_patch_offered', context, patches, lastOutput), ...extras() };
        }

        const prepared = this.preparePatch(proposal, attempt, code.shown, overlay, options.checkPatch);
        if (prepared === 'rejected') {
          onProgress('⛔ Patch rejected: it targeted a file outside the workspace.');
          return { ...this.failure(attempt, lastExitCode, 'patch_rejected', context, patches, lastOutput), ...extras() };
        }
        if (prepared === 'unseen') {
          onProgress('⛔ Patch rejected: it targeted a file the model was not shown in full.');
          return { ...this.failure(attempt, lastExitCode, 'patch_rejected', context, patches, lastOutput), ...extras() };
        }
        if (prepared === 'unchanged') {
          onProgress('⚠ The proposed fix did not change the file. Stopping.');
          return { ...this.failure(attempt, lastExitCode, 'no_patch_offered', context, patches, lastOutput), ...extras() };
        }
        if (prepared === 'failed') {
          onProgress('✗ Could not write the patch. Stopping.');
          return { ...this.failure(attempt, lastExitCode, 'patch_write_failed', context, patches, lastOutput), ...extras() };
        }
        if (typeof prepared === 'object' && 'blocked' in prepared) {
          onProgress('⛔ ' + prepared.blocked);
          return { ...this.failure(attempt, lastExitCode, 'guard_blocked', context, patches, lastOutput), ...extras() };
        }

        if (verifier !== undefined) {
          // Feature 155: held, not written. The next run is in the sandbox with it applied.
          const earlier = pending.findIndex((patch) => patch.resolvedPath === prepared.resolvedPath);
          if (earlier !== -1) pending.splice(earlier, 1);
          pending.push(prepared);
          overlay.set(prepared.resolvedPath, prepared.contents);
          onProgress(`🧪 Holding the fix to ${prepared.proposedPath} until the sandbox passes: ${prepared.explanation}`);
          continue;
        }

        const applied = this.writePrepared(prepared);
        if (applied === 'failed') {
          onProgress('✗ Could not write the patch. Stopping.');
          return { ...this.failure(attempt, lastExitCode, 'patch_write_failed', context, patches, lastOutput), ...extras() };
        }
        patches.push(applied);
        onProgress(`✍ Patched ${applied.proposedPath}: ${applied.explanation}`);
      } finally {
        healing?.();
      }
    }

    onProgress(`⚠ Still failing after ${attempt} attempt(s). Manual intervention needed.${pending.length > 0 ? ' The fixes tried in the sandbox were not written.' : ''}`);
    return { ...this.failure(attempt, lastExitCode, 'retries_exhausted', lastContext, patches, lastOutput), ...extras() };
  }

  /**
   * Write verified pending patches (feature 155, and clone-and-test's
   * approval in 156). Each path is validated again and each file must still
   * be what it was when the patch was made: a file someone changed since is
   * not overwritten. All are checked before any is written.
   */
  commitPending(pending: readonly PendingPatch[]): AppliedPatch[] | string {
    const checked: PendingPatch[] = [];
    for (const patch of pending) {
      let resolved: string;
      try {
        resolved = this.security.validatePath(patch.relativePath, { mustExist: true, label: 'patch target' });
      } catch (err) {
        return 'Not written: ' + patch.relativePath + ' is no longer a valid target (' + (err instanceof Error ? err.message.split(NL)[0] : String(err)) + ').';
      }
      if (resolved !== patch.resolvedPath) return 'Not written: ' + patch.relativePath + ' now resolves somewhere else.';
      let current: string;
      try {
        current = fs.readFileSync(resolved, 'utf-8');
      } catch {
        return 'Not written: ' + patch.relativePath + ' can no longer be read.';
      }
      if (sha256(current) !== patch.diskSha256) return 'Not written: ' + patch.relativePath + ' changed after the fix was tested, so the tested fix no longer applies.';
      checked.push(patch);
    }
    const written: AppliedPatch[] = [];
    for (const patch of checked) {
      const applied = this.writePrepared(patch);
      if (applied === 'failed') return 'Could not write ' + patch.relativePath + (written.length > 0 ? ' (' + written.length + ' earlier file(s) were written and backed up)' : '') + '.';
      written.push(applied);
    }
    return written;
  }

  private failure(
    attempts: number,
    finalExitCode: number,
    stoppedBecause: StopReason,
    context: ErrorContext | undefined,
    patches: AppliedPatch[],
    output: string,
  ): HealResult {
    return {
      success: false,
      attempts,
      finalExitCode,
      stoppedBecause,
      ...(context === undefined ? {} : { errorType: context.type, message: context.message }),
      output,
      patches,
    };
  }

  /** Ask the Supervisor for a patch, with the relevant source attached. */
  private async requestPatch(
    context: ErrorContext,
    code: CodeContext,
    allLines: readonly string[] = context.rawLines,
  ): Promise<UnvalidatedPatch | undefined | 'rate_limited'> {
    const budget = this.config.self_heal.context_lines;
    // Feature 150: when the output is longer than the budget, the error lines,
    // workspace frames and first lines are kept too, not only the last N.
    // Output within the budget reaches the model exactly as before.
    const errorText = compactionEnabled() && allLines.length > budget
      ? compactLines(allLines, { maxLines: budget, tailLines: Math.max(1, Math.floor(budget / 2)), workspaceRoot: this.security.workspaceRoot }).text
      : context.rawLines.slice(-budget).join('\n');

    try {
      // Part 3, feature 131: the workspace's AGENTS.md (and CLAUDE.md, .cursorrules), fenced for the model.
      const guidance = guidanceForModel(readRepoGuidance(this.config.workspace_root));
      return await this.supervisor.generatePatch(errorText, code.text, this.config.workspace_root, guidance);
    } catch (err) {
      logger.warn('Patch generation failed', {
        reason: err instanceof Error ? err.message : String(err),
        kind: err instanceof SupervisorError ? err.kind : 'unknown',
      });
      // Distinguished because "we were rate limited" and "Claude had no fix"
      // call for completely different responses from the user.
      if (err instanceof SupervisorError && err.kind === 'rate_limit') return 'rate_limited';
      return undefined;
    }
  }

  /**
   * Read the source the error points at, plus the local files it imports.
   *
   * The error location is where a failure was DETECTED, which is often not
   * where the bug is: a failing assertion throws in the test file, while the
   * bug lives in the module under test. Showing only the throwing file left
   * the model nothing to fix but the test itself (seen in the first live run).
   *
   * Every path goes through validatePath like everything else: the file path
   * comes from parsing command output, and an import specifier is file
   * content, so neither is a trustworthy path.
   */
  private gatherCodeContext(context: ErrorContext, overlay: ReadonlyMap<string, string> = new Map()): CodeContext {
    const shown = new Set<string>();
    if (context.file === undefined) return { text: 'No file context available.', shown };

    const primary = this.readForContext(context.file, 'error location', overlay);
    if (typeof primary === 'string') return { text: primary, shown };

    shown.add(primary.resolved);
    let budget = MAX_CODE_CONTEXT_BYTES - primary.contents.length;
    const where = context.line === undefined ? '' : `, error reported on line ${context.line}`;
    const sections = [
      `File: ${this.display(primary.resolved)} (where the error was detected${where})` + NL + primary.contents,
    ];

    // Breadth-first, so nearer imports win the file and byte budgets.
    const queue: Array<{ resolved: string; contents: string; depth: number }> = [
      { resolved: primary.resolved, contents: primary.contents, depth: 0 },
    ];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (next.depth >= MAX_IMPORT_DEPTH) continue;
      for (const related of this.localImports(next.resolved, next.contents)) {
        if (shown.size > MAX_RELATED_FILES) break;
        if (shown.has(related)) continue;
        const file = this.readForContext(related, 'imported file', overlay);
        if (typeof file === 'string' || file.contents.length > budget) continue;
        budget -= file.contents.length;
        shown.add(file.resolved);
        sections.push(
          `File: ${this.display(file.resolved)} (imported by ${this.display(next.resolved)})` + NL + file.contents,
        );
        queue.push({ ...file, depth: next.depth + 1 });
      }
    }

    return { text: sections.join(NL + NL), shown };
  }

  /** Validate and read one whole file, or explain why not. */
  private readForContext(
    filePath: string,
    label: string,
    overlay: ReadonlyMap<string, string> = new Map(),
  ): { resolved: string; contents: string } | string {
    let resolved: string;
    try {
      resolved = this.security.validatePath(filePath, { mustExist: true, label });
    } catch (err) {
      logger.warn('Refusing to read a file outside the workspace', {
        file: filePath,
        label,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 'No file context available (the reported path is outside the workspace).';
    }

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return 'No file context available (not a regular file).';
      if (stat.size > MAX_FILE_BYTES) {
        // Too big to show in full, so too big to patch safely.
        return `File ${filePath} is too large to include (${stat.size} bytes).`;
      }
      // A fix held for the sandbox (feature 155) is what the model sees for that file.
      return { resolved, contents: overlay.get(resolved) ?? fs.readFileSync(resolved, 'utf-8') };
    } catch (err) {
      logger.debug('Could not read file for context', {
        resolved,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 'No file context available (unreadable).';
    }
  }

  /** Absolute paths of local modules imported by `contents`, in source order. */
  private localImports(fromFile: string, contents: string): string[] {
    const found: string[] = [];
    for (const match of contents.matchAll(LOCAL_IMPORT)) {
      const specifier = match[2];
      if (specifier === undefined) continue;
      const base = path.resolve(path.dirname(fromFile), specifier);
      // TypeScript ESM imports name the compiled file ('./x.js') while the
      // source on disk is x.ts, so also try the source extension.
      const candidates = RESOLVE_SUFFIXES.map((suffix) => base + suffix);
      for (const [js, ts] of TS_SOURCE_FOR) {
        if (base.endsWith(js)) candidates.push(base.slice(0, -js.length) + ts);
      }
      const hit = candidates.find((candidate) => {
        try {
          return fs.statSync(candidate).isFile();
        } catch {
          return false;
        }
      });
      if (hit !== undefined && !found.includes(hit)) found.push(hit);
    }
    return found;
  }

  /** Workspace-relative with forward slashes: what the model echoes back as filePath. */
  private display(resolved: string): string {
    return path.relative(this.security.workspaceRoot, resolved).split(path.sep).join('/');
  }

  /**
   * Validate a proposed patch. Nothing is written here.
   *
   * Order matters and is not negotiable: validate the path, check the model
   * saw the whole file, compare, ask the guard. Returns 'rejected' when the
   * path fails validation; that case is logged at warn level with the
   * attempted path, because it is either a confused model or an injection
   * attempt and both are worth seeing.
   */
  private preparePatch(
    patch: UnvalidatedPatch,
    attempt: number,
    shown: ReadonlySet<string>,
    overlay: ReadonlyMap<string, string>,
    checkPatch: HealOptions['checkPatch'],
  ): PendingPatch | { blocked: string } | 'rejected' | 'unseen' | 'unchanged' | 'failed' {
    let resolved: string;
    try {
      // mustExist: a self-healing edit repairs a file that is already there.
      // Letting the model create new files is a strictly larger capability
      // than letting it edit known ones, and nothing about fixing a build
      // error requires it.
      resolved = this.security.validatePath(patch.filePath, {
        mustExist: true,
        label: 'patch target',
      });
    } catch (err) {
      if (err instanceof SecurityError) {
        logger.warn('PATCH REJECTED — target outside the workspace', {
          proposedPath: patch.filePath,
          workspace: this.config.workspace_root,
          explanation: patch.explanation,
          attempt,
          reason: err.message,
        });
      } else {
        logger.warn('PATCH REJECTED — target could not be validated', {
          proposedPath: patch.filePath,
          attempt,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      return 'rejected';
    }

    try {
      if (!fs.statSync(resolved).isFile()) {
        logger.warn('PATCH REJECTED — target is not a regular file', { resolved });
        return 'rejected';
      }

      // A wholesale replacement of a file the model saw only in part, or not
      // at all, would delete whatever it did not see.
      if (!shown.has(resolved)) {
        logger.warn('PATCH REJECTED — target was not shown to the model in full', {
          proposedPath: patch.filePath,
          attempt,
        });
        return 'unseen';
      }

      const disk = fs.readFileSync(resolved, 'utf-8');
      // With a sandbox, the model was shown the held version, so compare against that.
      const original = overlay.get(resolved) ?? disk;
      const normalise = (text: string): string => text.split(CR).join('').trimEnd();
      if (normalise(original) === normalise(patch.contents)) {
        logger.warn('Patch changes nothing; not writing it', { proposedPath: patch.filePath, attempt });
        return 'unchanged';
      }

      const relativePath = this.display(resolved);
      const blocked = checkPatch?.(patch.contents, disk, relativePath);
      if (blocked !== undefined) {
        logger.warn('PATCH BLOCKED by the guard', { proposedPath: patch.filePath, attempt });
        return { blocked };
      }

      return {
        proposedPath: patch.filePath,
        resolvedPath: resolved,
        relativePath,
        contents: keepFinalNewline(disk, patch.contents),
        explanation: patch.explanation,
        attempt,
        diskSha256: sha256(disk),
        ...(patch.confidence === undefined ? {} : { confidence: patch.confidence }),
        ...(patch.why === undefined ? {} : { why: patch.why }),
      };
    } catch (err) {
      logger.error('Failed to read the patch target', {
        resolved,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 'failed';
    }
  }

  /**
   * The ONLY filesystem write in this file. Takes a patch preparePatch (or
   * commitPending) has validated: back the file up, then write.
   */
  private writePrepared(patch: PendingPatch): AppliedPatch | 'failed' {
    const resolved = patch.resolvedPath;
    try {
      const backupPath = this.backUp(resolved);

      // Write to a sibling temp file and rename, so a crash mid-write cannot
      // leave the real file truncated.
      const tempPath = `${resolved}.vigyl-tmp`;
      fs.writeFileSync(tempPath, patch.contents, 'utf-8');
      fs.renameSync(tempPath, resolved);

      logger.info('Patch applied', {
        resolved,
        backupPath,
        attempt: patch.attempt,
        explanation: patch.explanation,
        bytes: patch.contents.length,
      });

      return {
        proposedPath: patch.proposedPath,
        resolvedPath: resolved,
        explanation: patch.explanation,
        backupPath,
        attempt: patch.attempt,
        ...(patch.confidence === undefined ? {} : { confidence: patch.confidence }),
        ...(patch.why === undefined ? {} : { why: patch.why }),
      };
    } catch (err) {
      logger.error('Failed to write patch', {
        resolved,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 'failed';
    }
  }

  /** Copy the file into .vigyl/backups before it is overwritten. */
  private backUp(resolved: string): string {
    const backupDir = path.join(this.security.workspaceRoot, '.vigyl', 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(backupDir, `${path.basename(resolved)}.${stamp}.bak`);
    fs.copyFileSync(resolved, backupPath);
    return backupPath;
  }
}

/**
 * Models routinely drop a file's trailing newline. Harmless to a compiler, but
 * it shows up as a stray change in the user's git diff (seen on ts-extras), so
 * the original file's final newline wins.
 */
export function keepFinalNewline(original: string, patched: string): string {
  const ending = original.endsWith(CR + NL) ? CR + NL : original.endsWith(NL) ? NL : '';
  if (ending === '' || patched.endsWith(NL)) return patched;
  return patched + ending;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}
