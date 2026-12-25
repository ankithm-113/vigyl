# Plugins

A Vigyl plugin is an [MCP](https://modelcontextprotocol.io) server, published
to npm, that adds tools Vigyl can call when you ask it something from Telegram,
Slack or the app. Plugins come from a registry file in this repository,
[`plugins/registry.json`](../plugins/registry.json), which ships inside
`@vigylx/cli`. Nothing is downloaded to decide what to install.

A plugin is someone else's code running on your server. Everything below
follows from that.

## Using plugins

```bash
vigyl plugin search              # everything in the registry
vigyl plugin search weather      # by name, description or package
vigyl plugin info <name>         # package, exact version, integrity, env names
vigyl plugin install <name>      # shows all of that, asks you to type yes
vigyl plugin enable <name>       # warns again, asks you to type yes
vigyl plugin list
vigyl plugin disable <name>
vigyl plugin remove <name>       # config entry and files
```

Restart the daemon (`vigyl stop`, `vigyl start`) after enabling, disabling or
removing a plugin. `--yes` skips the typed confirmation, for scripts.
`--registry <file>` (on search, info and install) reads another registry file,
for reviewing an entry before it is merged.

What `install` does:

1. Looks the name up in the registry. An unknown name is refused.
2. Shows the npm package, the exact version, its sha512 integrity, the file it
   will run and the environment variables it needs, says that this runs
   third-party code on this server, and waits for you to type `yes`.
3. Runs `npm install --ignore-scripts --no-save --prefix
   <workspace>/.vigyl/plugins/<name> <package>@<exact version>`, started
   directly (no shell). No install script of the package or any dependency
   runs.
4. Compares the integrity npm recorded for the package with the registry's.
   On any difference (integrity, version, a missing record) the whole
   directory is deleted and nothing is added to the config.
5. Adds the plugin to `mcp_servers` in `vigyl.config.json` with
   `"plugin": true`, `"enabled": false`, `"trust_tools": []` and the
   `permissions` you approved.

The confirmation shows the plugin's **permission manifest** (tools and their
risk, env, network, files) and the daemon holds it to it; a changed manifest on
`vigyl plugin upgrade` needs your approval again. What is enforced and what is
only advisory: [PLUGIN-PERMISSIONS.md](PLUGIN-PERMISSIONS.md).

`enable` checks the installed files against the integrity again before it
turns the plugin on.

**Environment variables.** The config records only the names, as
`"VAR": "${VAR}"`; put the values in `.env`. Vigyl never asks for or stores
them. A plugin is started with `PATH`, `HOME` and similar basics plus exactly
the variables its entry names: it never sees `OPENAI_API_KEY`, the bot token or
anything else of the daemon's.

**Approval.** Every tool of a plugin asks for your approval before it runs,
whatever the plugin says about it (`readOnlyHint` is ignored). To let a
specific tool run without asking, list it under `trust_tools` in that plugin's
entry:

```json
{
  "name": "weather",
  "command": "node",
  "args": ["/srv/app/.vigyl/plugins/weather/node_modules/weather-mcp/dist/index.js"],
  "env": { "WEATHER_API_KEY": "${WEATHER_API_KEY}" },
  "plugin": true,
  "enabled": true,
  "trust_tools": ["weather_current"]
}
```

That is your risk: a trusted tool runs on the model's choice alone. A trusted
tool that declares itself destructive, a tool on Vigyl's always-approve list and
anything matching your `hitl.require_for` keywords still ask.

**Output.** Whatever a plugin tool returns is wrapped as untrusted data (the
same `VIGYL_DATA` fence the built-in servers use), with forged markers removed,
non-text parts dropped and a 24 000-byte cap.

**Names.** Plugins start after the built-in servers; a plugin tool whose name
is already taken is skipped, so a plugin cannot stand in for a built-in tool.

**What is pinned and what is not.** The plugin package itself is pinned to one
version and one tarball. Its dependencies are resolved by npm from the ranges
the package declares, as for any npm install; they run no install scripts, but
they are not pinned by the registry. Prefer plugins with few dependencies.

## Writing a plugin

Any MCP server that speaks MCP over stdio and runs with `node` works. There is
no Vigyl SDK to depend on: use the official
[`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk).

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'weather', version: '1.0.0' });

server.registerTool(
  'weather_current',
  {
    description: 'Current weather for a city.',
    inputSchema: { city: z.string().min(1).max(100) },
    annotations: { readOnlyHint: true },
  },
  async ({ city }) => {
    const key = process.env.WEATHER_API_KEY;
    if (!key) return { content: [{ type: 'text', text: 'WEATHER_API_KEY is not set.' }], isError: true };
    // ... call the API with a timeout ...
    return { content: [{ type: 'text', text: JSON.stringify({ city, tempC: 21 }) }] };
  },
);

await server.connect(new StdioServerTransport());
```

Guidelines:

- **Prefix tool names** with the plugin name (`weather_current`, not
  `current`): a name a built-in server already uses is skipped.
- **Read credentials from environment variables** and list every name in the
  registry entry. Nothing else of the daemon's environment reaches you.
- **Write nothing to stdout** except MCP messages; log to stderr.
- **Return text.** Non-text content is dropped. Return errors as
  `isError: true` results with a short message of your own, not a stack or an
  upstream error that may contain a token.
- **Declare annotations honestly** (`readOnlyHint`, `destructiveHint`). Vigyl
  asks before every plugin tool anyway, but a tool that declares itself
  destructive keeps asking even when the operator trusts it.
- **Time out your own requests** (Vigyl gives a call 35 seconds) and keep
  results small (24 000 bytes are kept).
- **No install scripts.** They are never run, so the package must work
  without `postinstall` or native builds.
- **Keep dependencies few**; they are not pinned by the registry.
- Publish to npm with provenance if you can (`npm publish --provenance` from CI).

## Getting into the registry

Open a pull request against this repository that adds one entry to
`plugins/registry.json`:

```json
{
  "name": "weather",
  "description": "Current weather and forecasts from Example Weather.",
  "package": "weather-mcp",
  "version": "1.0.0",
  "integrity": "sha512-...",
  "command": "node",
  "bin": "dist/index.js",
  "env": ["WEATHER_API_KEY"],
  "homepage": "https://github.com/you/weather-mcp",
  "permissions": {
    "tools": { "weather_current": "read", "weather_forecast": "read" },
    "env": ["WEATHER_API_KEY"],
    "network": ["api.example-weather.com"],
    "files": "none"
  }
}
```

| Field | Rule |
|---|---|
| `name` | 1-40 lowercase letters, digits or dashes; unique in the registry. It is also the directory name and the `mcp_servers` name. |
| `description` | 1-300 characters. |
| `package` | The npm package name. |
| `version` | An exact version (`1.0.0`, `2.0.0-beta.1`). No ranges, tags or `latest`. |
| `integrity` | The `sha512-...` npm publishes for that version: `npm view <package>@<version> dist.integrity`. |
| `command` | Always `node`. |
| `bin` | The server's file inside the package, relative, forward slashes, no `..`, ending in `.js`, `.cjs` or `.mjs`. |
| `env` | The environment variable names the server reads (may be empty). |
| `homepage` | An `https` URL with the source and documentation. |
| `permissions` | Required. Every tool with its risk (`read`, `write`, `destructive`), the same `env` names, `network` hosts or `"none"`, `files` globs or `"none"`. See [PLUGIN-PERMISSIONS.md](PLUGIN-PERMISSIONS.md). |

The registry is validated by the daemon's tests (`plugins.test.ts`), so a
malformed entry fails CI. Before opening the pull request, try it:

```bash
vigyl plugin info weather --registry ./plugins/registry.json
vigyl plugin install weather --registry ./plugins/registry.json
```

Reviewers check that the source on `homepage` matches the published tarball,
that the tools do what the description says, and that nothing writes, deletes
or sends without saying so in its annotations. A new version is a new pull
request with a new `version` and `integrity`; an installed plugin is never
updated silently (`vigyl plugin upgrade <name>` shows any manifest change and
asks again).

## Not built (yet)

- A hosted marketplace page and `plugins.vigyl.dev`. They need hosting; the
  registry file is the marketplace for now, and the CLI does not fetch a
  registry over the network.
- A Vigyl plugin SDK package. The official MCP SDK is enough, and one fewer
  dependency for a plugin to trust.
