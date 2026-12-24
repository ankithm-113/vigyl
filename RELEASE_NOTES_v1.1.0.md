# Vigyl v1.1.0 - Kubernetes, containers and more of your stack

This release is Month 11 of the roadmap after v1.0.0: Kubernetes and the
tools around it, plus the first Month 12 integrations (CI servers and more
clouds), which were ready in time.

Everything new is an MCP server you add to your config, and nothing new can
change anything without a person saying yes. Every tool now declares a risk:
`read` tools run on their own; every `write` and `destructive` tool waits for
approval, as every acting tool always has.

None of the new integrations has been tested against a real account yet; they
are tested against faithful fakes. Treat them as early.

## What is new

### Every tool declares its risk

Each tool on every Vigyl MCP server is tagged `read`, `write` or `destructive`,
and the tag alone sets what the daemon's approval gate sees. A server cannot
start with an untagged tool. `vigyl mcp scaffold <name>` creates a new server
in this layout, and `vigyl integrations` shows each configured server, its
missing environment variables (names only), and its last success and error.

### Kubernetes and containers

- **Kubernetes** (`vigyl-mcp-kubernetes`): wraps your own `kubectl`, so every
  kubeconfig sign-in works. Pods, logs, events and rollouts are read-only;
  scale, restart and limit raises ask first; apply (after a server-side dry run)
  and pod deletion are destructive. [docs/KUBERNETES.md](docs/KUBERNETES.md)
- **Kubernetes self-heal playbooks** for OOMKilled, CrashLoopBackOff,
  ImagePullBackOff, pending volumes and failing readiness: read steps run, every
  change asks, no playbook ever runs a destructive tool, and three write attempts
  is the limit. Off by default. [docs/KUBERNETES-SELF-HEAL.md](docs/KUBERNETES-SELF-HEAL.md)
- **Deploy watch**: after a deploy, Vigyl watches health and error rate; on a
  regression it proposes a rollback. It never rolls back on its own. Off by
  default. [docs/DEPLOY-WATCH.md](docs/DEPLOY-WATCH.md)
- **ArgoCD**: status, drift and history; sync asks; prune and rollback are
  destructive. [docs/ARGOCD.md](docs/ARGOCD.md)
- **Docker, Helm, Terraform, Pulumi**: an upgrade, apply or `pulumi up` only
  runs the exact preview you were shown, once.
  [Docker](docs/MCP-DOCKER.md), [Helm](docs/MCP-HELM.md),
  [Terraform](docs/MCP-TERRAFORM.md), [Pulumi](docs/MCP-PULUMI.md)
- **Prometheus and Grafana**: PromQL, alerts, dashboards and Loki logs;
  annotations ask; a silence is destructive.
  [Prometheus](docs/PROMETHEUS.md), [Grafana](docs/GRAFANA.md)

### Also ready: CI servers and more clouds (Month 12)

- **GitLab, Jenkins, CircleCI, Azure DevOps**: pipelines and the last lines of
  job logs; retries, builds and comments ask.
  [GitLab](docs/MCP-GITLAB.md), [Jenkins](docs/MCP-JENKINS.md),
  [CircleCI](docs/MCP-CIRCLECI.md), [Azure DevOps](docs/MCP-AZURE-DEVOPS.md)
- **GCP and Azure**: Cloud Run, GKE, Cloud Logging and Pub/Sub; Azure VMs, AKS,
  App Service and Monitor. Azure can only reach the subscription you configure.
  [GCP](docs/GCP.md), [Azure](docs/AZURE.md)
- **Cloudflare, DigitalOcean, Hetzner, Sentry, New Relic, Better Stack.**
  [Cloudflare](docs/integrations/CLOUDFLARE.md),
  [DigitalOcean](docs/integrations/DIGITALOCEAN.md),
  [Hetzner](docs/integrations/HETZNER.md), [Sentry](docs/integrations/SENTRY.md),
  [New Relic](docs/integrations/NEWRELIC.md),
  [Better Stack](docs/integrations/BETTERSTACK.md)

Every server keeps credentials in environment variables (your config holds
only `${NAME}` references), refuses plain http except to this machine, never
follows redirects, and fences what it reads as untrusted data.

## Install or upgrade

```bash
npm install -g @vigylx/cli
vigyl stop
vigyl start
```

On Linux, install the build tools first (`sudo apt install -y build-essential
python3`). The Kubernetes, Helm, Terraform and Pulumi servers use your own
`kubectl`, `helm`, `terraform` and `pulumi`.

## Known limits

- No new integration has run against a real account yet.
- The phone app can show that a playbook or rollback is waiting, but you answer
  it in Telegram for now (Slack gets the notice, not the buttons).
- vigyl.dev, the billing server and the relay are still not deployed.

## Open source

AGPL-3.0, at https://github.com/ankithm-113/vigyl.

- Ankith
