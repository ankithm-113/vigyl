# Infrastructure knowledge graph

A map of services, hosts, units, containers, ports, databases, queues and DNS
names, built from what Vigyl already knows, that answers "what breaks if this
goes down?" with the evidence for every step.

```
/impact-of database:orders           in chat (Telegram: /impact_of database:orders)
vigyl infra impact database:orders   on the server; --json or --svg
vigyl infra impact api               a service by name
vigyl infra export                   the whole graph as JSON; --svg for a picture
```

The dashboard's `/infra` page draws it (an SVG, no script) and
`/infra/graph.json` is the same graph as JSON, for the operator's token
session only.

## Where nodes and edges come from

| Source | Nodes | Edges (A needs B) | Evidence shown |
|---|---|---|---|
| `.vigyl/catalog.json` | services, with owner and tier | `depends_on` | `catalog: web.depends_on` |
| catalog MCP hints | `k8s_deployment` + `k8s_namespace`, `host`, `database` / `db` / `postgres` / `mysql` / `mongo` / `redis`, `queue` / `topic` / `kafka` / `rabbitmq` / `sqs`, `dns_name` / `domain` | the service runs on, uses or is served by it | `catalog: api.mcp.database` |
| the built-in service map | systemd units, containers and listening ports, with health | a service runs as its unit; a port is served by the unit or container listening on it | `service map: runs as` |
| Cloudflare DNS (when configured) | names and the addresses they point at | a name resolves to an address or another name (A, AAAA, CNAME) | `cloudflare dns A` |

DNS records are read with `cf_list_dns` through the read-only hub, for the
zones named by a `dns_zone` hint, and only by the running daemon. The graph is
cached for five minutes.

## Impact

"What breaks if X goes down" is everything that reaches X along the edges,
breadth first, each with the shortest path that links it to X:

```
If database:orders goes down:
  3 node(s) affected, 3 service(s):
  - service:api  tier 1  owner @acme/api
    because service:api uses database:orders [catalog: api.mcp.database]
  - service:web  tier 1  owner @acme/web
    because service:web depends on service:api [catalog: web.depends_on], and service:api uses database:orders [catalog: api.mcp.database]
```

Cycles are walked once. A node is found by its id or, when unambiguous, its
label; a service wins a tie.
