# Microsoft Teams

Run Vigyl from Teams by messaging the bot, and approve or deny with an Adaptive
Card. It is off until you turn it on.

> **Status:** built and tested against a fake Bot Connector. The live test waits
> for an Azure bot registration and a public HTTPS URL.

## How it connects

Teams does not offer an outbound connection like Slack's Socket Mode or
Discord's Gateway: Microsoft's Bot Connector POSTs every message to a
**messaging endpoint**. Vigyl serves it as a route on the existing webhook
listener:

```
POST /teams/messages     (on webhooks.host:webhooks.port, default 127.0.0.1:8474)
```

So Teams needs **`webhooks.enabled: true`** and a **public HTTPS URL** that
reaches that listener: the Vigyl relay, or a tunnel such as `cloudflared` or
`ngrok` in front of `127.0.0.1:8474`. Keep the listener on 127.0.0.1 and expose
only the tunnel; the listener itself is plain HTTP.

Every request must carry a Bot Framework token signed by Microsoft. Vigyl checks
it before reading anything: RS256 against Microsoft's published signing keys
(fetched and cached), the issuer `https://api.botframework.com`, the audience
(your app id), the expiry, that the `serviceurl` claim matches the message, and
the key's endorsement for Teams. Anything else gets **401**.

## What it does

| You send | What happens |
|---|---|
| `@Vigyl run <request>` (or just the request in a 1:1 chat) | Runs through the same command path as Telegram and Slack. The answer is a reply in the thread. |
| `@Vigyl status` | The daemon's version, whether it is busy and how many approvals are pending. |
| **Approve** / **Deny** on the card | Shown when a request needs approval. Only the person who asked can press them. |

Text from the server (output, commands, reasons) is put in card text runs that
do not render markdown, so output cannot draw links or formatting.

## Who may use it

- Only the Entra (AAD) object ids in `allowed_aad_object_ids`. Anyone else gets
  "You are not allowed to use Vigyl here." and nothing runs. Enabling Teams with
  an empty list is a config error.
- With `tenant_id` set, only people in that tenant.
- Approvals belong to the person who asked, as `teams:<aad object id>`. A press
  by anyone else is refused, and the daemon's approval store checks the owner
  again, with the expiry and single use.
- **Destructive requests cannot be approved in Teams.** Teams has no biometric
  check, so it may approve only `write`-risk requests. For a destructive one the
  card shows only **Deny** and "approve it in the Vigyl app"; a forged Approve is
  refused and the request stays pending, and it is sent to the owner's paired
  app devices, which may approve it. The risk is read from every kind of
  approval (runbook steps, CI heals, Kubernetes playbooks, grants, schedules and
  workflow steps included). An Enterprise can lift this with
  `channels.chat_destructive_approval: true` ([APPROVALS.md](APPROVALS.md#approvals-by-channel)).
- Ten commands a minute per person.

## Setup

1. In the [Azure portal](https://portal.azure.com), create an **Azure Bot**
   resource. For the type choose **Single Tenant** (your organisation only) or
   **Multi Tenant**. Let it create a new Microsoft App ID.
2. On the bot's **Configuration** page, set the **Messaging endpoint** to your
   public URL plus `/teams/messages`, for example
   `https://vigyl.example.com/teams/messages`.
3. Still on **Configuration**, note the **Microsoft App ID**, then **Manage
   Password > New client secret** and copy the secret's value.
4. On **Channels**, add **Microsoft Teams**.
5. In Teams, add the bot (from the Azure bot's **Open in Teams** link, or with a
   Teams app manifest that names the App ID).
6. Find your Entra object id: Azure portal, **Microsoft Entra ID > Users >** you,
   **Object ID**. For a single-tenant bot, also copy the **Tenant ID**.
7. Put the credentials in `.env` (never in `vigyl.config.json`; a password
   there is refused):

   ```bash
   MICROSOFT_APP_ID=<app id>
   MICROSOFT_APP_PASSWORD=<client secret value>
   ```

8. Add to `vigyl.config.json`:

   ```json
   "webhooks": { "enabled": true, "host": "127.0.0.1", "port": 8474 },
   "teams": {
     "enabled": true,
     "tenant_id": "<tenant id, or empty for multi-tenant>",
     "allowed_aad_object_ids": ["<your object id>"]
   }
   ```

9. Start the tunnel to `127.0.0.1:8474`, restart the daemon, and message the
   bot. The log says `Teams channel started`.

Replies use a client-credentials token for the App ID (from
`login.microsoftonline.com`, the tenant's endpoint when `tenant_id` is set),
cached until shortly before it expires, and are sent only to the Bot Connector
address named in the signed token, over HTTPS.

## Troubleshooting

| Symptom | Check |
|---|---|
| Log: `Teams request refused` with `audience` | `MICROSOFT_APP_ID` is not this bot's App ID. |
| `service_url` or `signature` | Something other than the Bot Connector called the endpoint, or a proxy rewrote the body. |
| Log: `teams is enabled but webhooks.enabled is off` | Turn `webhooks.enabled` on: it runs the listener. |
| No answer in Teams, nothing in the log | The messaging endpoint URL or the tunnel is wrong: Azure's **Test in Web Chat** shows the error. |
| `Teams reply failed` | The client secret expired or is wrong. |
| "You are not allowed to use Vigyl here." | Your object id is not in `allowed_aad_object_ids`, or the tenant does not match `tenant_id`. |
