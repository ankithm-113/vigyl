# Home-screen widget and Wear OS (Android app)

Android only (there is no Apple account, so no iOS widget, Live Activity or
Apple Watch). Three surfaces, each built so that nothing outside the app can
approve anything or read a secret:

| Surface | Default | What it does |
|---|---|---|
| Approval notification (phone and watch) | always | **Deny** and **Approve on phone**. Both open the app on the phone. |
| "Vigyl status" ongoing notification | off | Server state, last check, deploy in progress, also on the lock screen. Read-only actions: **Refresh**, **Open**, **Health** ([MOBILE.md](MOBILE.md)). |
| Home-screen widget | off (widget data) | Server name, Up / Degraded / Unreachable, last check, "Deploying". Tap opens the app. |

Turn them on under **SERVERS > SETTINGS**.

## Wear OS: notifications, not a watch app

Expo cannot easily build a separate Wear OS app. Android already bridges a
phone's notifications and their action buttons to a paired Wear OS watch, so
the watch gets the approval notification and the status notification.

- **Approve on phone** never approves. It opens Vigyl on the phone, brings up
  that approval and starts the same biometric prompt as the Approve button
  (fingerprint, face or device passcode). The approval is sent only after the
  phone confirms. With no screen lock, approving is blocked, as in the app.
- **Deny** opens Vigyl on the phone, which sends the deny through the app's
  existing deny path. That is the typed deny frame over the device's
  authenticated connection (HMAC over the device secret). Without that
  connection nothing is sent: the deny waits up to 2 minutes for the app to
  reconnect, then gives up. The approval is still on screen.
- A notification carries only the daemon's approval id. It never carries the
  device secret or anything else that could authorize a decision.
- The status notification's **Refresh** is read-only. It asks the
  server for its alerts again (`/alerts`) and redraws.

A real Wear OS app (a tile, a complication, or approving with a confirmation
on the watch) is a follow-up. It needs a native Wear module and its own
review of how a decision on the watch is authenticated.

## The widget

- It shows only what the app writes to one small record (`vigyl.widget.v1`):
  the server's display name, its health, when the phone last heard from it,
  whether something is running and whether a deploy is running. It never
  holds the device id, host, secret, relay credential, command text, output or
  alert text. A deploy is recognised from the request ("deploy", "release",
  "roll out", ...), but only the fact is stored.
- The ws client fills the stores, and the app turns them into that record.
  With widget data off, the record is deleted and the widget shows "Widget
  data is off".
- Health: **Up** when connected, **Degraded** when the newest health alert in
  the last 30 minutes is an error or critical, and **Unreachable** when the
  phone is not connected.
- Tapping the widget opens the app. Nothing else on it is clickable and no
  action runs from it. Android redraws it at most every 30 minutes on its own,
  and the app redraws it when something changes while it runs.
- It is a home-screen widget only (`widgetCategory: home_screen`), not a lock
  screen one.

## Where it lives

- `packages/app/src/lib/notificationActions.ts`: categories, response
  parsing and the router (Approve opens the prompt, Deny goes through the
  deny path, the 2-minute queue).
- `packages/app/src/lib/deviceStatus.ts`: the snapshot, the widget record and
  the status notification.
- `packages/app/src/lib/deviceSurfaces.ts` and `hooks/useDeviceSurfaces.ts`:
  keeping both in step with the stores and the settings.
- `packages/app/src/widget/`: the widget (react-native-android-widget) and its
  headless task. It is registered in `index.ts` and loaded lazily, so Expo Go
  still starts.
- `app.json`: the `react-native-android-widget` plugin declares the
  `VigylStatus` widget.

## Testing it on the APK

Needs the EAS APK and, for steps 9 to 12, a Wear OS watch paired to the phone.

**Widget**

1. Long-press the home screen > Widgets > Vigyl > **Vigyl status**. Place it.
   It shows "Widget data is off".
2. In Vigyl: **SERVERS > SETTINGS > Home-screen widget data** on. Within a few
   seconds the widget shows the server name, **Up** and "checked HH:MM".
3. Stop the daemon (`vigyl stop`). The widget turns **Unreachable** and keeps
   the last "checked" time.
4. Start it again and send "deploy the site" (or any request with "deploy" in
   it that runs for a while). While it runs, the widget shows **Deploying** and
   "Deploy in progress since HH:MM". The command text must not appear.
5. Tap the widget. Vigyl opens. Nothing runs.
6. Turn widget data off. The widget goes back to "Widget data is off".
7. Force-stop Vigyl, then remove and re-add the widget. It still draws (the
   headless task), with no crash.

**Status notification**

8. Turn **Status notification** on. An ongoing "Vigyl · <server>"
   notification appears. It is silent and cannot be swiped away. Tap
   **Refresh**: the app opens and the line updates. Turn it off and the
   notification goes away.

**Wear OS (and the phone's notification shade)**

9. Send a request that needs approval, then lock the phone. The approval
   notification appears on the phone and the watch with **Deny** and
   **Approve on phone**.
10. On the watch, tap **Approve on phone**. The watch only says "open on
    phone". The phone needs unlocking. Vigyl opens on the approval and the
    biometric prompt appears. Cancel it: nothing is approved. Approve
    again and pass the prompt: the command runs.
11. Repeat, and tap **Deny** on the watch. Unlock the phone. Vigyl opens and
    the request ends as denied. `vigyl status` or the history shows the
    denial.
12. Repeat with the phone in airplane mode, tap **Deny**, then turn
    airplane mode off within 2 minutes. The deny goes out once the app
    reconnects. After 2 minutes it is dropped and the approval is still on
    screen.
13. With a phone that has no screen lock, **Approve on phone** shows "Enable
    a screen lock to approve this action." and nothing is approved.
