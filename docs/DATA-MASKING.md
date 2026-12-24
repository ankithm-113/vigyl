# Data masking

Personal data in what Vigyl handles is masked before it goes anywhere else.
On by default for emails, card numbers and JWTs; phones and IP addresses are
opt-in; you can add your own rules.

| Kind | Example | Masked as |
|---|---|---|
| Email | `jane.doe@mail.example.com` | `j***@mail.example.com` (the domain stays) |
| Card | `4242 4242 4242 4242` | `[card ****4242]` |
| JWT | `eyJ...` three dot-separated parts | `[jwt]` |
| Phone (opt-in) | `+1 415 555 0123` | `[phone **23]` |
| IPv4 (opt-in) | `10.20.30.40` | `10.x.x.x` |
| Your rule | `EMP-123456` | your replacement, default `[masked]` |

A number counts as a card only if it has 13 to 19 digits (spaces or dashes
allowed), passes the Luhn checksum and starts with 2 to 6, like the card
networks; a millisecond timestamp or an order id is left alone. Replacements
never contain a quote, a backslash or a control character, so masked JSON is
still valid JSON with the same keys, and the model can still tell an email
from a card, and which domain an address belongs to. Masking is idempotent.

## Where it is applied

| Where | Function | What it covers |
|---|---|---|
| Every MCP tool result | `McpHub.callTool` (`mcp-guy.ts`), via `maskToolResult` | what the model, the app, Telegram, Slack and the dashboard see from any tool, built-in or plugin |
| Alerts to the app | `cleanAlertString` (`alerts.ts`), via `maskText` | log, health and escalation alerts |
| What is sent to the model | `createProvider` (`llm.ts`), via `maskingProvider` | the system and user text of each request |

Requests whose text is turned into an action are not masked on the way to the
model, on purpose: a patch (`patch_proposal`) would write the placeholder into
your file, and a command, tool call, agent step or schedule built from your own
words (`parsed_command`, `tool_choice`, `agent_step`, `schedule_spec`) would
act on `j***@example.com` instead of the address you typed. Tool results inside
those requests were already masked at the hub.

## Configuration

```json
{
  "data_mask": {
    "enabled": true,
    "emails": true,
    "cards": true,
    "jwts": true,
    "phones": false,
    "ips": false,
    "llm": true,
    "rules": [
      { "name": "employee-id", "pattern": "EMP-[0-9]{6}", "replacement": "[employee]" },
      { "name": "internal-host", "pattern": "[a-z0-9-]+[.]corp[.]internal", "flags": "i" }
    ]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Off turns every kind and rule off. |
| `emails`, `cards`, `jwts` | `true` | Built-in kinds. |
| `phones`, `ips` | `false` | Opt-in: phone numbers and IPv4 addresses are often what you are debugging. |
| `llm` | `true` | Also mask what is sent to the model. Tool results are masked at the hub either way. |
| `rules` | `[]` | Up to 50. `name`: lowercase letters, digits, `-`, `_`. `pattern`: a JavaScript regular expression as a string, at most 500 characters, compiled with `new RegExp` (never evaluated) and checked when the config loads. `flags`: any of `i`, `m`, `s`, `u` (`g` is always on). `replacement`: at most 100 characters, no quotes or backslashes. |

Write patterns with character classes rather than backslash escapes (`[0-9]`
for a digit, `[.]` for a dot): they mean the same and survive every editor.

Masking complements secret redaction (`logger.ts`), which still removes API
keys and tokens from logs, alerts and tool output.
