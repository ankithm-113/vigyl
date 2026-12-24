# Vigyl for VS Code

A sidebar for the Vigyl daemon on **this machine**: its status, your recent
requests, the ones waiting for a person, and a way to run a new one without
leaving the editor.

It talks to the daemon's REST API ([API.md](API.md)) on `127.0.0.1:8475`, with
an API key you create. **It never approves anything.** An API key cannot
approve, so neither can the extension: a request that needs approval shows as
"Waiting for a person: approve on your phone or Telegram", and the machine
owner answers there as usual.

The source is `packages/vscode`. It is not published to npm.

## Set up

1. Turn the API on in `vigyl.config.json` and restart (`vigyl stop && vigyl start`):

   ```json
   "api": { "enabled": true, "host": "127.0.0.1", "port": 8475 }
   ```

2. Make a key for the editor:

   ```sh
   vigyl api-key create "vs code" --scope commands:run --scope commands:read --scope status:read
   ```

   `commands:read` shows command output; `status:read` fills the Server section.

3. In VS Code: **Vigyl: Set API key** (Command Palette), and paste it. The key
   is kept in VS Code's SecretStorage (the system keychain). It is never a
   setting, so it is not in `settings.json`, Settings Sync or a repository's
   `.vscode` folder. **Vigyl: Clear API key** removes it.

## The sidebar

The Vigyl icon in the activity bar opens it.

| Section | Shows |
|---|---|
| Server | the API address, version, uptime, plan, busy, each agent's state |
| Recent commands | this key's last 20 requests and their status; click one for its output |
| Pending approvals | this key's requests waiting for a person, and how many are waiting on the server in all |
| Open incidents | a link to the local dashboard (the REST API has no incidents endpoint yet; `vigyl incident list` works too) |

It refreshes every 30 seconds (`vigyl.refreshSeconds`, 0 for never) and after
every request.

## Commands

| Command | Does |
|---|---|
| **Vigyl: Run request** | asks what to do, sends it (`POST /v1/commands`) and tells you the outcome. Waiting for approval is reported as waiting for a person. |
| **Vigyl: Show command output** | picks one of your recent requests and shows its output in the "Vigyl: command output" panel |
| **Vigyl: Open dashboard** | opens `http://127.0.0.1:8473` in your browser (log in with the link from `vigyl dashboard`) |
| **Vigyl: Refresh**, **Set API key**, **Clear API key** | |

## Settings

| Setting | Default | |
|---|---|---|
| `vigyl.apiUrl` | `http://127.0.0.1:8475` | the API; loopback only |
| `vigyl.dashboardUrl` | `http://127.0.0.1:8473` | the dashboard; loopback only |
| `vigyl.refreshSeconds` | `30` | 0 turns the refresh off |

Only `127.0.0.1` (any `127.x.x.x`), `::1` and `localhost` are accepted, with a
port and nothing else. Anything else is shown as a settings error and no
request is made: the API is plain HTTP and the key is a bearer credential, so
it must not leave the machine. For a daemon on another machine, use an SSH
tunnel (`ssh -L 8475:127.0.0.1:8475 server`) and keep the default.

The URLs are machine settings: a workspace's `.vscode/settings.json` is
ignored for them, so a repository you open cannot point your key somewhere
else.

## Build, test, package

```sh
npx turbo run build --filter=vigyl-vscode
npx turbo run test --filter=vigyl-vscode
```

To try it: open `packages/vscode` in VS Code and press F5 (Run Extension), or
install a `.vsix`.

**Packaging is Ankith's step.** `@vscode/vsce` is not a dependency: it brings
native code and packages with install scripts. `npm run package` in
`packages/vscode` builds a `.vsix` only if vsce is already installed, and
otherwise prints this:

```sh
cd packages/vscode
npm run build
cp ../../docs/VSCODE.md README.md && cp ../../LICENSE LICENSE
npx @vscode/vsce package --no-dependencies
```

That makes `vigyl-vscode-<version>.vsix` (gitignored). Install it with
**Extensions: Install from VSIX...**.

**Publishing to the VS Code Marketplace** (not done; Ankith's): create a
publisher at marketplace.visualstudio.com/manage (the manifest says
`"publisher": "vigylx"`; change it to the id you create), then
`npx @vscode/vsce login vigylx` and `npx @vscode/vsce publish --no-dependencies`.
The extension has no runtime dependencies, so `--no-dependencies` is right.
For Open VSX (VSCodium, Cursor), `npx ovsx publish <file>.vsix`.
