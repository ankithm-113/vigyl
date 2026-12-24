# Amazon CloudFront MCP server

`vigyl-mcp-cloudfront` reads distributions and invalidations and, with your
approval, invalidates listed paths or everything. It calls the CloudFront
REST API at `https://cloudfront.amazonaws.com/2020-05-31`, signed with SigV4
for `us-east-1` (CloudFront is global), with no SDK client and no new
dependency.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `cfront_distributions` | read | Distributions: domain, aliases, status, enabled |
| `cfront_invalidations` | read | Recent invalidations of one distribution |
| `cfront_invalidate` | write | Invalidate 1-30 listed paths (each starts with `/`; `*` only at the end) |
| `cfront_invalidate_all` | destructive | Invalidate `/*`, the whole cache |

`cfront_invalidate` refuses a bare `/*`: that is the destructive tool. Each
call sends a fresh `CallerReference`. Paths past 1,000 a month are billed by
AWS. Only `read` tools run without a person.

Request and error rates are CloudWatch metrics (`AWS/CloudFront`
`Requests`, `4xxErrorRate`, `5xxErrorRate` in `us-east-1`); read them with
the AWS server (`vigyl-mcp-aws`), not this one.

## Credentials (least privilege)

`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`), or
the SDK's default chain (profiles, SSO, instance roles). A read-only policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["cloudfront:ListDistributions", "cloudfront:ListInvalidations"], "Resource": "*" }
  ]
}
```

Add `cloudfront:CreateInvalidation`, limited to the distribution ARNs, only
if Vigyl may invalidate. Only AWS's error code is relayed, never its message
(which can hold account ids and ARNs).

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "cloudfront",
      "command": "vigyl-mcp-cloudfront",
      "env": {
        "AWS_ACCESS_KEY_ID": "${AWS_ACCESS_KEY_ID}",
        "AWS_SECRET_ACCESS_KEY": "${AWS_SECRET_ACCESS_KEY}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
