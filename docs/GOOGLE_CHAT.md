# Google Chat direct messages

This optional channel runs commands on your Vigyl host. Allow only trusted operators.
It uses the existing webhook listener and the daemon's approval policy. It adds no MCP tools.

1. Enable the Google Chat API and configure an interactive Chat app in a private Google Cloud project.
   Select HTTP endpoint URL for the authentication audience. Set the endpoint to
   `https://vigyl.example.org/google-chat/messages`, replacing the host. Use Chat API interaction events,
   not the Workspace add-on event format. Limit visibility to your test users.
2. Enable `webhooks.enabled` in Vigyl. Route only POST /google-chat/messages over HTTPS
   to that listener, preserving Authorization. Do not expose other daemon routes.
3. Set these environment variables on the daemon, then restart it.

| Variable | Value |
| --- | --- |
| VIGYL_GOOGLE_CHAT_URL | Exact endpoint above, no trailing slash. Unset to disable. |
| VIGYL_GOOGLE_CHAT_SENDER | Incoming service account from Chat connection settings, service-PROJECT_NUMBER@gcp-sa-gsuiteaddons.iam.gserviceaccount.com |
| VIGYL_GOOGLE_CHAT_USERS | Comma-separated Google resource names such as users/123456789, never display names |
| VIGYL_GOOGLE_CHAT_CREDENTIALS | Outbound service account JSON from the same project, injected through a secret manager. Never commit or log it. |

The outbound app uses only https://www.googleapis.com/auth/chat.bot to post replies in the DM.
No user OAuth, domain-wide delegation or project administrator role is needed.
See [request verification](https://developers.google.com/workspace/chat/verify-requests-from-chat)
and [app authentication](https://developers.google.com/workspace/chat/authenticate-authorize-chat-app).

## Verification

Send /status in a DM. Confirm the reply stays there and a second, unlisted user cannot run commands.
Try a harmless test command requiring approval. Check Deny, then retry and approve.
Destructive actions cannot be approved in Chat. Pair the Vigyl app for these.
An expired button or a second click cannot repeat the decision.
An unauthenticated POST must return 401 when enabled. Disable the URL and restart to remove the route.

Deduplication is in memory for one hour (4096 messages per daemon). Restarting clears it and
invalidates outstanding buttons. Use one daemon per endpoint. If delivery fails, check the
daemon state before retrying a command. A missing reply does not mean the command failed.
