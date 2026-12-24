# vigyl mcp generate

Make an MCP server from an OpenAPI 3 spec: one tool per operation.

```bash
vigyl mcp generate ./petstore.yaml --name petstore --prefix pets_ \
  --base-url https://api.example.com/v1 --auth bearer:PETSTORE_TOKEN
```

Run it inside a Vigyl checkout (like `vigyl mcp scaffold`): it writes
`packages/mcp-servers/src/<name>/index.ts` and `index.test.ts` and adds the
`vigyl-mcp-<name>` bin. Then `npm test -w @vigylx/mcp-servers` compiles it and
runs its test and the risk-tag checks every server must pass.

## Options

| Option | Meaning |
|---|---|
| `<spec>` | `openapi.json`, or YAML in the subset below |
| `--name <name>` | 2-32 lowercase letters, digits and single dashes |
| `--prefix <p_>` | tool name prefix; default `<name>_` (dashes become `_`); may be empty |
| `--base-url <url>` | https (plain http only to 127.0.0.1 or [::1]); default: the first absolute server in the spec, its `{variables}` filled with their defaults |
| `--auth bearer:ENV` | `Authorization: Bearer $ENV` |
| `--auth header:Name:ENV` | `Name: $ENV` (for API keys) |
| `--auth basic:USER_ENV:PASS_ENV` | HTTP basic auth |

`--auth` takes environment variable **names**, never values. At run time the
server reads `<NAME>_URL` (overrides the base URL) and the named variables; a
missing one is reported by each tool call, not as a crash.

## What becomes what

- **Risk**, from the HTTP method: `GET`, `HEAD` are `read`; `POST`, `PUT`,
  `PATCH` are `write`; `DELETE` is `destructive`. Only `read` tools run without
  a person; `write` and `destructive` tools wait for approval. `OPTIONS` and
  `TRACE` are skipped.
- **Name**: `operationId`, or `method_path` without one, made snake_case
  (`listPets` becomes `pets_list_pets`), at most 64 characters. A name that
  collides gets `_2`, `_3`.
- **Input**: path, query and header parameters (path-level ones merged, the
  operation's winning) plus the JSON request body as `body`. An argument name
  that collides (`id` in the path and in the query) becomes `query_id`.
  `$ref`s are resolved: local ones only (`#/components/...`); a `$ref` to
  another file is refused (bundle the spec first) and a cycle (a recursive
  schema) is refused rather than unrolled. JSON Schema becomes zod: strings,
  numbers, integers, booleans, string enums, arrays, objects and nullable;
  `oneOf`, `anyOf` and `allOf` are accepted as any value.
- **Left out, with a note**: cookie parameters; header parameters a tool may
  not set (`Authorization`, `Cookie`, `Host`, `Content-Type` and the like);
  optional non-JSON bodies. An operation that *requires* one of those is skipped.
  Path templates with `?`, `#`, `%`, spaces or `.`/`..` segments are skipped.

## How the generated server calls the API

- Through `shared/http-json.ts`: https except loopback, no credentials or query
  in the base URL, no redirects (a redirect would resend the credential), a
  15 s timeout, a 4 MB cap, and the credential redacted from any error text.
- The URL is built from the path template. Each path value is encoded on its
  own (`../admin?x=1` becomes `..%2Fadmin%3Fx%3D1`, one segment), and empty,
  `.` or `..` values are refused. Raw input is never concatenated into the URL.
- Every result is fenced as untrusted data, like every other Vigyl server.
- The server reports `SERVER_VERSION` from `shared/version.ts`; the spec's own
  version is not used.

## Destructive tools

The generator prints the destructive tools. It adds them to nothing:
`ALWAYS_APPROVE` in the daemon is Vigyl's own list for its own servers, and
every non-read tool already needs approval. Review the tool descriptions before
using the server: they come from the spec and the model reads them.

## The YAML subset

There is no YAML dependency; a small reader handles what OpenAPI files use:
block mappings and sequences (including `- key: value` items and lists at the
key's indentation), plain, `'single'` and `"double"` quoted scalars, `|` and
`>` block scalars (with `-`/`+` chomping and an indent digit), one-line flow
collections (`[a, b]`, `{a: 1}`), comments and a leading `---`.

Refused, with the line number and a request to convert to JSON: anchors (`&`),
aliases (`*`), tags (`!`), complex keys (`?`), directives (`%`), several
documents, tabs in indentation, scalars or flow collections that span lines,
and duplicate keys. To convert:

```bash
python3 -c 'import sys, yaml, json; json.dump(yaml.safe_load(open(sys.argv[1])), open(sys.argv[2], "w"))' api.yaml api.json
```

`null`, `~`, `true`, `false` and numbers become JSON values; mapping keys are
always strings (`200:` is `"200"`). Swagger 2.0 specs are refused: convert them
to OpenAPI 3 first.

## Limits

300 operations per spec, a 10 MB file, `$ref`s nested at most 64 deep. One
base URL per server (per-operation `servers` are ignored). Responses are
returned as JSON as the API sends them, fenced and size-capped.
