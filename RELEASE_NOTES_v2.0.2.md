# Vigyl v2.0.2 - fixes from the first live checks

A small release. Every fix here came from running Vigyl for real on a Mac.

## Fixed

- **Telegram is optional.** A daemon with no bot token now starts and works
  through the phone app, Slack, the dashboard and the API. When Telegram
  polling stops, the daemon exits only if nothing else can reach it; with the
  app connected it alerts the app once and keeps retrying.
  ([configuration](docs/CONFIGURATION.md))
- **Questions in the terminal never crash.** Without a keyboard attached (a
  script, a pipe, CI), `vigyl plugin enable` and every other "type yes" question
  crashed. Now a missing answer is always a no: nothing changes, and the command
  says so. Use `--yes` in scripts where a command offers it.
- **node-pty works after a plain install.** npm 11 blocks install scripts, and
  node-pty's prebuilt helper lost its execute bit, so every command failed with
  `posix_spawnp failed`. The repository's own postinstall restores it.

- **The Android app connects to a daemon on your network.** The first real APK
  could not open its plain `ws://` connection (Android release builds block
  cleartext traffic; Expo Go does not), so it stayed on "Reconnecting". The app
  still asks before it uses plain ws:// to any machine but the phone itself.

## Install or upgrade

```bash
npm install -g @vigylx/cli @vigylx/mcp-servers
vigyl stop
vigyl start
```

- Ankith
