# Idle resource reaper

The reaper MCP server (`vigyl-mcp-reaper`, in `@vigylx/mcp-servers`) finds AWS
resources that cost money and do nothing, and, one at a time and only with a
person's approval, removes them.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `reaper_find_idle` | read | In `AWS_REGION`: stopped EC2 instances (stopped at least `older_than_days`, default 7), unattached EBS volumes and load balancers with no healthy target (created at least that long ago), and unattached Elastic IPs, each with an estimated monthly cost. |
| `reaper_delete` | destructive | Remove ONE resource from a find result of the last hour: terminate a stopped instance, delete an unattached volume or release an unattached Elastic IP. Always asks for approval. |

`kinds` narrows a find to some of `stopped_instances`, `unattached_volumes`,
`idle_load_balancers` and `unattached_eips`.

## How a delete is kept safe

1. **Only ids it reported.** The server keeps each find result for one hour.
   `reaper_delete` refuses any id that is not in a result from the last hour:
   an id the model invents, one from yesterday's result, or one it has already
   deleted. Run `reaper_find_idle` again to refresh.
2. **Approval, always.** `reaper_delete` is tagged destructive and is on the
   daemon's always-approve list, so it waits for a person whatever the server
   declares.
3. **Still idle?** Before acting it reads the resource again: the volume must
   still be `available`, the instance still `stopped`, the address still
   unassociated. If not, nothing is changed.
4. **Dry run first.** It calls the EC2 action with `DryRun=true` and reports
   the result (`DryRunOperation` means AWS confirmed the call would succeed).
   A failed dry run (for example `UnauthorizedOperation`) stops everything,
   before any snapshot.
5. **Snapshot first.** For a volume it calls `CreateSnapshot` and waits for the
   snapshot id before `DeleteVolume`. For an instance it snapshots every volume
   marked `DeleteOnTermination` (at most 8) before `TerminateInstances`;
   volumes that survive termination are listed as kept. `skip_snapshot: true`
   leaves the snapshot out. A snapshot keeps the data from the moment it was
   started and finishes in the background; it is tagged `vigyl:reaper`.
6. **Load balancers are reported only.** Check its listeners and DNS, then
   delete it in the console.

## Estimated costs

Each item carries `estimatedMonthlyUsd` where the API gives a size, from a
rough us-east-1 list-price table (730 hours a month). It is labelled an
estimate in every result: use the [cost tools](COST.md) for real spend.

| Resource | Estimate |
|---|---|
| EBS volume | size in GB x per GB-month: gp3 $0.08, gp2 $0.10, io1/io2 $0.125, st1 $0.045, sc1 $0.015, standard $0.05 (IOPS, throughput and snapshots not counted) |
| Stopped instance | the instance is not billed while stopped; its attached volumes are, so their total |
| Elastic IP | $3.65 (a public IPv4 address at $0.005 an hour) |
| Load balancer | base hourly price only: application or network $16.43, gateway $9.13 |

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "reaper",
      "command": "vigyl-mcp-reaper",
      "env": { "AWS_REGION": "us-east-1", "AWS_PROFILE": "${AWS_PROFILE}" }
    }
  ]
}
```

`AWS_REGION` is required. Credentials come from `AWS_ACCESS_KEY_ID` /
`AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`) when set, otherwise from the
AWS SDK's default chain (profile, SSO, instance or container role).

## Least-privilege access

Find needs describe calls only. Give the delete actions only if you want
`reaper_delete` to work; without them its dry run fails with
`UnauthorizedOperation` and nothing is changed.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReaperFind",
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeInstances",
        "ec2:DescribeVolumes",
        "ec2:DescribeAddresses",
        "elasticloadbalancing:DescribeLoadBalancers",
        "elasticloadbalancing:DescribeTargetGroups",
        "elasticloadbalancing:DescribeTargetHealth"
      ],
      "Resource": "*"
    },
    {
      "Sid": "ReaperDelete",
      "Effect": "Allow",
      "Action": [
        "ec2:DeleteVolume",
        "ec2:TerminateInstances",
        "ec2:ReleaseAddress",
        "ec2:CreateSnapshot",
        "ec2:CreateTags"
      ],
      "Resource": "*"
    }
  ]
}
```

`ec2:CreateSnapshot` and `ec2:CreateTags` (for the snapshot's tag) are needed
unless you always pass `skip_snapshot`. Narrow the delete statement further
with a `Condition` on resource tags if your account tags what may be reaped.

## Limits

Lists follow at most 5 pages per call, and target health is checked for at
most 50 target groups; the result says when it is partial. A stopped instance
whose stop time AWS does not report is left out, and counted in `notes`.
Only the commercial AWS partition (`amazonaws.com`) is supported.
