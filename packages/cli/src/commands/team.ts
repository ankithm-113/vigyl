import * as path from 'node:path';
import chalk from 'chalk';
import { BillingManager, ConfigError, TeamManager, listDevices, loadConfig, revokeDevice, type VigylConfig } from '@vigylx/daemon';

interface TeamOptions {
  loadConfig?: () => VigylConfig;
  fetch?: typeof fetch;
}

async function withTeam(options: TeamOptions, action: (team: TeamManager, billing: BillingManager, root: string) => number | Promise<number>): Promise<number> {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    const root = config.workspace_root;
    const stateDir = path.join(root, '.vigyl');
    const billing = new BillingManager({
      stateDir,
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
      fetch: options.fetch,
    });
    await billing.init();
    const team = new TeamManager({ stateDir, seatLimit: () => billing.seatLimit() });
    team.sync(listDevices(root));
    return await action(team, billing, root);
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : 'Could not read or update team state.'));
    return 1;
  }
}

export async function teamStatus(options: TeamOptions = {}): Promise<number> {
  return withTeam(options, (team, billing) => {
    console.log(`Plan: ${billing.getUsageSummary().plan.toUpperCase()}`);
    const limit = billing.seatLimit();
    console.log(limit === null ? `Seats: ${team.seatsUsed()} used, unlimited` : `Seats: ${team.seatsUsed()}/${limit} used`);
    const members = team.members();
    console.log(`Members: ${members.length}`);
    for (const member of members) {
      console.log(`  ${member.name} | ${member.role} | ${member.deviceId} | Last seen: ${member.lastSeen ?? 'Never'}`);
    }
    const pending = team.pendingInvites();
    console.log(`Pending invites: ${pending.length}`);
    for (const invite of pending) console.log(`  Expires: ${invite.expiresAt}`);
    return 0;
  });
}

export async function teamInvite(options: TeamOptions = {}): Promise<number> {
  return withTeam(options, team => {
    const result = team.createInvite('owner');
    if (!result.ok) {
      console.error(chalk.red(result.reason));
      return 1;
    }
    console.log(`Invite token: ${result.token}`);
    console.log(`Expires: ${result.expiresAt}`);
    console.log('Copy and share it privately now; it is single-use and will not be shown again.');
    console.log('Your teammate redeems it in the Vigyl app: Servers > Add Server > Invite Token.');
    return 0;
  });
}

export async function teamRemove(deviceId: string, options: TeamOptions = {}): Promise<number> {
  return withTeam(options, async (team, _billing, root) => {
    const id = deviceId.trim();
    if (!team.isMember(id)) {
      console.error(chalk.red(`No team member with id ${id}. See: vigyl team status`));
      return 1;
    }
    if (team.isAdmin(id) && team.members().filter(member => member.role === 'admin').length === 1) {
      console.error(chalk.red('Cannot remove the last admin. Add another admin first with vigyl device add.'));
      return 1;
    }
    if (!await revokeDevice(root, id)) {
      console.error(chalk.red(`No authorized device with id ${id}.`));
      return 1;
    }
    team.removeMember(id);
    console.log(chalk.green(`Revoked ${id} and removed it from the team.`));
    console.log('A device already connected stays connected until it reconnects.');
    console.log('Restart the daemon to drop it now.');
    return 0;
  });
}
