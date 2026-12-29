# Google Chat

Run Vigyl from Google Chat by messaging the bot in a direct message, and approve or deny requests. It is off until you turn it on.

## How it connects

Google Chat sends HTTP POST requests to a webhook endpoint:

```
POST /google-chat/messages     (on webhooks.host:webhooks.port)
```

Enable webhooks (`webhooks.enabled: true`) and expose a public HTTPS URL pointing to the webhook listener.

## Setup

1. In the Google Cloud Console, create a Chat app and configure the HTTP endpoint URL.
2. Set the `GOOGLE_CHAT_BOT_EMAIL` and audience credentials in `.env`:

   ```bash
   GOOGLE_CHAT_BOT_EMAIL=<bot-email>
   ```

3. Add to `vigyl.config.json`:

   ```json
   "webhooks": { "enabled": true, "host": "127.0.0.1", "port": 8474 },
   "google_chat": {
     "enabled": true,
     "allowed_users": ["user@example.com"]
   }
   ```
