# WhatsApp

Send Vigyl requests from WhatsApp, approve them with reply buttons, and get
alerts. It uses Meta's WhatsApp Cloud API. Off by default.

```
your message ("restart the web service")
  -> Meta -> POST https://<your host>/whatsapp/webhook
  -> X-Hub-Signature-256 checked (HMAC-SHA256 of the raw body, your app secret, constant time)
  -> your number is on whatsapp.allowed_numbers? (anyone else gets no reply)
  -> the normal command path, as owner whatsapp:<+number>
  -> the reply, or an approval with buttons: [Approve] [Deny]
```

## What you need

- A Meta business account with a WhatsApp Business app (developers.facebook.com,
  "Create app", type Business, add the WhatsApp product).
- The phone number id (WhatsApp, API Setup: "Phone number ID", digits; not the
  phone number itself).
- A permanent access token: a system user in Business Settings with the
  `whatsapp_business_messaging` permission. The temporary 24-hour token from
  API Setup works for a first test only.
- The app secret (App settings, Basic).
- A public HTTPS URL that reaches the Vigyl webhook listener. Meta does not
  call plain HTTP. Use a reverse proxy (Caddy, nginx) or a tunnel
  (cloudflared) in front of `webhooks.port` (8474).

## Turn it on

`.env` (never in `vigyl.config.json`; a copy there is refused):

```
WHATSAPP_TOKEN=<the system user access token>
WHATSAPP_APP_SECRET=<the app secret>
WHATSAPP_VERIFY_TOKEN=<any random text, 16 characters or more, that you choose>
```

`vigyl.config.json`:

```jsonc
"webhooks": { "enabled": true, "host": "127.0.0.1", "port": 8474 },
"whatsapp": {
  "enabled": true,
  "phone_number_id": "1098765432",
  "allowed_numbers": ["+919800000000"],   // E.164: + country code + number, no spaces
  "alert_template": "",                    // see "Alerts" below
  "alert_template_language": "en",
  "max_alerts_per_hour": 10
},
"channels": { "chat_destructive_approval": false }
```

Start Vigyl, then in Meta's WhatsApp Configuration set:

- Callback URL: `https://<your host>/whatsapp/webhook`
- Verify token: the same `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the `messages` field.

Meta sends a GET with `hub.mode=subscribe`, your verify token and a challenge;
Vigyl answers the challenge only when the token matches (compared in constant
time). The log says "WhatsApp webhook verified by Meta".

## Who may use it

Only the numbers in `allowed_numbers`. A message from any other number is not
answered at all, and the number is not logged. Each number is its own owner
(`whatsapp:+919800000000`): its history and approvals are separate, and one
number cannot approve another's request.

A message older than 10 minutes (a redelivery after an outage) is not run.
Meta may deliver a message twice; Vigyl runs it once.

## Approvals

When a request needs approval, Vigyl sends what would run and why, with reply
buttons:

- a **write** (restart, deploy, edit): **Approve** and **Deny**;
- a **destructive** request (delete, drop, kill, prune, wipe, rollback, ...):
  **Deny** only, and "approve it in the Vigyl app". WhatsApp has no biometric
  check, so it may not approve destructive work. Send the request from the
  Vigyl app, where it is approved with your fingerprint.

The risk is checked again when Approve is pressed. An approval this daemon did
not show to that number (for example after a restart) is never approved from
WhatsApp. The approval store then checks the owner, the expiry and single use.

`channels.chat_destructive_approval: true` lets chat channels approve
destructive requests too. It is an explicit Enterprise policy: leave it off
unless your organisation has decided otherwise.

## Alerts and the 24-hour window

Health, log and escalation alerts go to every allowed number, at most
`max_alerts_per_hour` per number (default 10; messages can cost money).

Meta allows free-form messages only within 24 hours of the person's last
message to the business (the customer-service window). Outside it, only an
approved template may be sent. So:

- within 24 hours of your last message: the alert is sent as text;
- outside it, with `alert_template` set: the template is sent, with the alert
  as its one body parameter;
- outside it, without a template: nothing is sent (the log says so).

To make the template, in WhatsApp Manager, Message templates, create one:

- Category: Utility. Name: for example `vigyl_alert` (lower-case, digits, `_`).
- Language: the code you put in `alert_template_language` (`en`, `en_US`, ...).
- Body: `Vigyl alert: {{1}}`

Wait for Meta to approve it, then set `"alert_template": "vigyl_alert"`.
Sending any message to the bot opens a new 24-hour window.

## Troubleshooting

- 401 in the listener log ("signature missing or wrong"): `WHATSAPP_APP_SECRET`
  is not this app's secret, or a proxy changed the body.
- Verification fails in Meta: the verify token differs, or the URL is not
  HTTPS or not reachable.
- No reply: is your number in `allowed_numbers` exactly as `+<country><number>`?
- "WhatsApp send failed" with status 401 or 190: the access token expired; use
  a system user token.
