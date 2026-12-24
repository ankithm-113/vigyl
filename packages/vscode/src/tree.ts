/**
 * The sidebar as plain data, so it is tested without VS Code: the server and
 * its status, this key's recent commands, the ones waiting for a person, and
 * incidents (on the dashboard: the REST API has no incidents endpoint).
 *
 * No node carries an approve action. A waiting command opens its output.
 */
import { ApiError, type CommandView, type StatusView } from './api-client';
import { WAITING_TEXT, describeCommand, describeStatus, line } from './present';

export interface TreeNode {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  children?: TreeNode[];
  /** A command id this extension registers, run when the node is clicked. */
  command?: { id: string; title: string; args?: string[] };
}

export interface TreeInput {
  hasKey: boolean;
  apiUrl: string;
  /** A settings problem (a non-loopback URL), shown instead of everything else. */
  configError?: string;
  status?: StatusView | ApiError;
  commands?: CommandView[] | ApiError;
}

const MAX_RECENT = 20;

function errorNode(id: string, error: ApiError): TreeNode {
  return { id, label: line(error.message, 200), icon: 'warning', tooltip: line(error.message, 400) };
}

function commandNode(prefix: string, view: CommandView): TreeNode {
  const look = describeCommand(view);
  return {
    id: prefix + view.id,
    label: look.label,
    description: look.description,
    tooltip: look.tooltip,
    icon: look.icon,
    command: { id: 'vigyl.showOutput', title: 'Show command output', args: [view.id] },
  };
}

export function buildTree(input: TreeInput): TreeNode[] {
  if (input.configError !== undefined) {
    return [{ id: 'config', label: line(input.configError, 200), icon: 'warning', tooltip: 'Settings: vigyl.apiUrl' }];
  }
  if (!input.hasKey) {
    return [
      {
        id: 'set-key',
        label: 'Set an API key',
        description: 'vigyl api-key create',
        icon: 'key',
        tooltip: 'Kept in VS Code SecretStorage, never in settings.',
        command: { id: 'vigyl.setApiKey', title: 'Set API key' },
      },
    ];
  }

  const server: TreeNode = { id: 'server', label: 'Server', description: input.apiUrl, icon: 'server', children: [] };
  if (input.status instanceof ApiError) server.children = [errorNode('server/error', input.status)];
  else if (input.status !== undefined) {
    server.children = describeStatus(input.status).map((row, index) => ({ id: 'server/' + index, label: row.label, description: row.description }));
  }

  const recent: TreeNode = { id: 'recent', label: 'Recent commands', icon: 'history', children: [] };
  const pending: TreeNode = { id: 'pending', label: 'Pending approvals', icon: 'person', children: [] };
  if (input.commands instanceof ApiError) {
    recent.children = [errorNode('recent/error', input.commands)];
  } else if (input.commands !== undefined) {
    recent.children = input.commands.slice(0, MAX_RECENT).map((view) => commandNode('recent/', view));
    if (recent.children.length === 0) recent.children = [{ id: 'recent/none', label: 'None yet', description: 'Vigyl: Run request' }];
    const waiting = input.commands.filter((view) => view.status === 'approval_required');
    pending.children = waiting.map((view) => commandNode('pending/', view));
  }
  const total = input.status instanceof ApiError || input.status === undefined ? undefined : input.status.pendingApprovals;
  pending.description = total === undefined ? undefined : String(total) + ' on the server';
  if (pending.children === undefined || pending.children.length === 0) {
    pending.children = [{ id: 'pending/none', label: 'Nothing from this key is waiting' }];
  }
  pending.children.push({
    id: 'pending/how',
    label: WAITING_TEXT,
    icon: 'device-mobile',
    tooltip: 'Approvals go to the machine owner. An API key, and so this extension, cannot approve.',
  });

  const incidents: TreeNode = {
    id: 'incidents',
    label: 'Open incidents',
    icon: 'flame',
    children: [
      {
        id: 'incidents/dashboard',
        label: 'See them on the dashboard',
        description: 'or vigyl incident list',
        icon: 'link-external',
        tooltip: 'The REST API has no incidents endpoint yet, so they are read on the local dashboard.',
        command: { id: 'vigyl.openDashboard', title: 'Open dashboard' },
      },
    ],
  };
  return [server, recent, pending, incidents];
}
