# Permission passports

A passport is a small signed JSON file that says what one agent may do (part 3,
feature 138). It can only restrict. Read that rule first.

## The one rule

A passport never allows anything. Evaluating it gives one of three answers:
"no change", "needs approval" or "deny". The result is combined with the
policy ([POLICY.md](POLICY.md)), and the stricter answer wins
(`combineWithPolicy` in `passports.ts`):

- A policy deny stays a deny.
- A passport deny replaces anything weaker.
- A passport approval is added to the policy's. The policy's approver
  restrictions still apply.

The blocklist, the HITL rules, the tool gate, two-person rules and step-up all
run after this, unchanged. A just-in-time grant can lift a policy approval but
never a passport's. An agent with no passport file behaves exactly as before.

## Failing closed

When an agent's passport has **expired**, been **revoked**, or does not verify
(wrong signature, untrusted issuer, edited, unreadable, or a passport for a
different agent), that agent is **read-only**: anything that is not `read` is
denied. The approval of a pending request is checked against the passport
again, so revoking a passport also stops approvals that are already waiting.

## Issuing one

```
vigyl passport issue custom.deployer --risks read,write --tool 'github_*' \
  --request '^kubectl (get|rollout status)' --autonomy supervised --days 30 --out deployer.passport.json
vigyl passport show custom.deployer
vigyl passport verify deployer.passport.json
vigyl passport revoke custom.deployer
```

| Field | Meaning |
|---|---|
| `agent` | `agent:<name>` (see `vigyl agents identities`) |
| `risks` | the risks it may act at: `read`, `write`, `destructive`. Risk is Vigyl's own reading of the command or tool, never the model's |
| `tools` | optional globs: a tool call must match one |
| `requests` | optional regexes, with the same safety checks as policy patterns: the command, or the tool name with its arguments, must match one |
| `max_autonomy` | `read_only` (deny every non-read action), `supervised` (every non-read action needs a person), `standard` (no extra rule) |
| `expires_at` | at most 365 days after issue |

The passport in force is `<workspace>/.vigyl/agents/passports/<name>.json`
(0600). Revoked ids are kept in `revoked.json` beside it. Issuing a new
passport replaces the old one.

## Across servers

A passport is signed with the issuer key of the server that made it. Another
server accepts it only when that issuer's public key (shown by
`vigyl agents identities`) is in its config:

```json
{ "passports": { "trusted_issuers": ["<raw Ed25519 public key, base64url>"] } }
```

Then `vigyl passport import deployer.passport.json` puts it in force there.
Revocation is per server: revoke it on every server that imported it.

Every issue, import and revoke is audit-logged (`agent_identity`).
