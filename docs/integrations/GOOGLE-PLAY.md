# Google Play MCP server

`vigyl-mcp-googleplay` reads your app's release tracks, rollout percent,
a reviews summary and the crash rate, and, with your approval, changes or
halts a staged rollout. It signs in as a Google service account (an RS256
JWT exchanged at `https://oauth2.googleapis.com/token`) and only talks to
`androidpublisher.googleapis.com` and `playdeveloperreporting.googleapis.com`.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `play_tracks` | read | Every track with each release's status and rollout percent |
| `play_reviews_summary` | read | Count, average stars and star spread of the latest reviews (no names, no texts) |
| `play_crash_rate` | read | Daily crash rate and user-perceived crash rate from Play Vitals |
| `play_update_rollout` | write | Set the staged release's rollout percent (100 completes it; resumes a halted one) |
| `play_halt_rollout` | destructive | Halt the staged rollout on a track |

Every change runs in a Play "edit" that is committed only when the change
applied; a failed change deletes its edit, so nothing half-done is left.
Halting is tagged destructive because it affects every user still waiting
for the update. Only `read` tools run without a person.

`play_tracks` also opens (and deletes) an edit: the Play API has no other way
to read tracks. An edit open in the Play Console at the same moment can make
one of the two fail; try again.

Crash rate comes from the Play Developer Reporting API. If that API is not
enabled, or the account cannot see vitals, the tool answers
`available: false` instead of guessing. Vitals lag about two days.

## Service account (least privilege)

1. In Google Cloud, create a service account in any project and enable the
   **Google Play Android Developer API** and the **Google Play Developer
   Reporting API** there. Create a JSON key.
2. In Play Console, Users and permissions, invite the service account's
   email for **this app only** with:
   - **View app information** (tracks, reviews, vitals) to only look;
   - add **Release to production, exclude devices, and use Play App Signing**
     (or the testing-track release permission) only if Vigyl may change
     rollouts.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "googleplay",
      "command": "vigyl-mcp-googleplay",
      "env": {
        "GOOGLE_PLAY_SERVICE_ACCOUNT_FILE": "${GOOGLE_PLAY_SERVICE_ACCOUNT_FILE}",
        "PLAY_PACKAGE_NAME": "${PLAY_PACKAGE_NAME}"
      }
    }
  ]
}
```

`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (the key JSON inline) wins over the file.
Keep the key out of repositories; errors name the variable, never its value.

## Alerting

Watch `play_crash_rate` and `play_tracks` from a schedule or agent and alert
when the crash rate jumps or a release goes `halted`.

## Not proven yet

Tested against a fake API only.
