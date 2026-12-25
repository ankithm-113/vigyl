# "Why did it do that?"

Every request Vigyl handles (a command, an approval, a self-heal run) leaves a
trace record: the full chain from what it was asked to what happened.

- **What it saw**: the request, and the input each model call was given (as
  data, as received).
- **What the model returned**: each call's parsed answer (the command, the
  patch, the confidence score, the second opinion), with the model, the
  feature, the time and the tokens.
- **What ran**: each MCP tool call (risk, outcome, the end of its result) and
  each shell command (status, exit code, the end of its output, and how long
  it waited for approval).
- **The approvals**: asked, approved or denied, with the reasons and the wait.
- **Claims checked**: when the final message stated a checkable fact
  ([CLAIMS.md](CLAIMS.md)).
- **The outcome**.

## Finding one

Each result carries a `traceId` (32 hex characters). The app gets it as
`payload.traceId` on every result and approval frame (an additive protocol
field: older apps ignore it).

```
vigyl why                 # the 20 most recent
vigyl why <traceId>       # one record
vigyl why <traceId> --json
```

On the local dashboard: `/why` lists them and `/why/<traceId>` shows one. Both
are for the operator's token session only (a SAML sign-in does not see them,
since a record shows every owner's requests).

When telemetry export is on ([TELEMETRY.md](TELEMETRY.md)) the same id is the
OpenTelemetry trace id, so the record and the spans in your collector match.

## What is kept, and what is not

- Records are files in `<workspace>/.vigyl/traces/<id>.json`, mode 0600 in a
  0700 folder, on this machine only.
- Every string passes the log scrubber (runtime secrets, API key and token
  shapes) and then the data mask (emails, card numbers, JWTs, your own rules).
  Keys named like secrets are redacted in parsed answers.
- Every input and output is capped (4000 characters each, 30 items per list, a
  record at most 256 KB); a record that had to drop something says so.
- The system prompt is not kept.

| Field | Default | Notes |
|---|---|---|
| `traces.enabled` | `true` | off writes nothing and adds no `traceId` |
| `traces.retention_days` | `30` | older records are deleted |
| `traces.max_mb` | `50` | over this, the oldest go first |
