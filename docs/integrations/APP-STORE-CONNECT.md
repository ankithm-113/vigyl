# App Store Connect MCP server

`vigyl-mcp-appstore` reads builds, App Store review state and phased
release progress for one app and, with your approval, pauses a phased
release. It only talks to `https://api.appstoreconnect.apple.com/v1`.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `asc_builds` | read | Latest builds: version, upload date, processing state, expired |
| `asc_review_state` | read | Latest App Store versions and their review state; `needs_attention` is true for a rejection |
| `asc_phased_release` | read | Phased release of one version: state, current day, pause time |
| `asc_pause_phased_release` | write | Pause a phased release |

Crash rates are **not available** through the App Store Connect API (they are
in Xcode Organizer); `asc_review_state` says so rather than inventing one.
Only `read` tools run without a person.

## API key (least privilege)

Each request carries an ES256 JWT that this server makes with `node:crypto`
from your API key. It lives at most 20 minutes (Apple's limit) and a fresh
one is made per request; the key itself never leaves the machine.

1. App Store Connect, Users and Access, Integrations, **App Store Connect
   API**: create a key.
2. Give it the **Developer** role to only look. Pausing a phased release needs
   **App Manager**; give that only if Vigyl may pause releases.
3. Download the `.p8` file (once only) and note the key id and issuer id.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "appstore",
      "command": "vigyl-mcp-appstore",
      "env": {
        "ASC_KEY_ID": "${ASC_KEY_ID}",
        "ASC_ISSUER_ID": "${ASC_ISSUER_ID}",
        "ASC_PRIVATE_KEY_FILE": "${ASC_PRIVATE_KEY_FILE}",
        "ASC_APP_ID": "${ASC_APP_ID}"
      }
    }
  ]
}
```

`ASC_APP_ID` is the numeric Apple ID of the app. `ASC_PRIVATE_KEY` (the PEM
inline; a one-line value with literal `\n` pairs is accepted) wins over the
file. A wrong clock makes Apple refuse the token (HTTP 401).

## Alerting

Poll `asc_review_state` from a schedule or agent and alert when
`needs_attention` is true (rejected, metadata rejected, invalid binary).

## Not proven yet

Tested against a fake API only.
