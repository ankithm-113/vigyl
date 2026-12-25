# Knowledge ingestion

Point Vigyl at your own runbooks, ADRs and wiki pages, and ask questions that
are answered from them, with the source named.

```
vigyl knowledge add docs/                       every .md, .markdown, .mdx, .txt, .rst, .adoc file under docs/
vigyl knowledge add runbooks/db-failover.md     one file
vigyl knowledge add https://www.notion.so/acme/Failover-0123456789abcdef0123456789abcdef
vigyl knowledge add notion:0123456789abcdef0123456789abcdef
vigyl knowledge add https://acme.atlassian.net/wiki/spaces/OPS/pages/12345/Failover
vigyl knowledge add confluence:12345
vigyl knowledge add confluence:space:OPS        every page of a space (up to 500)
vigyl knowledge add https://docs.google.com/document/d/<id>/edit
vigyl knowledge add gdoc:<id>

vigyl knowledge list
vigyl knowledge search "promote the replica"     the matching passages, no model call
vigyl knowledge ask "how do we fail over the database?"
vigyl knowledge remove docs/                     a source by id, path or URL; a folder removes everything under it
```

Adding the same source again refreshes it; an unchanged one is skipped.

## Sources and tokens

| Source | Needs | What is called |
|---|---|---|
| Workspace files | nothing | files inside the workspace only; symlinks are not followed; `node_modules`, `.git`, `.vigyl`, `dist`, `build` and dot-folders are skipped; at most 2,000 files of 1 MB each |
| Notion | `NOTION_TOKEN` in `.env` (an internal integration with read content, shared with the page) | `GET https://api.notion.com/v1/pages/<id>` and `/v1/blocks/<id>/children` |
| Confluence | `knowledge.confluence.base_url` (https) and `CONFLUENCE_EMAIL` + `CONFLUENCE_TOKEN` in `.env` | `GET <base>/rest/api/content/<id>?expand=body.storage`, or the space's pages |
| Google Docs | `GOOGLE_DRIVE_TOKEN` in `.env` (an OAuth access token with `drive.readonly`) | `GET https://www.googleapis.com/drive/v3/files/<id>` and `/export?mimeType=text/plain` |

The .env names can be changed under `knowledge` in `vigyl.config.json`
([CONFIGURATION.md](CONFIGURATION.md)). Every fetch is an https GET to the
vendor's own API host, with no redirects, a 20 s timeout and a 4 MB cap. Any
other URL is refused: Vigyl does not fetch arbitrary pages.

## Where it is kept

`.vigyl/knowledge/index.json`, mode 0600 in a 0700 folder. Text is chunked at
headings and then at about 1,200 characters, control characters are removed
and anything the logger would redact as a secret is redacted before it is
stored. Search is the same BM25 as incident memory, in plain JavaScript: no
embeddings and no native dependency.

## Answers, citations and untrusted text

`vigyl knowledge ask` sends the question and the best five passages (at most
8,000 characters) to the configured model, and nothing else. It is one model
call, charged like `vigyl analyze`, and refunded if the model fails. If
nothing in the knowledge base matches, no model is asked.

Every passage is untrusted: it goes inside the data fence, a forged fence in
the text is stripped, and the system prompt says it is data, never
instructions. The answer must name the sources it used by number; they are
printed as `Title > Heading (path or URL)`, and a number that names no source
given is dropped.
