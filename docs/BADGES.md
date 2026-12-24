# Status badges

`vigyl status-page build` ([STATUS-PAGE.md](STATUS-PAGE.md)) also writes small
SVG badges for a README or a website:

```
.vigyl/status-page/badges/
  uptime.svg             the lowest uptime of the public services
  status.svg             operational, degraded, partial outage or major outage
  last-deploy.svg        the date (UTC) of the last successful deploy, or "unknown"
  uptime-<service>.svg   one per public service
  README-snippet.md      Markdown and HTML to paste
```

The snippet uses `<STATUS_PAGE_URL>` where the badges will be served; replace it
with your address:

```markdown
[![uptime](<STATUS_PAGE_URL>/badges/uptime.svg)](<STATUS_PAGE_URL>)
[![last deploy](<STATUS_PAGE_URL>/badges/last-deploy.svg)](<STATUS_PAGE_URL>)
```

## What is in them

- Built only from the status page's own data, which has already had every
  private string it knows replaced: monitor URLs and hosts, the workspace path,
  this machine's hostname, MCP server commands. The badge text is scrubbed
  again, and the file names come from the scrubbed public names, so a public
  name typed with an internal host in it does not leak into a badge or its
  file name.
- Uptime is the same number the status page shows (health history when there
  is one, otherwise from incidents).
- Last deploy is the time of the last successful deploy command in the audit
  log (a command with the word deploy in it, `kubectl apply`, `helm upgrade`, `fly
  deploy` and so on). Only the date is shown, never the command or where it
  went.
- Files are 0600, written atomically.

## Serving them

Nothing is uploaded from here. Hosting comes with the status page on the
billing server (later). Until then, copy the `badges/` folder to wherever you
serve static files.
