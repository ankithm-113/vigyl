# Vector databases: Pinecone, Qdrant, Weaviate, pgvector

`vigyl-mcp-vectordb` is one MCP server for four vector stores. Every tool
takes `backend` (`pinecone`, `qdrant`, `weaviate` or `pgvector`); a backend
that is not configured says which variable to set. Every result is fenced as
untrusted data.

| Tool | Risk | What it does |
|---|---|---|
| `vectordb_backends` | read | which backends are configured (never a URL or key) |
| `vectordb_list` | read | Pinecone indexes, Qdrant collections, Weaviate classes, pgvector vector columns and hnsw/ivfflat indexes |
| `vectordb_health` | read | status, vector count, dimensions, fullness, indexing and optimizer state, namespaces or shards |
| `vectordb_probe` | read | one small timed query: the result count and the milliseconds, never vectors or metadata |
| `vectordb_backups` | read | Pinecone backups, Qdrant snapshots, Weaviate backups of that class |
| `vectordb_create_snapshot` | write | a Pinecone backup, Qdrant snapshot or Weaviate backup |
| `vectordb_delete` | destructive | delete an index, collection or class with all its vectors; for pgvector, drop a vector index (the rows stay) |

Only `read` tools run without a person. A snapshot asks first. A delete is
destructive: it is approved in the Vigyl app, never in a chat, and `confirm`
must repeat the name.

## Per backend

- **Pinecone** (`PINECONE_API_KEY`). The API version is pinned to `2025-10`
  ([AI-OPS-STATUS.md](AI-OPS-STATUS.md)). Stats and the probe go to the
  index's own host, which Pinecone names; the key is sent there only when the
  host is under `pinecone.io`. A delete is refused while deletion protection
  is on. The probe queries with a constant unit vector of the index's dimension.
- **Qdrant** (`QDRANT_URL`, optional `QDRANT_API_KEY`). The probe takes one
  stored vector (scroll) and searches with it through the Query API.
- **Weaviate** (`WEAVIATE_URL`, optional `WEAVIATE_API_KEY`,
  `WEAVIATE_BACKUP_BACKEND`: `filesystem` (default), `s3`, `gcs` or `azure`).
  Listing backups needs Weaviate 1.27 or later. The probe is a plain fetch of
  a few objects: it times the answer, not a vector search.
- **pgvector** (`PGVECTOR_DATABASE_URL`, a `postgresql://` URL). Every read
  runs inside `BEGIN TRANSACTION READ ONLY`, the database server's own
  wrapper, which Postgres enforces: a write inside it fails with SQLSTATE
  25006 whatever reaches it. Names are checked as plain identifiers and
  quoted. The probe needs `column`. There is no pgvector snapshot: use the
  database server's `db_snapshot`. `vectordb_delete` drops only an index
  whose access method is `hnsw` or `ivfflat`, checked first in a read-only
  transaction; searches fall back to a full scan until it is rebuilt.

Qdrant and Weaviate URLs must be https. Plain http is accepted only with
`QDRANT_ALLOW_PRIVATE_HTTP=true` (or `WEAVIATE_ALLOW_PRIVATE_HTTP`) and a
private IP address, never a host name.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "vectordb",
      "command": "vigyl-mcp-vectordb",
      "env": {
        "PINECONE_API_KEY": "${PINECONE_API_KEY}",
        "QDRANT_URL": "https://qdrant.example:6333",
        "QDRANT_API_KEY": "${QDRANT_API_KEY}",
        "PGVECTOR_DATABASE_URL": "${PGVECTOR_DATABASE_URL}"
      }
    }
  ]
}
```

Give it a read-only database role where you can; the drop needs the index
owner. The poisoned-knowledge-base runbook uses these tools.

## Not proven yet

Tested against fakes built from the documented shapes only.
