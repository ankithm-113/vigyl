# Status page

`vigyl status-page build` turns your incidents into a static status page:

```
<workspace>/.vigyl/status-page/
├── index.html     one page, no scripts, no external requests, light and dark
└── status.json    the same data for anything that wants to read it
```

Both files are written atomically and owner-only (0600). Copy the folder to any
static host if you want it public today. Hosting at `status.vigyl.dev/<slug>`
comes with the billing server; until then nothing is uploaded.

## What it shows

- **Current state** per service: operational, or the worst open incident on it
  (SEV1 major outage, SEV2 partial outage, SEV3 and SEV4 degraded performance),
  and an overall state.
- **The last 90 days** (`status_page.history_days`) as one bar per day.
- **Uptime** per service over that window. With health history it is the share
  of samples that were up; without it, it is estimated from incidents, counting
  SEV1 and SEV2 time as down. Vigyl does not keep health history yet, so today
  it is the incident estimate, and `status.json` says so in `uptimeSource`.
- **Incidents** in the window, newest first: public title, impact, status,
  start and resolve times, the public service names.

## What it never shows

A status page is public, so it is built from an explicit list:

```json
"status_page": {
  "title": "Acme status",
  "services": [
    { "name": "Checkout", "incident_services": ["checkout", "payments-api"] },
    { "name": "Website" }
  ]
}
```

- Only the services listed appear, under their public `name`. An incident counts
  for a service when its own service is in that entry's `incident_services` (or
  equals the public name when the list is empty). An incident with any other
  service, or none, is left off the page.
- An incident's internal title, notes, owner, commands, alerts and timeline are
  never read into the page. It shows the public title set with
  `/incident public <id> <text>` (or `--public-title`), otherwise a generic line
  such as "Partial outage".
- Every text value that does reach the page is checked against the private
  strings Vigyl knows (monitor service hosts and URLs, the workspace path, this
  machine's hostname, MCP server commands and URLs) and any match is replaced
  with `[hidden]`, so an internal hostname typed into a public title does not
  leak.

## Later: hosting

`exportStatusPageForHosting(slug, files)` in the daemon package builds the
upload bundle the billing server will take for `status.vigyl.dev/<slug>`. It
sends nothing and nothing calls it yet.
