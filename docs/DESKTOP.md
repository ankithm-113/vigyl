# Vigyl desktop

A small desktop app for macOS, Linux and Windows. It is a window around the
daemon's own local dashboard (history, output and, if you turn it on, the
terminal) plus a menu-bar / tray icon to start, stop and check the daemon.

It needs the CLI. Install that first and run `vigyl init` in a folder:

```bash
npm install -g @vigylx/cli
cd ~/my-project
vigyl init
```

## Install

There is no release of the desktop app yet. Builds come from the **Desktop**
workflow in GitHub Actions (run by hand), and will be attached to a GitHub
release later.

1. Open the repository's **Actions** tab, pick **Desktop**, open the latest
   successful run.
2. Download the artifact for your machine:

   | Artifact | Contains |
   |---|---|
   | `vigyl-desktop-macos` | `Vigyl-<version>-arm64.dmg` and `Vigyl-<version>-arm64-mac.zip` (Apple silicon), `Vigyl-<version>.dmg` and `Vigyl-<version>-mac.zip` (Intel) |
   | `vigyl-desktop-linux-x64` | `.AppImage` and `.deb` for x64 |
   | `vigyl-desktop-linux-arm64` | `.AppImage` and `.deb` for arm64 |
   | `vigyl-desktop-windows-x64` | `Vigyl Setup <version>.exe` |

3. Unzip the artifact and install as usual (drag Vigyl to Applications;
   `sudo apt install ./vigyl-desktop_*.deb` or `chmod +x *.AppImage`; run the
   Windows setup).

### The app is unsigned

There is no Apple Developer ID and no Windows code-signing certificate, so
your system will warn the first time. That is expected for this build.

**macOS.** Try right-click (or Control-click) on Vigyl in Applications, then
**Open**, then **Open** again. On recent macOS versions that is not offered;
open **System Settings > Privacy & Security**, scroll down, and click **Open
Anyway** next to the Vigyl message.

The Mac build is ad-hoc signed (no Apple account), so macOS treats it like any
app from an unidentified developer. If an older build says **"Vigyl is damaged
and can't be opened"**, that is the quarantine flag the browser added on
download, not a broken file. Remove the flag once, then open it normally:

```bash
xattr -dr com.apple.quarantine /Applications/Vigyl.app
```

**Windows.** SmartScreen shows "Windows protected your PC". Click **More
info**, then **Run anyway**.

**Linux.** No warning. For the AppImage, `chmod +x` it first. AppImages need
FUSE 2 on some distributions (`sudo apt install libfuse2`).

## First run

1. Click the Vigyl icon in the menu bar (macOS) or tray (Linux, Windows).
2. **Choose workspace...** and pick the folder where you ran `vigyl init`
   (the one with `vigyl.config.json`).
3. **Start**, then **Open Vigyl**.

The app looks for the `vigyl` CLI in this order: a path you set with
**Choose vigyl CLI...**; npm's global prefix (`npm prefix -g`, run from a
known folder); `/opt/homebrew/bin`; `/usr/local/bin`; fnm's default alias
(`~/.local/share/fnm/aliases/default/bin`). Apps started from the Dock or a
desktop menu do not get your shell's `PATH`, which is why it looks in known
places. With nvm, Volta or another manager, use **Choose vigyl CLI...** and
pick the `vigyl` program (`which vigyl` in a terminal shows where it is).
On Windows the app runs `node.exe` from the Node.js install folder (under
Program Files) with the CLI from npm's folder under `%APPDATA%`.

## What it does

- **Open Vigyl** opens the dashboard on `http://127.0.0.1:<dashboard port>`.
  The app reads the login token from the daemon's owner-only file (the same
  one `vigyl dashboard` reads) and logs the window in with it, exactly like
  clicking the link `vigyl dashboard` prints.
- **Open terminal** opens the dashboard terminal, if it is on. It runs
  commands, so it is off until you set `"dashboard": { "terminal": true }` in
  `vigyl.config.json` and restart Vigyl. Commands typed there go through the
  daemon's usual rules, approvals included.
- **Start / Stop** run `vigyl start` and `vigyl stop` in your workspace.
  Quitting the app does not stop the daemon.
- **Open logs folder** opens `<workspace>/.vigyl/logs`.
- **Check for updates** opens the GitHub releases page. There is no
  auto-update.

## What it does not do

- It has no shell or terminal of its own and runs no commands except the
  `vigyl` CLI's `start`, `stop`, `status` and `dashboard`.
- The window only shows the dashboard on `127.0.0.1` at your workspace's
  port. Any other link opens in your browser only if it is on
  `github.com/ankithm-113/vigyl` or `vigyl.dev`; everything else is refused.
- The page in the window has no access to Node, files or the app; there is no
  preload script. Camera, microphone, notifications and other permissions are
  all refused, and downloads are blocked.
- It stores only the workspace folder and, if you set them, the CLI and node
  paths, in `vigyl-desktop.json` in the app's data folder (owner-only). Never
  a licence key or token.
- It reads only `workspace_root` and `dashboard` from `vigyl.config.json`,
  and does not read `.env`. If `.env` sets `VIGYL_WORKSPACE` or
  `VIGYL_DASHBOARD_PORT`, put the same values in `vigyl.config.json`: the app
  refuses to log in when the running dashboard is on a different port than
  the config says.

## Links

The app registers `vigyl://` (when installed, not in a development run).
Exactly three links do anything:

| Link | Opens |
|---|---|
| `vigyl://open` | the dashboard |
| `vigyl://open/history` | the dashboard history (the same page) |
| `vigyl://open/terminal` | the terminal, if it is on |

Nothing else is accepted: no query string, no fragment, no other host or
path, lower case only. Links can never run a command or pass a token or
setting. A refused link is noted in the app's log with its query removed.

## Building it yourself

```bash
npm ci
npx turbo run build --filter=@vigylx/desktop
cd packages/desktop
npx electron .                                  # run from source
npx electron-builder --dir --publish never      # an unpacked app in release/
```

Electron 45 downloads its own binary the first time `electron` runs (it has
no install script, so npm 11's install-script approval does not apply).
electron-builder downloads the Electron it packages by itself.
`node packages/desktop/scripts/make-icons.js` redraws the icons.
