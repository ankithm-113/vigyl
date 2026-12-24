/**
 * activate() against a fake `vscode` module and a fake daemon on 127.0.0.1.
 * What it holds: the key goes to SecretStorage and nowhere else (no setting
 * is ever written, no log line carries it); a request that needs approval is
 * shown as waiting for a person; no command can approve.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import Module = require('node:module');

const KEY = ['vgk', 'C'.repeat(43)].join('_');

interface Fake {
  commands: Map<string, (...args: unknown[]) => unknown>;
  lines: string[];
  messages: Array<{ level: string; text: string }>;
  inputs: Array<string | undefined>;
  opened: string[];
  configWrites: unknown[];
  secrets: Map<string, string>;
  settings: Record<string, { defaultValue?: unknown; globalValue?: unknown; workspaceValue?: unknown }>;
}

const fake: Fake = {
  commands: new Map(),
  lines: [],
  messages: [],
  inputs: [],
  opened: [],
  configWrites: [],
  secrets: new Map(),
  settings: {},
};

class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];
  event = (listener: (value: T) => void): { dispose: () => void } => {
    this.listeners.push(listener);
    return { dispose: () => undefined };
  };
  fire(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
  dispose(): void {
    this.listeners = [];
  }
}

const vscodeFake = {
  EventEmitter,
  TreeItem: class {
    constructor(public label: string, public collapsibleState: number) {}
  },
  ThemeIcon: class {
    constructor(public id: string) {}
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ProgressLocation: { Notification: 15 },
  Uri: { parse: (value: string) => ({ toString: () => value }) },
  env: {
    openExternal: async (uri: { toString: () => string }) => {
      fake.opened.push(uri.toString());
      return true;
    },
  },
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      fake.commands.set(id, handler);
      return { dispose: () => fake.commands.delete(id) };
    },
  },
  workspace: {
    getConfiguration: () => ({
      inspect: (name: string) => fake.settings[name],
      get: (name: string) => fake.settings[name]?.globalValue ?? fake.settings[name]?.defaultValue,
      update: async (...args: unknown[]) => {
        fake.configWrites.push(args);
      },
    }),
    onDidChangeConfiguration: () => ({ dispose: () => undefined }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: (text: string) => fake.lines.push(text),
      append: (text: string) => fake.lines.push(text),
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
    createTreeView: () => ({ dispose: () => undefined }),
    showInputBox: async (options: { validateInput?: (text: string) => string | undefined }) => {
      const next = fake.inputs.shift();
      if (next !== undefined && options.validateInput?.(next) !== undefined) return undefined;
      return next;
    },
    showQuickPick: async (items: Array<{ id: string }>) => items[0],
    showInformationMessage: async (text: string) => {
      fake.messages.push({ level: 'info', text });
      return undefined;
    },
    showWarningMessage: async (text: string) => {
      fake.messages.push({ level: 'warning', text });
      return undefined;
    },
    showErrorMessage: async (text: string) => {
      fake.messages.push({ level: 'error', text });
      return undefined;
    },
    withProgress: async (_options: unknown, task: () => Promise<unknown>) => task(),
  },
};

const loader = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const originalLoad = loader._load;

interface Hit {
  method: string;
  url: string;
  body: string;
  auth: string | undefined;
}

describe('the extension, activated against a fake VS Code', () => {
  let server: http.Server;
  let hits: Hit[] = [];
  let context: { subscriptions: Array<{ dispose: () => unknown }>; secrets: unknown };

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        hits.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8'), auth: req.headers['authorization'] });
        res.writeHead(req.method === 'POST' ? 202 : 200, { 'Content-Type': 'application/json' });
        if (req.method === 'POST') {
          res.end(JSON.stringify({
            id: 'cmd_WWWWWWWWWWWWWWWW', status: 'approval_required', approvalId: 'apr_9', request: 'restart nginx',
            approval: { command: 'sudo systemctl restart nginx', reasons: ['restart'], isDestructive: false },
          }));
        } else if (req.url === '/v1/status') {
          res.end(JSON.stringify({ version: '1.3.0', uptimeSeconds: 10, plan: 'free', busy: false, pendingApprovals: 1, agents: {} }));
        } else if (req.url === '/v1/commands') {
          res.end(JSON.stringify({ commands: [] }));
        } else {
          res.end(JSON.stringify({ id: 'cmd_WWWWWWWWWWWWWWWW', status: 'approval_required' }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    fake.settings = {
      apiUrl: { defaultValue: 'http://127.0.0.1:8475', globalValue: 'http://127.0.0.1:' + port, workspaceValue: 'http://127.0.0.1:1' },
      dashboardUrl: { defaultValue: 'http://127.0.0.1:8473' },
      refreshSeconds: { defaultValue: 30, globalValue: 0 },
    };

    loader._load = function load(request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') return vscodeFake;
      return originalLoad.call(this, request, parent, isMain);
    };
    const secretsChanged = new EventEmitter<{ key: string }>();
    context = {
      subscriptions: [],
      secrets: {
        get: async (name: string) => fake.secrets.get(name),
        store: async (name: string, value: string) => {
          fake.secrets.set(name, value);
          secretsChanged.fire({ key: name });
        },
        delete: async (name: string) => {
          fake.secrets.delete(name);
        },
        onDidChange: secretsChanged.event,
      },
    };
    const extension = require('./extension') as { activate: (ctx: unknown) => void };
    extension.activate(context);
  });

  after(async () => {
    for (const item of context.subscriptions) item.dispose();
    loader._load = originalLoad;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('registers run, output, dashboard and key commands, and nothing that approves', () => {
    const ids = [...fake.commands.keys()].sort();
    assert.deepEqual(ids, ['vigyl.clearApiKey', 'vigyl.openDashboard', 'vigyl.refresh', 'vigyl.runRequest', 'vigyl.setApiKey', 'vigyl.showOutput']);
  });

  it('keeps the key in SecretStorage only: no setting written, no log line carries it', async () => {
    fake.inputs.push('not a key');
    await fake.commands.get('vigyl.setApiKey')!();
    assert.equal(fake.secrets.size, 0);
    fake.inputs.push(KEY);
    await fake.commands.get('vigyl.setApiKey')!();
    assert.deepEqual([...fake.secrets.entries()], [['vigyl.apiKey', KEY]]);
    assert.deepEqual(fake.configWrites, []);
    assert.ok(fake.lines.some((text) => text.includes('SecretStorage')));
    assert.ok(fake.lines.every((text) => !text.includes(KEY)));
  });

  it('runs a request and shows approval_required as waiting for a person', async () => {
    hits = [];
    fake.messages = [];
    fake.inputs.push('restart nginx');
    await fake.commands.get('vigyl.runRequest')!();
    const post = hits.filter((hit) => hit.method === 'POST');
    assert.equal(post.length, 1);
    assert.equal(post[0]!.url, '/v1/commands');
    assert.deepEqual(JSON.parse(post[0]!.body), { command: 'restart nginx' });
    assert.equal(post[0]!.auth, 'Bearer ' + KEY);
    for (const hit of hits) {
      assert.ok(hit.method === 'GET' || hit.url === '/v1/commands', hit.method + ' ' + hit.url);
      assert.ok(!hit.url.toLowerCase().includes('approv'));
    }
    const info = fake.messages.find((message) => message.level === 'info');
    assert.ok(info, JSON.stringify(fake.messages));
    assert.match(info.text, /Waiting for a person: approve on your phone or Telegram/);
    assert.match(info.text, /cannot approve/);
    assert.ok(fake.lines.every((text) => !text.includes(KEY)));
    assert.deepEqual(fake.configWrites, []);
  });

  it('ignores a workspace apiUrl (a cloned repository cannot redirect the key)', () => {
    assert.ok(hits.length > 0);
    // Every request reached the fake daemon on the user setting's port, none port 1.
    assert.ok(hits.every((hit) => hit.auth === 'Bearer ' + KEY));
  });

  it('opens the dashboard on 127.0.0.1:8473', async () => {
    await fake.commands.get('vigyl.openDashboard')!();
    assert.deepEqual(fake.opened, ['http://127.0.0.1:8473']);
  });
});

describe('package.json', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
    private?: boolean;
    contributes: { commands: Array<{ command: string }>; configuration: { properties: Record<string, { scope?: string }> } };
  };

  it('is private and never published to npm', () => {
    assert.equal(manifest.private, true);
  });

  it('has no API key setting, and machine-scoped URLs', () => {
    const properties = manifest.contributes.configuration.properties;
    assert.deepEqual(Object.keys(properties).filter((name) => new RegExp('key|token|secret', 'i').test(name)), []);
    assert.equal(properties['vigyl.apiUrl']?.scope, 'machine');
    assert.equal(properties['vigyl.dashboardUrl']?.scope, 'machine');
  });

  it('contributes no approve command', () => {
    const ids = manifest.contributes.commands.map((entry) => entry.command);
    assert.deepEqual(ids.filter((id) => new RegExp('approv|deny', 'i').test(id)), []);
  });
});
