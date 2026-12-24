# Google Cloud

The Google Cloud MCP server (`vigyl-mcp-gcp`, in `@vigylx/mcp-servers`) lets
Vigyl read Cloud Run services and revisions, GKE clusters, Cloud Logging and
Pub/Sub topics in one project, and, with your approval, move Cloud Run traffic
to a revision or publish one Pub/Sub message.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `gcp_run_services` | read | Cloud Run services in a region (default `-`, every region): URL, readiness, latest revisions and the traffic split. No environment variables or secrets. |
| `gcp_run_revisions` | read | The revisions of one service (region required): readiness, image, scaling, creation time. |
| `gcp_gke_clusters` | read | GKE clusters in a location (default `-`): status, versions, node count and node pools. Never `masterAuth`, certificates or endpoints. |
| `gcp_logging_query` | read | Log entries matching a Cloud Logging filter (up to 2000 characters) from the last 1 minute to 24 hours. At most 200 entries; each payload is cut at 1000 characters. |
| `gcp_pubsub_topics` | read | The project's Pub/Sub topics with labels and retention. |
| `gcp_run_update_traffic` | write | Send 100% of a service's traffic to one named revision of that service: a rollback (or roll-forward). The revision is looked up first; one belonging to another service is refused. Asks for approval. |
| `gcp_pubsub_publish` | write | Publish one message (up to 10 KB of text, at most 10 attributes) to a topic in the project. Every subscriber receives it. Asks for approval. |

Only `read` tools run without a person. The daemon also keeps both writes on
its always-approve list, so they ask even if a server claimed otherwise.

The time window of a log query is always added to your filter with `AND`, so a
filter can narrow it but never widen it; a filter that closes more parentheses
than it opens is refused for the same reason. Log entries are written by your
applications and anyone who can reach them, so they are untrusted text: every
result is fenced as data for the model, text imitating the fence is stripped,
and the whole reply is cut at about 24 KB. Audit-log entries show the service,
method and resource, not the caller's email address.

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "gcp",
      "command": "vigyl-mcp-gcp",
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "${GOOGLE_APPLICATION_CREDENTIALS}",
        "GCP_PROJECT": "${GCP_PROJECT}"
      }
    }
  ]
}
```

| Variable | Meaning |
|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a service-account key file (JSON, at most 64 KB). |
| `GCP_SERVICE_ACCOUNT_JSON` | The same key inline, instead of a path. Wins when both are set. |
| `GCP_PROJECT` | The project id (for example `my-shop-prod`). Every tool works in this project only. |

The server signs an RS256 JWT with the key and exchanges it at
`https://oauth2.googleapis.com/token` for an access token with the
`cloud-platform` scope (narrowed in practice by the roles below). The token is
kept in memory until 60 seconds before it expires. The key and the token are
never logged or returned, and are redacted from any error text that is
relayed. The `token_uri` in the key file is ignored: tokens always come from
Google's fixed endpoint, and every API call goes to a fixed `googleapis.com`
host. Redirects are never followed, each request times out after 15 seconds,
and a reply over 4 MB is refused.

Keep the key file readable only by the user that runs Vigyl
(`chmod 600 key.json`), outside the repository.

## Least privilege

Create a service account just for Vigyl and grant it, on the project, only the
roles for what you use:

- `roles/run.viewer`: `gcp_run_services`, `gcp_run_revisions`.
- `roles/logging.viewer`: `gcp_logging_query`.
- `roles/container.viewer`: `gcp_gke_clusters`.
- `roles/pubsub.viewer`: `gcp_pubsub_topics`.
- `roles/run.developer`, only if Vigyl may change traffic
  (`gcp_run_update_traffic`). Grant it on the services concerned rather than
  the project where you can.
- `roles/pubsub.publisher`, only if Vigyl may publish, granted on the topics
  concerned.

Without the last two, those tools fail with HTTP 403 instead of acting. The
Cloud Run Admin, Kubernetes Engine, Cloud Logging and Pub/Sub APIs must be
enabled in the project.

Not yet tested against a live Google Cloud project.
