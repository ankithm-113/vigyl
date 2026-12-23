import * as path from 'node:path';
import chalk from 'chalk';
import { ConfigError, OnCallStore, TeamManager, listDevices, loadConfig, type Shift, type VigylConfig } from '@vigylx/daemon';

interface OnCallOptions {
  loadConfig?: () => VigylConfig;
  now?: () => Date;
}

/**
 * The local machine owner's way to change the schedule ('owner' in createdBy).
 * The other way is an admin device over the WebSocket; there is no HTTP route.
 */
async function withSchedule(
  options: OnCallOptions,
  action: (schedule: OnCallStore, team: TeamManager) => number | Promise<number>,
): Promise<number> {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    const root = config.workspace_root;
    const stateDir = path.join(root, '.vigyl');
    // Seats do not matter here: the schedule only reads who is on the team.
    const team = new TeamManager({ stateDir, seatLimit: () => null });
    team.sync(listDevices(root));
    const schedule = new OnCallStore({ stateDir, team, ...(options.now ? { now: options.now } : {}) });
    return await action(schedule, team);
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : 'Could not read or update the on-call schedule.'));
    return 1;
  }
}

function line(shift: Shift, names: Map<string, string>, current: boolean): string {
  const name = names.get(shift.deviceId) ?? shift.deviceId;
  return `  ${shift.id} | ${name} | ${shift.deviceId} | ${shift.start} -> ${shift.end}${current ? ' | ON CALL NOW' : ''}`;
}

export async function oncallList(options: OnCallOptions = {}): Promise<number> {
  return withSchedule(options, (schedule, team) => {
    const names = new Map(team.members().map((member) => [member.deviceId, member.name]));
    const current = schedule.current();
    const shifts = schedule.shifts();
    console.log(current === undefined ? 'On call now: nobody' : `On call now: ${names.get(current.deviceId) ?? current.deviceId}`);
    console.log(`Shifts: ${shifts.length}`);
    for (const shift of shifts) console.log(line(shift, names, shift.id === current?.id));
    return 0;
  });
}

export async function oncallAdd(deviceId: string, start: string, end: string, options: OnCallOptions = {}): Promise<number> {
  return withSchedule(options, (schedule) => {
    const result = schedule.add(deviceId, start, end, 'owner');
    if (!result.ok) {
      console.error(chalk.red(result.reason));
      return 1;
    }
    console.log(chalk.green(`Added shift ${result.shift.id}: ${result.shift.start} -> ${result.shift.end}.`));
    return 0;
  });
}

export async function oncallRemove(shiftId: string, options: OnCallOptions = {}): Promise<number> {
  return withSchedule(options, (schedule) => {
    const result = schedule.remove(shiftId, 'owner');
    if (!result.ok) {
      console.error(chalk.red(result.reason));
      return 1;
    }
    console.log(chalk.green(`Removed shift ${result.shift.id}.`));
    return 0;
  });
}
