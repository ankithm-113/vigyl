# War-room mode

One shared, live view of an incident for the whole team: the incident's status,
who is doing what, the latest actions and one status line. It replaces the
scattered chat threads.

## Commands

From the app, Telegram, Slack, Discord, Teams or the dashboard terminal:

| Command | What it does |
|---|---|
| `/warroom <incident id>` | open the war room (or show it if it is open) |
| `/warroom` | the open war rooms |
| `/warroom claim [<id>] <task>` | "I am on this": adds a numbered claim with your name |
| `/warroom release [<id>] <n>` | drops claim n (whoever took it, or whoever opened the room) |
| `/warroom status [<id>] <text>` | sets the one status line |
| `/warroom close [<id>]` | closes it |

The incident id may be left out when exactly one war room is open.

## The view

- the incident's severity, status and title (from `/incident`);
- the status line, with who set it and when;
- the claims: who is doing what;
- the latest ten timeline events of the incident (notes, status changes,
  alerts, updates sent).

## Live on every device

Every change (and every `/incident` change while a room is open) is pushed to
every authenticated device, the owner's and the team's, as a WebSocket frame:

```json
{ "id": "warroom", "type": "warroom", "payload": { "incidentId": "inc-...", "title": "...", "severity": "SEV1",
  "incidentStatus": "investigating", "open": true, "statusLine": { "text": "...", "by": "Asha", "at": "..." },
  "claims": [{ "n": 1, "task": "...", "by": "Bo", "at": "..." }],
  "latest": [{ "at": "...", "kind": "note", "by": "Asha", "text": "..." }], "openedAt": "...", "updatedAt": "..." } }
```

The type is additive: older apps ignore it. The app has no incident screen yet,
so the app UI for this frame is a follow-up; the frame, the commands and the
dashboard page work now.

## The dashboard

`http://127.0.0.1:8473/warroom` (signed in) shows the open war rooms. It is
read-only, has no script and refreshes itself every 15 seconds.

## Notes

Nothing here runs anything. Text is cleaned like incident text (control and
direction characters dropped, secrets redacted). War rooms live in
`.vigyl/warrooms/<incident id>.json`.
