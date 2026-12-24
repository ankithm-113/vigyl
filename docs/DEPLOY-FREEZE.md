# Deploy freeze calendar

Define windows in which deploys are refused: holidays, launch days, "no
deploys after Friday 16:00". A deploy inside a freeze runs only after an
explicit, admin-approved override with a reason.

## The calendar

`<workspace>/.vigyl/freezes.json`, written 0600 by `vigyl freeze`:

```bash
vigyl freeze add --reason "Holidays" --tz Europe/London --start 2026-12-24T00:00 --end 2026-12-27T00:00
vigyl freeze add --reason "No weekend deploys" --tz America/New_York --weekly-from "Fri 16:00" --weekly-to "Mon 08:00"
vigyl freeze list
vigyl freeze remove fz_1a2b3c4d
```

One-time windows are local wall-clock times in their time zone (start
included, end excluded). Weekly windows may wrap past Sunday. The daemon reads
the file on every deploy, so changes apply at once.

A `freezes.json` that cannot be read (bad JSON, an unknown time zone, a
window that ends before it starts) refuses **every** deploy until it is fixed,
the same way an invalid `policy.json` refuses every command. `vigyl freeze
list` names the problem.

## What counts as a deploy

The same rule as the deploy watch and the secrets gate: a shell command the
supervisor classified as a deploy (or that plainly is one: `kubectl apply`,
`helm upgrade`, `vercel --prod`, `railway up`, `fly deploy`, `argocd sync`,
anything with the word `deploy`), and the deploy tools `vercel_redeploy`,
`railway_deploy`, `argocd_sync`, `helm_upgrade`, `k8s_apply`,
`terraform_apply` and `pulumi_up`. A canary promote (`/canary`) is checked
too; a canary roll back is not, so an abort is never stuck behind a freeze.

The check runs right before the deploy would run, after its approval, so an
approval given before a freeze started cannot slip through.

## Overrides

| Send | What happens |
|---|---|
| `/freeze` | The freezes, whether one is on now, and any approved override waiting. |
| `/freeze override <reason>` | Asks for one deploy inside the current freeze. |

The override is an approval that only an **admin who is not the requester**
can give (the roles in `policy.json`, the team's admins, or the machine
owner), as for just-in-time grants. Once approved it lets exactly one deploy
through, for that freeze, within `dev_workflow.freeze.override_minutes`
(default 30). Overrides are kept in memory: a daemon restart drops them.

Every request, approval, use and refusal is in the audit log
(`type: dev_workflow`, `detail.feature: freeze`).

A one-person team has no second admin: remove or shorten the freeze with
`vigyl freeze remove` on the machine instead.
