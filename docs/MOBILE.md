# Mobile: offline queue, shortcuts, lock screen, approvals, low bandwidth, incident mode

Part 2, features 67 to 72, in the Android app (`packages/app`). They build on
the voice, notification and widget work in [VOICE.md](VOICE.md) and
[ANDROID-WIDGETS-WEAR.md](ANDROID-WIDGETS-WEAR.md). Same rules as there:
nothing outside the app can approve anything, and approving always needs the
live, authenticated connection and the biometric prompt
([APPROVALS.md](APPROVALS.md)).

| Feature | What it does | Where |
|---|---|---|
| 67 Offline queue | Commands typed with no connection wait, marked PENDING, and go out in order when it is back | `lib/offlineQueue.ts`, `lib/queueDispatch.ts`, `components/QueuePanel.tsx` |
| 68 Shortcuts | Launcher shortcuts and "Hey Google" App Actions for read-only checks | `lib/shortcuts.ts`, `plugins/withVigylShortcuts.js`, `hooks/useMobileFeatures.ts` |
| 69 Lock screen | The status notification shows on the lock screen with Refresh, Open and Health | `lib/notificationActions.ts`, `lib/deviceStatus.ts` |
| 70 Approval notifications | The exact command, the server and the risk, secrets hidden | `lib/approvalText.ts`, `lib/redact.ts`, `lib/notifications.ts` |
| 71 Low-bandwidth mode | Results arrive as their first and last lines; the full log on request | `lib/lowBandwidth.ts`, daemon `low-bandwidth.ts` |
| 72 Incident mode | One screen for an open incident: status, timeline, last actions, big buttons | `screens/IncidentModeScreen.tsx`, `lib/incidentMode.ts` |

Settings live under **SERVERS > SETTINGS**.

## 67. Offline queue

- With no connection, the command bar stays on. What you send is kept on the
  phone (secure storage), shown with a **PENDING** chip and its age, and sent
  in the order you typed it once the connection is back.
- At most 20 per server. A full queue refuses; it never drops anything itself.
- **It never holds an approval.** "approve", "deny", "yes", "/approve ...",
  "/incident approve ...", "/grant deny ..." and the like are refused with
  "Approvals cannot be queued". You approve when you are back online, with
  your fingerprint or passcode.
- A queued command that needs approval waits for a **fresh** one: the daemon
  asks for it after the command is sent, and you answer it in the usual
  approval screen. The rest of the queue waits for that decision.
- A command typed more than 30 minutes before it would be sent asks **"Still
  send this?"** first. DROP IT removes it.
- Each command leaves the queue before it is sent, so it is sent at most
  once. If it could not be handed to the socket at all, it goes back.
- A command that fails, is denied, or whose approval expires stops the
  queue: the rest may depend on it. **SEND THE REST** or **CLEAR**.
- Not queued: a device the server refused (unauthorized), or a LAN server
  you have not yet agreed to reach over plain ws://.

## 68. Shortcuts and Google Assistant

The checks are a fixed allow-list in `lib/shortcuts.ts`:

| Id | Label | Does |
|---|---|---|
| `health` | Is production healthy? | Sends `/health` (CPU, memory, disk and current health alerts) |
| `incidents` | Open incidents | Sends `/incident list` |
| `alerts` | Recent alerts | Opens the Alerts screen |
| `agents` | What is running | Opens the Agents screen |

- Every shortcut, link and App Action carries only an id and opens
  `vigyl://shortcut/<id>`. The handler looks the id up in the allow-list and
  runs the list's own text; anything else is refused. So no voice phrase,
  link or forged shortcut can run a write, a destructive request or an
  approval. Both commands are answered by the daemon without the shell or a
  model.
- **Static shortcuts** (all four) and the App Action capability
  (`actions.intent.OPEN_APP_FEATURE`) come from the config plugin
  `plugins/withVigylShortcuts.js` in `app.json`. It writes
  `res/xml/vigyl_shortcuts.xml` and points the main activity at it.
- **Dynamic shortcuts** for your saved checks (up to four; "Is production
  healthy?" by default) use `expo-quick-actions`. Choose them under
  **SHORTCUTS (READ-ONLY CHECKS)** in settings.
- Offline, a shortcut's check waits in the offline queue like a typed command.
- Siri is out of scope: there is no Apple build.

## 69. Lock screen and quick controls

No Quick Settings tile: no maintained Expo package without an install script
was found for one. Instead the ongoing **Vigyl status** notification (turn it
on in settings) now:

- shows on the lock screen in full (its channel is public). It only ever
  holds the server name, up / degraded / unreachable, the last check and
  whether a deploy runs, never a command, output or secret;
- has three read-only actions: **Refresh** (asks `/alerts` again), **Open**
  and **Health** (the allow-listed `health` check, nothing else).

## 70. Approval notifications

The approval notification now reads:

```
Approve on <server>?
Run: <the exact command the daemon will run>
Server: <server>
Risk: <the daemon's reasons>
```

- Control and text-direction characters are removed, each line is one line,
  then secrets are redacted (API keys and tokens, `--password x`, `NAME=...`
  for password, token, secret and key names, `Authorization: Bearer ...`,
  `user:pass@` in a URL), and only then is it cut to length, by code point.
  Cutting first could leave the start of a secret.
- **Approve on phone** opens the app on that approval and starts the
  biometric prompt, as before. **Deny** is a button on the notification
  itself; it opens the app so the deny goes out over the device's
  authenticated connection, as before.
- Android may hide notification contents on a locked screen if you chose
  that in Android's settings; the app does not override it.

## 71. Low-bandwidth mode

- A manual switch in settings (the app has no NetInfo dependency, so it does
  not switch on by itself on a metered or slow network). Off by default.
- On, and with a server that says `low_bandwidth` in its hello, each command
  frame carries `"low_bandwidth": true`. The daemon answers with the first 5
  and last 5 lines and a count (`data.lowBandwidth: { totalLines,
  omittedLines }`), lines cut at 200 characters. Short output is sent whole.
- The full output stays in the daemon's memory for that device only, for its
  last 5 summarized results, until the daemon restarts. **FULL LOG** on the
  result sends `/logs <request id>`; another device can never read it. A reply
  carries at most the last 48 000 characters (it says when it was cut).
- `/logs` and `/health` are answered by the WebSocket server itself: no shell,
  no model, no history, no billing.

Protocol (additive; an older daemon ignores the field and sends everything):

```json
{ "id": "r1", "type": "command", "payload": { "text": "npm run build", "low_bandwidth": true } }
```

## 72. Incident mode

- While an incident is open on the active server, the command screen shows a
  red banner. Tap it for incident mode. The app reads `/incident list` on
  connect, every minute, and when an error, critical or escalation alert
  arrives (incident commands are not billed and run nothing).
- Incident mode hides the tab bar and everything else and shows: severity,
  status, service and start time; the latest 10 timeline entries
  (`/incident timeline <id>`, refreshed every 30 seconds); the last 5 actions
  from this phone; and two big buttons:
  - **APPROVE PENDING**: the oldest approval waiting that is not a rollback.
  - **ROLLBACK**: the oldest approval waiting whose command reads as a
    rollback (rollback, roll back, revert, undo).
- Both open the normal approval screen with the biometric prompt (the same
  path as "Approve on phone"). **DENY** under each uses the normal deny path.
  Offline, the buttons are off. **EXIT** goes back to the command screen.

## Packages

- `expo-quick-actions` 6.0.2 (dynamic launcher shortcuts). No install script
  (its `prepare` runs only for git installs). Its native part builds only on
  EAS; in Expo Go and Jest it is absent and the app carries on without it.
- The config plugin uses `expo/config-plugins`, which ships with Expo.

## Testing it on the APK

Needs the EAS APK (development or preview profile), a running daemon from
this branch, and the phone paired. Install fresh: Android keeps a channel's
lock-screen setting from the first install.

**Offline queue (67)**

1. Connect, then turn on airplane mode. The status shows reconnecting and the
   command bar stays on.
2. Send `run the tests`, then `show disk usage`. Both show **PENDING** with
   their age, in that order.
3. Send `approve`, then `/incident approve x`. Each is refused with
   "Approvals cannot be queued" and the text stays in the box.
4. Turn airplane mode off. Both run, in order (`vigyl status` or the history
   shows the order). The PENDING rows go away.
5. Offline again, send `clean up the build folder` (anything that needs
   approval), then `run the tests`. Back online: the approval screen appears
   for the first one and the second waits. Approve with your fingerprint: the
   first runs, then the second. Repeat and Deny: the second stays pending
   with **SEND THE REST** and **CLEAR**.
6. Offline, queue a command, wait 31 minutes (or set the phone clock 31
   minutes ahead), reconnect. "Still send this?" appears. DROP IT: it is not
   sent.
7. Force-stop the app with items queued, reopen it: they are still there.

**Shortcuts (68)**

8. Long-press the Vigyl icon: Health, Incidents, Alerts and Agents (static)
   and "Is production healthy?" (dynamic). Tap Health: the app opens on CMD
   and `/health` answers "Healthy. CPU x%, memory y%, disk z%." Tap Alerts:
   the Alerts screen opens.
9. In settings, turn on "Recent alerts" under SHORTCUTS: long-press the icon
   again, it is listed. Turn it off: it goes.
10. "Hey Google, open health in Vigyl" (or "open production healthy in
    Vigyl"): the health check runs. Ask it to "open deploy in Vigyl": the
    app opens and nothing runs.
11. From a computer: `adb shell am start -a android.intent.action.VIEW -d
    "vigyl://shortcut/deploy" com.nulldesk.vigyl`. The app opens, nothing
    runs. With `vigyl://shortcut/health` the health check runs.

**Lock screen (69)**

12. Turn on **Status notification**, lock the phone. The notification shows
    the server and its state on the lock screen with Refresh, Open and
    Health. Health opens the app (after unlocking) and runs only `/health`.

**Approval notifications (70)**

13. Send `run PGPASSWORD=hunter2 psql -c "select 1"` worded so it needs
    approval (or any command with a token or `--password`), and leave the
    app. The notification reads "Approve on <server>?", then "Run: ..." with
    `[REDACTED]` in place of the secret, the server and "Risk: ...". The
    secret never shows, also not on a paired watch.
14. Approve on phone: the biometric prompt. Deny: the request ends denied.

**Low-bandwidth mode (71)**

15. Turn on **Low-bandwidth mode**. Run something with long output
    (`npm test` in the sandbox). The result shows 11 lines and "Low-bandwidth:
    N of M lines left out".
16. Tap **FULL LOG**: the whole output appears. Restart the daemon and tap it
    on an older result: "The full log is no longer on the server."
17. Turn the mode off: the next long result arrives whole.

**Incident mode (72)**

18. On the server: `vigyl incident open "Checkout returns 502" --severity SEV1`.
    Within a minute (or at once on reconnect) the red banner shows on CMD.
19. Tap it: incident mode, no tab bar, the status and the timeline. Add a
    note (`vigyl incident status <id> identified "bad deploy"`): it appears
    within 30 seconds.
20. From the app, ask for something that needs approval and one rollback
    ("roll back the last deploy"). Back in incident mode: APPROVE PENDING and
    ROLLBACK. Each opens the approval with the biometric prompt; DENY denies.
21. Resolve the incident: the banner goes and incident mode says "No open
    incident." EXIT returns to CMD.
