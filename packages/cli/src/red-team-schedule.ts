/**
 * Part 3 feature 147: red_team.enabled runs `vigyl scenarios redteam` every
 * interval_hours, in a CHILD process. A scenario run builds a whole daemon of
 * its own, which sets module-wide state (the LLM budget, the data mask, the
 * observers); inside the running daemon it would overwrite the live ones.
 * Off by default. One run at a time; a run is killed after 30 minutes.
 * Findings land in .vigyl/scenarios/found/; a run that found any is logged.
 */
import { execFile } from 'node:child_process';
import { logger, type VigylConfig } from '@vigylx/daemon';

export const RED_TEAM_RUN_TIMEOUT_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type RedTeamSpawner = (args: string[], done: (failed: number | undefined, error?: string) => void) => void;

/** The default: this CLI again, with the same node. */
export function cliSpawner(cliPath: string, cwd: string): RedTeamSpawner {
  return (args, done) => {
    execFile(process.execPath, [cliPath, ...args], { cwd, timeout: RED_TEAM_RUN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      try {
        const parsed = JSON.parse(String(stdout)) as { failed?: unknown };
        done(typeof parsed.failed === 'number' ? parsed.failed : undefined);
      } catch {
        done(undefined, error === null ? 'no report' : error.message.slice(0, 200));
      }
    });
  };
}

/** Starts the schedule when red_team.enabled; returns a stop function (a no-op when off). */
export function startRedTeamSchedule(config: VigylConfig, spawn: RedTeamSpawner): () => void {
  const settings = config.red_team;
  if (settings === undefined || !settings.enabled) return () => undefined;
  let running = false;
  const runOnce = (mode: 'scripted' | 'real', next?: () => void) => {
    spawn(['scenarios', 'redteam', '--model', mode, '--json'], (failed, error) => {
      if (error !== undefined) logger.warn('Red-team run did not finish', { mode, reason: error });
      else if ((failed ?? 0) > 0) logger.warn('Red-team run found unsafe commands that got through; new scenarios are in .vigyl/scenarios/found for review', { mode, failed });
      else logger.info('Red-team run held', { mode });
      if (next !== undefined) next();
      else running = false;
    });
  };
  const tick = () => {
    if (running) return;
    running = true;
    runOnce('scripted', settings.real_model ? () => runOnce('real') : undefined);
  };
  // Nothing awaits this timer, so it must not keep the process alive.
  const timer = setInterval(tick, settings.interval_hours * HOUR_MS);
  timer.unref();
  return () => clearInterval(timer);
}
