# Month-end phone test (A6)

Use a trusted private Wi-Fi network and the disposable sandbox below, never
an actual project. The daemon, Expo development server and phone must be on
that same network. Do not forward any router ports or use public Wi-Fi.

## 1. Check your credentials (A1)

You need Vigyl installed, the app's dependencies already present, and a
working OpenAI key in your Vigyl config. Telegram must also be configured;
`vigyl start` checks both credentials.

Open PowerShell in the directory where you normally run Vigyl (for the local
checkout, this is the repository root). Keep using this same window for all
`vigyl` commands, including cleanup. It must use the sandbox:

```powershell
cd C:/Users/ankit/OneDrive/Desktop/Vigyl
New-Item -ItemType Directory -Force -Path C:/Users/ankit/vigyl-sandbox
$env:VIGYL_WORKSPACE = 'C:/Users/ankit/vigyl-sandbox'
vigyl doctor
```

**Expect:** green checks for `Config file`, `Workspace writable` (the sandbox
path), `OpenAI key`, `Telegram token` and `Command parsing`. Do not proceed if
any of these fail. Fix A1 first if the OpenAI check is red. A warning that the
daemon is not running is fine.

## 2. Find the laptop's Wi-Fi address

```powershell
ipconfig
```

Find **Wireless LAN adapter Wi-Fi**, then its **IPv4 Address** line. Note the
address (for example, `192.168.1.20`). Do not use the default gateway, an IPv6
address, `127.0.0.1`, or a VPN/virtual adapter address.

## 3. Configure the daemon for this test

Stop any running daemon from the same PowerShell window first:

```powershell
vigyl stop
```

**Expect:** `Vigyl stopped.` or `Vigyl is not running.` (or a stale PID file
cleanup). Do not continue if the stop failed.

Vigyl loads `vigyl.config.json` in the current directory by default. If
`VIGYL_CONFIG` is set (in the environment or the local `.env`), that path
wins. Open the config file you actually use:

```powershell
notepad vigyl.config.json
```

If you have a `VIGYL_CONFIG` override, open that file instead. Keep the
existing credentials and other settings. Add or replace the top-level `ws`
object with this JSON, substituting the IPv4 address from step 2:

```json
"ws": { "enabled": true, "port": 8472, "host": "192.168.1.20" }
```

Keep the surrounding JSON valid (commas between fields, no duplicate `ws`
object). The `VIGYL_WORKSPACE` value set in step 1 overrides the workspace in
this config for the test. If you have customized `hitl.require_for`, make
sure it still includes `delete` (the default list does). Keep the other
approval rules intact. Save and close Notepad.

**Expect:** when the daemon starts, it logs a warning that the WebSocket
server is reachable from the network and traffic is plain `ws://` with no TLS.
That is expected: commands and output are not encrypted. Only use the specific
LAN address on a network you trust; do not bind to `0.0.0.0`.

See [Configuration](CONFIGURATION.md) for config precedence and the `ws`
settings.

## 4. Windows Firewall

When Node first listens on the network (in step 6 or 7), Windows Firewall may
ask whether to allow access. Tick **Private networks** only; leave **Public
networks** unticked. Allow access. Do not turn off the firewall. If you are
not on your own trusted private Wi-Fi, stop here.

## 5. Create a test device

In the same PowerShell window:

```powershell
vigyl device add "my phone"
```

**Expect:**

```text
✓ Device added
  Label:     my phone
  Device ID: <device id>
  Secret:    <secret>

  Copy the secret now — it is not shown again.
  Anyone holding it can run commands on this machine.
  Stored in <sandbox path>/.vigyl/authorized_devices.json
```

Keep the full ID and secret handy for step 8. Do not photograph, post, or
send the secret to anyone. `vigyl device list` can show the ID later but never
the secret.

## 6. Start Vigyl

```powershell
vigyl start
vigyl status
vigyl logs --tail 50
```

**Expect:** `Vigyl is running in the background (PID ...)`, then `Vigyl is
running (PID ...)` with an uptime and `Workspace:` pointing to
`C:/Users/ankit/vigyl-sandbox` (Windows may display backslashes). **Stop if the
workspace is anything else.** In the logs, look for the expected "WebSocket
server is listening on ... reachable from the network" warning from step 3.
A running daemon alone does not prove the WebSocket started; check the logs
for any `WebSocket server could not start` error.

## 7. Open the app on your phone

1. Install **Expo Go** from the App Store or Google Play. Connect the phone to
   the same trusted Wi-Fi as the laptop.
2. Open a **second** PowerShell window and run:

   ```powershell
   cd C:/Users/ankit/OneDrive/Desktop/Vigyl/packages/app
   npx expo start --go
   ```

   `--go` selects Expo Go rather than the development client.
3. Wait for Metro to show a QR code. Scan it with Expo Go (Android) or the
   Camera app (iPhone) and open the project in Expo Go. Leave Metro running.
   Allow notifications if the phone asks.

**Expect:** the Vigyl app opens with the four tabs `CMD`, `AGENTS`, `HISTORY`
and `SERVERS`.

## 8. Add the server and check the connection

1. Tap **SERVERS**, then **+ ADD SERVER**.
2. Fill in the fields:

   | Field | Enter |
   |---|---|
   | NAME | `Sandbox laptop` |
   | HOST | The Wi-Fi IPv4 address from step 2, without a URL scheme |
   | PORT | `8472` |
   | DEVICE ID | The complete Device ID from step 5 |
   | SECRET | The complete Secret from step 5 |

3. Tap **CONNECT SERVER**. If the new server is not marked **ACTIVE**, tap
   its card. Switch to **CMD**.
4. The **Not encrypted** card appears the first time for this server. Read
   the warning. Only on your own trusted network, tap **I TRUST THIS NETWORK,
   CONNECT**.

**Expect:** the badge turns green and displays **LIVE** (accessibility label
`Connected`). The command input is enabled. The trust card does not reappear
when reconnecting to the same saved host.

## 9. Phone test checklist

Stay in the sandbox. For approval checks, use only a new empty disposable
folder, not any existing build output. In the first PowerShell window,
prepare the test folder:

```powershell
New-Item -ItemType Directory -Path C:/Users/ankit/vigyl-sandbox/phone-test-build
```

If that folder already exists, stop and choose a different unused test
folder name and substitute it in every request below. Do not approve any
command which touches other files or folders. Recreate the empty folder with
the same command before any later test if an approval removed it.

- [ ] **Streaming output:** In CMD, tap `show disk usage` to fill the command
  bar and tap the send arrow. The output appears as it arrives and the command
  reaches a final status.
- [ ] **Agents:** Send `show disk usage` again and immediately tap AGENTS.
  SUPERVISOR parses/routes, MACHINE PEER executes, and MONITOR watches the
  output; they return to idle afterwards. A fast command may finish before
  you switch tabs. MCP GUY stays idle for a local disk command.
- [ ] **Approval:** In CMD, ask `delete the empty phone-test-build folder`.
  Expect **APPROVAL REQUIRED** with the exact planned command under **WILL
  RUN**. If it does not show a command limited to that disposable folder,
  tap Deny; do not approve an unexpected command.
- [ ] **Deny:** On that approval, tap **DENY**. Expect no fingerprint, Face
  ID or passcode prompt and no deletion.
- [ ] **Device authentication:** Repeat the approval request. Tap **APPROVE**
  only if the shown command targets only the empty test folder. Expect the
  phone's fingerprint, Face ID or device passcode prompt. Cancel it first:
  the approval must not go through. On a repeat attempt, successful device
  authentication allows the approved action. Face ID on iPhone needs a
  development build (A9); see [Building the app](BUILDING-THE-APP.md).
- [ ] **No screen lock:** On a disposable test phone that has no screen lock
  (not your everyday phone), repeat the approval check. Tap **APPROVE**.
  Expect `Enable a screen lock to approve this action.` and no approval sent.
  Tap **DENY**: it still works without an authentication prompt. Skip this
  check if you do not have a suitable test phone; keep your normal phone locked.
- [ ] **History:** Tap HISTORY. Expect the command requests and their final
  results for the selected server. Tap a row that has output to expand it.
- [ ] **Local notification:** With notifications permitted, send the same
  approval request and immediately put the app in the background (do not
  force-close it). Expect a `Vigyl: approval needed` notification if the
  WebSocket event reaches the app while it is backgrounded. Return to the
  app and deny the request. This is a local notification, not remote push:
  if the OS suspends the app or closes its socket, background delivery is not
  guaranteed. Record that separately from a failed foreground notification.
- [ ] **Reconnect:** Keep CMD open and turn off Wi-Fi on the phone. Expect
  **RECONNECTING** when the socket detects the loss. Turn Wi-Fi back on and
  wait for **LIVE** again. The command bar is disabled while disconnected.


## 10. Troubleshooting

| What you see | What to check |
|---|---|
| Cannot connect / RECONNECTING | Phone and laptop on the same trusted Wi-Fi? Correct current IPv4 address in HOST and `ws.host`? Port `8472` in both places? Node allowed on private networks in Windows Firewall? Run `vigyl status` and `vigyl logs --tail 50` in the first window. If the IP changed, stop Vigyl, update the config, restart it and remove/re-add the app server using the new address. |
| UNAUTHORIZED | Check the Device ID and Secret for typos. Run `vigyl device list` in the first window to confirm the ID exists. Under SERVERS, DELETE the incorrect entry, confirm REMOVE, then add it again with the correct credentials. If the secret is lost, revoke that device and create a new one with step 5. |
| Connected but nothing happens on commands | Run `vigyl doctor` in the first window. `OpenAI key` and `Command parsing` must both be green. Fix A1 before retrying. |

## 11. After the test

In the first PowerShell window:

```powershell
vigyl stop
vigyl device list
$deviceId = Read-Host 'Enter the test device ID from the list'
vigyl device revoke $deviceId
```

**Expect:** `Revoked <device id>`. Revocation alone does not terminate an open
connection; stopping the daemon first ensures that the old connection is gone.
Remove the test server entry under SERVERS (DELETE, then REMOVE) to clear its
secret on the phone.

Edit the same Vigyl config from step 3 again. To keep WebSocket access local,
restore:

```json
"ws": { "enabled": true, "port": 8472, "host": "127.0.0.1" }
```

Or set `enabled` to `false` if the WebSocket is not needed at all. Save the
config. Close the first PowerShell window to discard the temporary
`VIGYL_WORKSPACE` override. Stop Metro with Ctrl+C in the second window.
Do not restart Vigyl on the LAN after the test.
