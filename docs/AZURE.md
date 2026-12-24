# Azure

The Azure MCP server (`vigyl-mcp-azure`, in `@vigylx/mcp-servers`) lets Vigyl
read virtual machines, AKS clusters, App Service apps, Azure Monitor metrics
and the activity log in one subscription, and, with your approval, start,
restart, stop or deallocate a VM or restart a web app.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `az_list_vms` | read | VMs in the subscription (optionally one resource group) with size, location and power state. |
| `az_aks_clusters` | read | AKS clusters: Kubernetes version, power and provisioning state, node pools. Never credentials or kubeconfig. |
| `az_webapps` | read | App Service apps: state, host name, kind, availability, tags. Never app settings. |
| `az_monitor_metrics` | read | Metrics for one resource id (for example `Percentage CPU` on a VM), up to 20 names, over the last 1 minute to 24 hours. The interval is chosen so a series has at most 200 points; at most 10 series per metric. |
| `az_activity_log` | read | Control-plane events from the last 1 minute to 24 hours (default 24 hours), optionally one resource group, newest first, at most 200. The caller's identity is left out. |
| `az_vm_start` | write | Start a VM. Asks for approval. |
| `az_vm_restart` | write | Restart (reboot) a VM. Asks for approval. |
| `az_webapp_restart` | write | Restart a web app. Asks for approval. |
| `az_vm_stop` | destructive | Power off a VM (it is still billed for compute). Asks for approval. |
| `az_vm_deallocate` | destructive | Stop and deallocate a VM: billing for compute stops, but a dynamic public IP and the temporary disk are lost. Asks for approval. |

Only `read` tools run without a person. The daemon also keeps every write and
destructive tool on its always-approve list, so they ask even if a server
claimed otherwise.

Every resource id a tool takes must start with
`/subscriptions/<AZURE_SUBSCRIPTION_ID>/`, so no tool can reach another
subscription, even one the service principal can see. Each segment must be a
plain name (no `..`, no percent-encoding, no query). VM actions take exactly a
`Microsoft.Compute/virtualMachines` id and `az_webapp_restart` exactly a
`Microsoft.Web/sites` id, as the list tools return them.

Results are fenced as data for the model, text imitating the fence is
stripped, and the whole reply is cut at about 24 KB.

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "azure",
      "command": "vigyl-mcp-azure",
      "env": {
        "AZURE_TENANT_ID": "${AZURE_TENANT_ID}",
        "AZURE_CLIENT_ID": "${AZURE_CLIENT_ID}",
        "AZURE_CLIENT_SECRET": "${AZURE_CLIENT_SECRET}",
        "AZURE_SUBSCRIPTION_ID": "${AZURE_SUBSCRIPTION_ID}"
      }
    }
  ]
}
```

| Variable | Meaning |
|---|---|
| `AZURE_TENANT_ID` | The Microsoft Entra tenant id (a GUID). |
| `AZURE_CLIENT_ID` | The app registration's application (client) id (a GUID). |
| `AZURE_CLIENT_SECRET` | A client secret of that app registration. |
| `AZURE_SUBSCRIPTION_ID` | The subscription id (a GUID). Every tool works in this subscription only. |

The server signs in with the client-credentials flow at
`https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token` for the scope
`https://management.azure.com/.default` and keeps the token in memory until 60
seconds before it expires; after an HTTP 401 it signs in again. The secret and
the token are never logged or returned, and are redacted from any error text
that is relayed; a refused sign-in reports only the OAuth error code (such as
`invalid_client`, usually an expired secret). Every call goes to the fixed
`management.azure.com` host. Redirects are never followed, each request times
out after 15 seconds, and a reply over 4 MB is refused.

## Least privilege

Create an app registration just for Vigyl, add a client secret with a short
expiry, and assign it roles on the subscription (or only the resource groups
it should see):

- **Reader** is enough for every read tool (VMs, AKS, App Service, metrics and
  the activity log).
- **Virtual Machine Contributor** is needed only for `az_vm_start`,
  `az_vm_restart`, `az_vm_stop` and `az_vm_deallocate`. Assign it on the
  resource groups whose VMs Vigyl may act on, not the whole subscription.
- **Website Contributor** is needed only for `az_webapp_restart`, again on the
  resource groups concerned.

Without the contributor roles, those tools fail with HTTP 403 instead of
acting.

Not yet tested against a live Azure subscription.
