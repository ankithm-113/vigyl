# Expert sessions (scaffold)

A customer can ask a DevOps expert for a session, and give that expert scoped, time-limited access to their own
server, which they approve themselves and which is fully audited. This version is a **scaffold**: there is no
live matching, no booking calendar and no payment in Vigyl.

## The directory

Experts are listed in a JSON file named by `EXPERTS_PATH` on the billing server:

```json
{ "experts": [
  { "id": "ana", "name": "Ana Ops", "skills": ["kubernetes", "postgres"], "rate": "USD 120 / hour" }
] }
```

`id` is lower case letters, digits and dashes; `rate` is text only (nothing is charged from it). A bad file turns
the directory off with a warning.

## Asking for a session

At `/account/experts` (after Sign in with GitHub) the customer picks an expert, the access the session would need
(`prod:write`, `tool:<name>` or `command:<intent>`), the minutes (15-240), the licence email and an optional note.
Booking and payment are **by contact**: whoever runs the directory contacts both sides to arrange a time and
the fee. The customer can cancel an open request there.

## Access, only when the customer approves

The request reaches the customer's daemon with its next licence check (`/expert` runs one), without the note or email. Nothing happens
on its own:

| Command (owner or admin, as a person) | Does |
|---|---|
| `/expert` | Lists open requests and expert grants |
| `/expert allow <request id>` | Asks for approval: the app (or chat) shows the usual Approve button |
| Approve | Creates a grant for `expert:<id>` with that scope and those minutes |
| `/expert revoke <grant id>` | Ends the grant now |

Members, API keys, schedules and workflows can neither ask for nor approve one. The grant is an ordinary JIT grant
([JIT-ACCESS.md](JIT-ACCESS.md)): it lifts only `require_approval` rules marked `unless_grant` for that scope, never a
deny, the blocklist, destructive approval or `ALWAYS_APPROVE`. It ends by itself at its expiry, and the request,
approval, every use, revocation and expiry are in the audit log. With session recordings on
([RECORDINGS.md](RECORDINGS.md)) the session's runs are recorded like any other.

## Not in this version (owner's checklist)

- Vetting experts (identity, references, background checks) and an expert agreement.
- Taking payment and Vigyl's fee, and paying experts. Nothing in Vigyl moves money for sessions.
- A way for the expert to connect: today they work through a device the customer adds for them.
- Live matching and scheduling.
