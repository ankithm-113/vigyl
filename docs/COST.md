# Cloud cost

The cost MCP server (`vigyl-mcp-cost`, in `@vigylx/mcp-servers`) lets Vigyl
answer "what are we spending?" and "why did cost spike?" from AWS Cost
Explorer, a GCP BigQuery billing export and Azure Cost Management. Every tool
only reads.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `cost_aws_by_service` | read | AWS spend per service over the last N whole days (default 30, max 90), unblended. |
| `cost_aws_daily` | read | AWS spend per day over the last N whole days (default 14, max 90), each day with its top 5 services. |
| `cost_gcp` | read | GCP spend per service over the last N whole days (default 30, max 90), net of credits, from the BigQuery billing export. Without the export configured it says how to set it up. |
| `cost_azure` | read | Azure actual cost per service over the last N whole days (default 30, max 90), for the configured subscription. |
| `cost_why_spike` | read | The last 7 whole days against the 7 before, per service, across the configured providers (or the ones named), ranked by increase. |

Windows are whole UTC days and end before today, so a partial day never skews
a comparison. `cost_why_spike` returns numbers only: the increases, the totals
and the windows. Any explanation the model gives must come from those numbers,
and the data reaches it fenced as untrusted, like every tool result.

**Cost Explorer charges about $0.01 per API request.** `cost_aws_by_service`
and `cost_aws_daily` make one request, plus one per extra page (at most 5);
`cost_why_spike` makes two for AWS (one per window). Each AWS tool says so in
its description, so the model knows too.

A provider that fails in `cost_why_spike` is reported on its own line; the
others still answer.

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "cost",
      "command": "vigyl-mcp-cost",
      "env": {
        "AWS_PROFILE": "${AWS_PROFILE}",
        "GCP_SERVICE_ACCOUNT_JSON": "${GCP_SERVICE_ACCOUNT_JSON}",
        "GCP_PROJECT": "my-project",
        "GCP_BILLING_DATASET": "billing_export",
        "GCP_BILLING_TABLE": "gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX",
        "AZURE_TENANT_ID": "${AZURE_TENANT_ID}",
        "AZURE_CLIENT_ID": "${AZURE_CLIENT_ID}",
        "AZURE_CLIENT_SECRET": "${AZURE_CLIENT_SECRET}",
        "AZURE_SUBSCRIPTION_ID": "${AZURE_SUBSCRIPTION_ID}"
      }
    }
  ]
}
```

Configure only the providers you use. `cost_why_spike` includes a provider
when it looks configured: AWS when any AWS credential or region variable is
set, GCP when `GCP_BILLING_DATASET` or `GCP_BILLING_TABLE` is set, Azure when
`AZURE_SUBSCRIPTION_ID` is set.

| Variable | Meaning |
|---|---|
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Static or temporary keys. Without them the AWS SDK's default chain is used (`AWS_PROFILE`, SSO, instance or container role). Cost Explorer is always called in `us-east-1`. |
| `GCP_SERVICE_ACCOUNT_JSON` or `GOOGLE_APPLICATION_CREDENTIALS` | The service-account key, as for the GCP server ([GCP.md](GCP.md)). |
| `GCP_BILLING_PROJECT` | The project that runs the query and holds the dataset. Defaults to `GCP_PROJECT`. |
| `GCP_BILLING_DATASET`, `GCP_BILLING_TABLE` | The export's dataset and table. Letters, digits and underscores only: the table name cannot be a query parameter, so it is checked instead. |
| `GCP_BILLING_LOCATION` | The dataset location (`US`, `EU`, `us-central1`), if not the default. |
| `GCP_BILLING_MAX_BYTES` | The most one query may bill, in bytes. Default 1000000000 (1 GB); a query that would scan more fails instead of running. |
| `AZURE_*` | A service principal, as for the Azure server ([AZURE.md](AZURE.md)). |

### GCP: turn on the billing export first

GCP has no simple cost API; the supported way is the BigQuery export. In the
console: **Billing > Billing export > BigQuery export**, turn on **Standard
usage cost** (or Detailed), and pick a dataset. Data starts arriving within a
day and is not back-filled. The table is named
`gcp_billing_export_v1_<billing account id with underscores>`.

The query is parameterised (`@start_days`, `@end_days`) and capped by
`maximumBytesBilled`. It sums `cost` plus `credits` per
`service.description`.

## Least-privilege access

**AWS** (an IAM policy for the cost server's identity):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "ce:GetCostAndUsage", "Resource": "*" }
  ]
}
```

Cost Explorer must be enabled for the account (Billing console, once).

**GCP**: `roles/bigquery.dataViewer` on the billing dataset and
`roles/bigquery.jobUser` on the billing project.

**Azure**: the **Cost Management Reader** role on the subscription.

## What is never sent

No account id, ARN or upstream error message is relayed: an AWS error shows
only its code (for example `AccessDeniedException`), and Google and Azure
errors are fenced, capped and scrubbed of the configured secret. Redirects are
never followed, and every call has a 15 second timeout and a size cap.
