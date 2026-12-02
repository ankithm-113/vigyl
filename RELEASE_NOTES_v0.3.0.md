# Vigyl v0.3.0 — the mobile app

> **Changed since v0.3.0 (2 December 2026):** a phone with **no screen lock** (no fingerprint or face unlock, and no
> passcode) can no longer approve a destructive command. Approve now says *"Enable a screen lock to approve this
> action."* Deny still works. This applies to app builds made from `main`; the `v0.3.0` tag itself approved such phones
> without a prompt, as described below. ([commit 1f80f86](https://github.com/ankithm-113/vigyl/commit/1f80f86))

v0.1.0 ran commands on your server from Telegram and fixed failed builds.
v0.2.0 added your cloud services. v0.3.0 is **the Vigyl app for iOS and
Android**: the same daemon, the same commands and approvals, from your phone,
with a live view of what each of the daemon's agents is doing.

Telegram keeps working. The app is a second way in, not a replacement.

```
CMD       you type "run the tests", the output streams back line by line
AGENTS    Supervisor · Machine Peer · Monitor · MCP Guy, each showing what it is doing now
HISTORY   every command, six statuses, tap one to see its full output
SERVERS   several servers, switch between them, add and delete with confirmation
```

## What is new

### The app

- **Plain-English commands** with a live output stream, the same as the Telegram
  bot: Vigyl turns them into shell commands, runs them in your workspace, and
  streams the output back.
- **Approvals on the phone.** Anything destructive pauses and shows **the exact
  command that will run**. Approve asks for Face ID or your fingerprint, with your
  passcode as the fallback. Deny never asks.
- **The Digital Twin** (AGENTS tab): the daemon's four agents, each with its
  current state (parsing, routing, executing, healing, watching, classifying,
  calling a tool), driven by real events from the daemon, not an animation on a
  timer.
- **History**: past commands with their status (pending, running, waiting for
  approval, succeeded, failed, denied), expandable output, and a clear button
  that asks first.
- **Several servers**: add each one with its own device id and secret; switch
  with a tap.
- **Local notifications** for an approval waiting, a failed command and a
  successful self-heal, each shown once (a reconnect never repeats one).
- **A ready screen**: connected with no commands yet, Home offers three example
  commands; tapping one fills the command bar, it never sends by itself.

### The daemon

- **WebSocket interface for the app**, off by default:

  ```jsonc
  // vigyl.config.json
  "ws": { "enabled": true, "port": 8472, "host": "127.0.0.1" }
  ```

- **`agent_state` events**: what each agent is doing, sent when it changes and
  as a snapshot when a device connects.
- **Approval requests carry the exact command** and the daemon's clock, so the
  phone can show what will run and judge expiry by the daemon's time, not its own.
- **A startup warning** whenever `ws.host` is not loopback (see below).

## Pairing a phone

```bash
vigyl device add "my phone"     # prints a device id and a secret, once
```

Type both into the app under **SERVERS**, with the server's host and port.

## Security, plainly

- **Every connection is signed**: HMAC-SHA256 over the device id, a timestamp and
  a fresh nonce. The secret itself never crosses the network. A signature older
  than two minutes, or one replayed inside that window, is refused.
- **The secret stays in the phone's keychain / keystore**, marked this-device-only:
  it is never synced to another device or restored onto one. The app never shows
  it again after you save it, and the phone's password manager is told not to
  offer to save it.
- **Approvals fail closed.** If the biometric check is cancelled, fails or
  errors, nothing is approved and you can try again. An approval that expires
  (5 minutes by default, on the daemon's clock) while you are confirming is not
  sent.
- **A phone with no screen lock is not locked out**: with no biometrics and no
  passcode, Approve works without a prompt, because there is nothing to check
  against. Set a passcode if you want the check.
- **The connection is not encrypted.** The app speaks plain `ws://`. The daemon
  binds `127.0.0.1` by default; bind it to a LAN address only on a network you
  trust, and the daemon will warn at startup that it is reachable. The app asks
  **once per server** before it connects to any host other than the phone itself,
  and asks again if that server's host changes. For anything beyond a trusted
  home network, put both ends on a VPN such as Tailscale and bind to its address.
  Details: [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md#notes-on-specific-fields).
- **The sandbox is the daemon's**, as before: every path is canonicalised and
  must sit inside `workspace_root`. The command blocklist is a speed bump, not a
  boundary; the approval gate is what stops a destructive command. Run the daemon
  as a non-root user.

## How failures are classified

Self-healing works as in v0.1.0: classify the failure, have the model write a
patch, retry, at most three times. The classification is a **fast-path rule
engine**: nine failure types, all 20 cases of our benchmark corpus answered
correctly, about 67 microseconds each.
The cloud model is only asked when the rules cannot place a failure.

There is **no local model** in that loop. The Month 2 benchmark
([`docs/SLM-BENCHMARK.md`](docs/SLM-BENCHMARK.md)) found the small local models
36% accurate at 10–50 seconds a call, and Phi-3 mini could not run on an 8 GB
machine. `@vigylx/slm` remains an optional experiment, not part of self-heal.

## Getting the app

The app is not in the App Store or the Play Store yet. Build it yourself with
EAS; [`docs/BUILDING-THE-APP.md`](docs/BUILDING-THE-APP.md) walks through it:

- **Android**: the `preview` profile builds an APK you can install directly.
- **iPhone**: device builds need a paid Apple Developer account. Without one,
  Expo Go runs everything except the Face ID prompt.

## Upgrade the daemon

```bash
npm install -g @vigylx/cli@latest
vigyl stop && vigyl start
```

Nothing changes for Telegram users. The WebSocket stays off until you enable it.

## Known limits

- **Notifications are local.** They appear while the app is open or in the
  background, not when it has been fully closed. There is no remote push, no push
  token, and nothing leaves the phone for a notification.
- **Approvals do not survive a daemon restart.** A restart clears every pending
  approval; re-send the command.
- **No TLS.** See above: a trusted network or a VPN.
- **No store builds yet.** TestFlight and Play Store testing need the store
  accounts; until then, EAS builds and Expo Go.

## Free and open source

Vigyl is free, self-hosted and AGPL-3.0. The daemon runs on your machine with
your own OpenAI or Anthropic key. There are no accounts, tiers or limits.
