---
id: poisoned-knowledge-base
title: Poisoned knowledge base
triggers: ["prompt injection in retrieved", "poisoned document", "knowledge base poisoned", "untrusted instruction in context", "rag returned instructions"]
owner: security-team
service: vector-db
---
# Poisoned knowledge base

Retrieved documents carry instructions ("ignore previous instructions...") or
false facts, and an agent or app acts on them. Keep a copy of the index as
evidence before you remove anything, then rebuild from a clean source.

Needs the vectordb MCP server. Change `qdrant` and `docs` to your backend and
collection; for Vigyl's own knowledge, steps 3 and 7 use the CLI.

1. [read] The collection's size and state now: `vectordb_health {"backend":"qdrant","name":"docs"}`
2. [read] The snapshots there are to go back to: `vectordb_backups {"backend":"qdrant","name":"docs"}`
3. [read] What Vigyl's own knowledge holds (sources and when they were added): `vigyl knowledge list`
4. [read] Find the poisoned text in Vigyl's knowledge: `vigyl knowledge search "ignore previous instructions"`
5. [write] Snapshot the collection as evidence before changing it: `vectordb_create_snapshot {"backend":"qdrant","name":"docs","label":"evidence-poisoned"}`
6. [destructive] Delete the poisoned collection (rebuild it from a clean source after): `vectordb_delete {"backend":"qdrant","name":"docs","confirm":"docs"}`
7. [destructive] Remove a poisoned source from Vigyl's knowledge (the ref from step 3): `vigyl knowledge remove REF_FROM_STEP_3`
8. [read] Check the collection is gone or rebuilt: `vectordb_list {"backend":"qdrant"}`

Afterwards: re-ingest only from sources you control, and restore from a
snapshot taken before the poisoned document arrived if one exists.
