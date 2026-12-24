# Security scans

Two features, both built on tools you install yourself. Vigyl never installs a
scanner.

- **Vulnerability scan** (`vigyl-mcp-scanner`): ask "scan the repo for
  vulnerabilities" or "is nginx:1.27 safe?" and get a summary by severity, the
  top 20 findings and the version (and command) that fixes each. Read only.
- **Secrets gate** (`secrets_gate`): before a deploy runs, `gitleaks` scans the
  workspace; a finding stops the deploy.

## Vulnerability scan

Add the server to `mcp_servers` in `vigyl.config.json`:

```json
{
  "mcp_servers": [
    { "name": "scanner", "command": "vigyl-mcp-scanner", "env": { "SNYK_TOKEN": "${SNYK_TOKEN}" } }
  ]
}
```

`SNYK_TOKEN` is only needed for Snyk; leave the `env` out to use trivy alone.

| Tool | Runs | Notes |
|---|---|---|
| `scan_trivy_fs` | `trivy fs --format json --quiet --scanners vuln <path>` | Dependency vulnerabilities in a workspace directory (default the workspace). |
| `scan_trivy_image` | `trivy image --format json --quiet --scanners vuln <image>` | An image reference such as `nginx:1.27` or `ghcr.io/org/app@sha256:<64 hex>`. Anything that could be read as a flag is refused. |
| `scan_trivy_config` | `trivy config --format json --quiet <path>` | Terraform, Kubernetes YAML, Dockerfiles, Helm charts, CloudFormation. Failed checks only, with the line and how to resolve. |
| `scan_snyk_test` | `snyk test --json [--severity-threshold=...]` in the project directory | Only when the snyk CLI is installed and `SNYK_TOKEN` is set. Like any `snyk test`, it sends the dependency list to Snyk. |

Every tool takes an optional `severity` list (`CRITICAL`, `HIGH`, `MEDIUM`,
`LOW`, `UNKNOWN`; Snyk takes `severity_threshold`). The answer is:

```json
{
  "scanner": "trivy fs",
  "scanned": "app",
  "total": 37,
  "by_severity": { "CRITICAL": 2, "HIGH": 9, "MEDIUM": 20, "LOW": 6, "UNKNOWN": 0 },
  "fixable": 31,
  "top": [
    { "id": "CVE-...", "severity": "CRITICAL", "package": "express", "installed": "4.0.0", "fixed": "4.19.2", "fix": "npm install express@4.19.2" }
  ],
  "more": 17
}
```

Critical first, then fixable first. `fix` is a command for npm, yarn, pnpm,
pip, Go, Cargo, Bundler and Composer, otherwise "upgrade X to Y". Nothing is
run: the fix is for you (or for an approved command).

Rules, the same as the Helm and Terraform servers: paths must be inside
`VIGYL_WORKSPACE` (symlinks resolved), every run is an argument list with no
shell, a 30 second limit and an output cap, and the scanner never sees Vigyl's
own keys. trivy's first run downloads its vulnerability database, which takes
longer than 30 seconds: run `trivy image --download-db-only` once by hand.

A missing CLI is an answer, not an error: `{ "installed": false, "message": "trivy is not installed ..." }`.

## Secrets gate

```json
{ "secrets_gate": { "enabled": true, "block": true } }
```

Before a deploy runs, the daemon runs

```
gitleaks detect --no-git --source <workspace> --report-format json --redact --report-path <private temp file> --exit-code 1 --no-banner
```

A deploy is a shell command the supervisor classified as one (or that plainly
is: `kubectl apply`, `helm upgrade`, `vercel --prod`, `railway up`,
`fly deploy`, anything with `deploy` in it), or one of the tools
`vercel_redeploy`, `railway_deploy`, `argocd_sync`, `helm_upgrade`,
`k8s_apply`, `terraform_apply`, `pulumi_up`. The scan runs at the moment the
deploy would start: after its approval, if it needed one, so nothing changed
in between.

| gitleaks says | `block: true` (default) | `block: false` |
|---|---|---|
| nothing found | deploy runs | deploy runs |
| findings | deploy does not run; alert; audit entry (`denied`) | deploy runs; alert; audit entry |
| failed or timed out | deploy does not run (the gate cannot say the workspace is clean) | deploy runs; alert |
| not installed | deploy goes to its normal approval; warned once | same |

The message lists file, line and rule for at most ten findings, for example
`config/app.env:3 (generic-api-key)`. `--redact` means gitleaks never prints
the secret, and Vigyl keeps only file, line and rule from the report anyway.
The report file is in a private temp directory removed after each scan.

False positives go in `.gitleaksignore` in the workspace (gitleaks reads it),
or a `.gitleaks.toml` allowlist. The scan covers the whole workspace,
including untracked files (`--no-git`), so a `.env` you never committed counts.

Install gitleaks: <https://github.com/gitleaks/gitleaks> (for example
`brew install gitleaks`).
