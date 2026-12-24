# Service catalog and triage

The catalog says what runs, who owns it, how much it matters and what depends on
what. Vigyl uses it to rank alerts (triage, below) and to answer "if this breaks,
what else breaks?".

It is one JSON file, `<workspace>/.vigyl/catalog.json`:

```json
{
  "services": [
    {
      "name": "api",
      "owner": "backend-team",
      "tier": 1,
      "description": "Public REST API",
      "depends_on": ["postgres", "redis"],
      "runbooks": ["postgres-pool-exhausted", "node-crash-loop"],
      "dashboards": ["https://grafana.example.com/d/api"],
      "mcp": { "k8s_deployment": "api", "k8s_namespace": "prod" }
    },
    { "name": "web", "owner": "frontend", "tier": 1, "depends_on": ["api"] },
    { "name": "worker", "tier": 3, "depends_on": ["postgres", "redis"] },
    { "name": "postgres", "owner": "platform-team", "tier": 1 },
    { "name": "redis", "tier": 2 }
  ]
}
```

| Field | |
|---|---|
| `name` | required. 1-64 of a-z, 0-9, `.`, `_` and `-`. Use the same name as `monitor.services` and `analyze.watch` so alerts find it. |
| `tier` | required, 1-4. 1 is customer-facing or revenue; 4 matters least. |
| `owner`, `description` | optional text. |
| `depends_on` | services this one needs. |
| `runbooks` | ids of [runbooks](RUNBOOKS.md) for this service. |
| `dashboards` | links. |
| `mcp` | hints for MCP tools: short names to text, e.g. the Kubernetes deployment and namespace. |

Unknown keys, a tier outside 1-4 or a service listed twice make the file invalid.
A dependency on a service the catalog does not list, a service that depends on
itself, a dependency cycle and an unknown runbook id are **reported** but the rest
of the catalog is still used.

## Commands

```bash
vigyl catalog list            # every service, tier 1 first
vigyl catalog show api        # owner, tier, dependencies, runbooks, dashboards, MCP hints
vigyl catalog graph           # the dependency tree, in ASCII
vigyl catalog impact postgres # what depends on postgres, directly or through others
vigyl catalog validate        # exit 1 on an unknown dependency, a cycle or an unknown runbook
```

```
web (tier 1, frontend)
`-- api (tier 1, backend-team)
    |-- postgres (tier 1, platform-team)
    `-- redis (tier 2)
```

A service already drawn is shown once more as `(see above)`, and a cycle is
marked `(cycle)`, so the tree always ends.

## Triage

Every health alert and watched-log alert gets a severity, SEV1 to SEV4, and
"act now" or "can wait", with the reasons. It is the first line of the alert's
text in the app ("Triage: SEV2, act now: ..."), and follows the alert line on
Telegram.

No model is involved: the same alert, catalog and hour always give the same
answer. The score adds up:

| | points |
|---|---|
| the alert's level | info 1, warning 2, error 3, critical 4 |
| the service's tier (from the catalog) | tier 1 +2, tier 2 +1, tier 3 0, tier 4 -1 |
| blast radius: services that depend on it, transitively | 5 or more +2, 2 to 4 +1 |
| the same alert fired 5 or more times in 24 hours | +1 |

6 or more is **SEV1**, 4-5 **SEV2**, 3 **SEV3**, less **SEV4**. SEV1 and SEV2
are always act now. SEV3 is act now in working hours and can wait outside them;
SEV4 can always wait. Working hours are local time, 08:00-20:00 on weekdays by
default (`triage` in [CONFIGURATION.md](CONFIGURATION.md)).

The alert is matched to a service by name: a service alert (`monitor.services`)
by its name, a log alert by its watched file's `name`. An alert with no catalog
entry gets no tier or blast-radius points, and the reasons say so. Repeats are
counted in memory, so a restart starts them again.
