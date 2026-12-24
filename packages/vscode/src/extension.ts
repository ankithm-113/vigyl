/**
 * Vigyl for VS Code: a sidebar and three commands over the LOCAL daemon's
 * REST API (127.0.0.1:8475 by default; loopback only, see loopback.ts).
 *
 * It can run a request and read results. It cannot approve anything: there is
 * no approve command here and no approve endpoint in the API. A request that
 * needs a person shows as waiting, and the person answers on their phone or
 * Telegram, exactly as for any other API key.
 */
import * as vscode from 'vscode';
import { ApiError, VigylApiClient, isCommandId, validRequestText, MAX_COMMAND_CHARS, type CommandView } from './api-client';
import { describeCommand, outcomeMessage, outputText } from './present';
import { KeyStore, isApiKey, redact } from './secret';
import { readSettings, type Settings } from './settings';
import { buildTree, type TreeNode } from './tree';

const POLL_MS = 2000;
const POLL_LIMIT_MS = 120_000;

class VigylTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private nodes: TreeNode[] = [];

  set(nodes: TreeNode[]): void {
    this.nodes = nodes;
    this.changed.fire(undefined);
  }

  getChildren(node?: TreeNode): TreeNode[] {
    return node === undefined ? this.nodes : node.children ?? [];
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const state = node.children === undefined
      ? vscode.TreeItemCollapsibleState.None
      : node.id === 'incidents' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
    const item = new vscode.TreeItem(node.label, state);
    item.id = node.id;
    if (node.description !== undefined) item.description = node.description;
    if (node.tooltip !== undefined) item.tooltip = node.tooltip;
    if (node.icon !== undefined) item.iconPath = new vscode.ThemeIcon(node.icon);
    if (node.command !== undefined) item.command = { command: node.command.id, title: node.command.title, arguments: node.command.args ?? [] };
    return item;
  }

  dispose(): void {
    this.changed.dispose();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Vigyl');
  const output = vscode.window.createOutputChannel('Vigyl: command output');
  const keys = new KeyStore(context.secrets);
  const tree = new VigylTree();
  const view = vscode.window.createTreeView('vigyl.overview', { treeDataProvider: tree, showCollapseAll: true });
  let timer: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;
  let lastKey: string | undefined;

  /** Every line logged is redacted, the stored key by value as well as by shape. */
  const say = (text: string): void => log.appendLine(redact(text, lastKey));
  const settings = (): Settings => readSettings(vscode.workspace.getConfiguration('vigyl'));
  const client = (current: Settings): VigylApiClient => new VigylApiClient({
    baseUrl: current.apiUrl,
    key: async () => {
      lastKey = await keys.get();
      return lastKey;
    },
  });

  async function refresh(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      const current = settings();
      const hasKey = (await keys.get()) !== undefined;
      if (current.error !== undefined || !hasKey) {
        tree.set(buildTree({ hasKey, apiUrl: current.apiUrl, ...(current.error === undefined ? {} : { configError: current.error }) }));
        return;
      }
      const api = client(current);
      const asError = (err: unknown): ApiError => (err instanceof ApiError ? err : new ApiError('unreachable', 'Could not reach the daemon.'));
      const [status, commands] = await Promise.all([api.status().catch(asError), api.commands().catch(asError)]);
      tree.set(buildTree({ hasKey, apiUrl: current.apiUrl, status, commands }));
    } finally {
      refreshing = false;
    }
  }

  function schedule(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    const seconds = settings().refreshSeconds;
    if (seconds > 0) timer = setInterval(() => void refresh(), seconds * 1000);
  }

  async function show(viewOf: CommandView): Promise<void> {
    output.clear();
    output.appendLine(outputText(viewOf));
    output.show(true);
  }

  async function setApiKey(): Promise<void> {
    const value = await vscode.window.showInputBox({
      title: 'Vigyl API key',
      prompt: 'From vigyl api-key create on this machine (scope commands:run, and commands:read for output). Kept in SecretStorage.',
      password: true,
      ignoreFocusOut: true,
      validateInput: (text) => (isApiKey(text.trim()) ? undefined : 'A Vigyl API key is vgk_ and 43 more characters.'),
    });
    if (value === undefined) return;
    await keys.set(value);
    say('API key saved in VS Code SecretStorage.');
    await refresh();
  }

  async function clearApiKey(): Promise<void> {
    await keys.clear();
    say('API key removed from VS Code SecretStorage.');
    await refresh();
  }

  async function runRequest(): Promise<void> {
    const current = settings();
    if (current.error !== undefined) {
      void vscode.window.showErrorMessage('Vigyl: ' + current.error);
      return;
    }
    if ((await keys.get()) === undefined) {
      const choice = await vscode.window.showWarningMessage('Vigyl needs an API key first.', 'Set API key');
      if (choice === 'Set API key') await setApiKey();
      return;
    }
    const text = await vscode.window.showInputBox({
      title: 'Vigyl: Run request',
      prompt: 'What should Vigyl do? Anything destructive waits for a person to approve on their phone or Telegram.',
      ignoreFocusOut: true,
      validateInput: (input) => (validRequestText(input) ? undefined : 'One line, 1 to ' + MAX_COMMAND_CHARS + ' characters.'),
    });
    if (text === undefined) return;
    const api = client(current);
    try {
      let result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Vigyl is working on it' },
        () => api.run(text),
      );
      const started = Date.now();
      while (result.status === 'running' && Date.now() - started < POLL_LIMIT_MS) {
        await delay(POLL_MS);
        result = await api.command(result.id);
      }
      say('Request ' + result.id + ': ' + describeCommand(result).description);
      const outcome = outcomeMessage(result);
      const action = 'Show output';
      const shown = outcome.level === 'error'
        ? vscode.window.showErrorMessage(outcome.text, action)
        : outcome.level === 'warning'
          ? vscode.window.showWarningMessage(outcome.text, action)
          : vscode.window.showInformationMessage(outcome.text, action);
      void Promise.resolve(shown).then((choice) => (choice === action ? show(result) : undefined));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Something went wrong.';
      say('Run request failed: ' + message);
      void vscode.window.showErrorMessage('Vigyl: ' + message);
    }
    await refresh();
  }

  async function showOutput(id?: unknown): Promise<void> {
    const current = settings();
    if (current.error !== undefined) {
      void vscode.window.showErrorMessage('Vigyl: ' + current.error);
      return;
    }
    const api = client(current);
    try {
      let chosen = isCommandId(id) ? id : undefined;
      if (chosen === undefined) {
        const recent = await api.commands();
        if (recent.length === 0) {
          void vscode.window.showInformationMessage('Vigyl: this key has no recent commands.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          recent.map((entry) => {
            const look = describeCommand(entry);
            return { label: look.label, description: look.description, id: entry.id };
          }),
          { title: 'Vigyl: Show command output' },
        );
        if (pick === undefined) return;
        chosen = pick.id;
      }
      await show(await api.command(chosen));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Something went wrong.';
      say('Show output failed: ' + message);
      void vscode.window.showErrorMessage('Vigyl: ' + message);
    }
  }

  async function openDashboard(): Promise<void> {
    const current = settings();
    if (current.error !== undefined) {
      void vscode.window.showErrorMessage('Vigyl: ' + current.error);
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(current.dashboardUrl));
  }

  context.subscriptions.push(
    log,
    output,
    tree,
    view,
    vscode.commands.registerCommand('vigyl.setApiKey', setApiKey),
    vscode.commands.registerCommand('vigyl.clearApiKey', clearApiKey),
    vscode.commands.registerCommand('vigyl.refresh', refresh),
    vscode.commands.registerCommand('vigyl.runRequest', runRequest),
    vscode.commands.registerCommand('vigyl.showOutput', showOutput),
    vscode.commands.registerCommand('vigyl.openDashboard', openDashboard),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('vigyl')) {
        schedule();
        void refresh();
      }
    }),
    context.secrets.onDidChange((event) => {
      if (event.key === 'vigyl.apiKey') void refresh();
    }),
    { dispose: () => { if (timer !== undefined) clearInterval(timer); timer = undefined; } },
  );
  schedule();
  void refresh();
}

export function deactivate(): void {
  // Everything is in context.subscriptions.
}
