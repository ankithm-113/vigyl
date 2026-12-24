# Student and open-source plan

Verified students and open-source maintainers get a **free PRO licence for 12 months**, renewable. Applications
are made in the customer portal (`/account/programs`, after Sign in with GitHub).

## Students

The applicant picks one of the emails their GitHub account has **verified**. Its domain must be:

- `.edu`, or
- `.ac.<country code>` (for example `ox.ac.uk`), or
- one of `STUDENT_DOMAINS`, or a subdomain of one.

A person then approves or rejects it (below). GitHub's verification is the proof of the address; nothing else is
asked for.

## Open-source maintainers

The applicant names a public repository (`owner/repo` or its github.com address) and the licence email (one of
their verified emails). The portal sends them through a second GitHub sign-in (`read:user` scope only) and asks
GitHub, **as the user**, what permission they have on that repo (`GET /repos/{owner}/{repo}`):

| Permission | Result |
|---|---|
| `admin` or `maintain` | The check passes |
| `push` (write), `triage`, `pull` (read), a missing repo, any error | The check fails; the application waits for a person |

When the check passes, the licence is issued at once (`OSS_AUTO_APPROVE`, default on). With
`OSS_AUTO_APPROVE=off` a passing check also waits for a person. The OAuth token is used for that one request and
never stored or logged. Private repositories are not checked (the scope does not reach them).

## Approval by an admin

With `ADMIN_KEY` set:

```sh
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -H @- https://billing.vigyl.dev/admin/programs
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -X POST -H @- https://billing.vigyl.dev/admin/programs/<id>/approve
echo "Authorization: Bearer $ADMIN_KEY" | curl -fsS -X POST -H @- https://billing.vigyl.dev/admin/programs/<id>/reject
```

Approving issues (or renews) the licence and mails its key to the application's email. The same lockout as the
other admin routes applies.

## The licence

A PRO licence with one seat, valid for 12 months from approval. Approving a later application for the same email
and kind adds 12 months to the end of the current one, with the same key. It has no Stripe subscription, so it
earns no referral credit.

## What is stored

Per application: the email, the evidence (the email domain or `owner/repo`), the GitHub login the check ran as,
the check result, the status and who decided (auto or admin) and when. Nothing else.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `STUDENT_OSS_PROGRAM` | off | `on` turns the programme on (needs the customer portal) |
| `STUDENT_DOMAINS` | none | extra school domains, comma separated |
| `OSS_AUTO_APPROVE` | on | `off` sends passing OSS checks to an admin too |

Register `https://<billing host>/auth/github/callback` as the OAuth app's callback URL (as for the portal); the
OSS check uses `/auth/github/callback/oss`, which GitHub accepts as a subdirectory of it.
