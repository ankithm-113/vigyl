# Email intake

Forward alert emails to Vigyl and each one becomes an incident
([INCIDENTS.md](INCIDENTS.md)). Off by default.

```
alert email -> your inbound domain (Mailgun, SendGrid, or your own parser)
  -> POST https://<your host>/email/inbound[/<token>]
  -> the token in the address (ops+<token>@...), constant time
  -> Mailgun: its signature, a timestamp within 5 minutes, never reused
     SendGrid and generic: the token in the URL path as well
  -> the sender is on email_intake.allowed_senders?
  -> a new incident: the subject as the title, the first 2000 characters of
     the text as its symptoms, fenced as untrusted data
  -> optional: the subject as a read-only investigation, added as a note
```

## It never runs a write

The From header can be forged, so it is never enough on its own: the token is
always required, and Mailgun's signature when that provider is set.

Even an accepted email can do only two things: open an incident, and (with
`run_requests` on) run its subject as a read-only investigation
([INVESTIGATE.md](INVESTIGATE.md)): read tools and allow-listed read commands,
enforced in code. Email cannot run a command, change anything, or approve
anything. To act on what the incident shows, use the Vigyl app, Telegram or
another channel, where every write asks.

## What you need

An inbound domain whose mail is parsed and posted to Vigyl:

- later, `ops@<your-slug>.vigyl.dev` once vigyl.dev is live (not yet);
- now, any domain or subdomain you own, with its MX records pointed at
  Mailgun or SendGrid.

And a public HTTPS URL that reaches the Vigyl webhook listener (a reverse
proxy or a tunnel in front of `webhooks.port`, 8474). Use HTTPS: SendGrid and
the generic shape carry the token in the URL, and the text of your alerts is
in the body.

## Turn it on

`.env` (never in `vigyl.config.json`; a copy there is refused):

```
VIGYL_EMAIL_TOKEN=<16 or more random letters, digits, - or _>
MAILGUN_SIGNING_KEY=<Mailgun only: Sending, Webhooks, HTTP webhook signing key>
```

Make the token with, for example, `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`.

`vigyl.config.json`:

```jsonc
"webhooks": { "enabled": true },
"email_intake": {
  "enabled": true,
  "provider": "mailgun",                 // generic | mailgun | sendgrid
  "allowed_senders": ["alerts@datadoghq.com", "@pagerduty.example.com"],
  "run_requests": false                  // true: also run the subject as a read-only investigation
}
```

`allowed_senders` takes addresses, or `@domain` for every address at that
domain. Mail from anyone else is acknowledged and dropped.

Send or forward alerts to `ops+<token>@<your inbound domain>`.

## Mailgun

Receiving, Create route: match recipient `ops+<token>@<domain>`, action
"Forward" to `https://<your host>/email/inbound`. Mailgun signs each post
(timestamp + token, HMAC-SHA256 with the signing key); Vigyl checks it in
constant time, refuses a timestamp more than 5 minutes off, and refuses a
token it has already seen.

## SendGrid Inbound Parse

Settings, Inbound Parse, add host and URL: the URL is
`https://<your host>/email/inbound/<token>` (the same token as in the
address). SendGrid does not sign its posts, so the token in the path is what
proves the post came through your Parse setting: keep it HTTPS and keep the
URL private. Leave "POST the raw, full MIME message" off.

## Generic

Anything that can POST JSON to `https://<your host>/email/inbound/<token>`
(a Cloudflare Email Worker, a script of your own):

```json
{ "from": "alerts@example.com", "to": "ops+<token>@example.net", "subject": "Disk 95% on db-1", "text": "..." }
```

## Answers

| Status | Meaning |
|---|---|
| 200 `accepted` | an incident was opened; its id is in the answer |
| 200 `ignored` | the sender is not allowed (no retry wanted) |
| 400 | not an email this provider sends |
| 401 | the token, the path token or the Mailgun signature failed; nothing of the mail is logged |
| 413 | over 2 MB (attachments are not wanted) |
| 429 | more than 20 mails a minute |

This goes live after vigyl.dev (an inbound domain is needed); it is on the
checklist.
