import { code, link, page, rows, section } from './format';

const openaiDefault = 'gpt-4o-mini';
const anthropicDefault = 'claude-haiku-4-5';

type Setting = [field: string, fallback: string, description: string, variable?: string];
type Group = [id: string, title: string, settings: Setting[]];

// Only variables actually read by the loader belong here. ENV_HINTS also
// mentions an interval override that applyEnvOverrides does not implement.
const groups: Group[] = [
  ['project', 'Workspace and Telegram', [
    ['workspace_root', 'Required', 'Existing project directory. Symlinks resolve when the config loads.', 'VIGYL_WORKSPACE'],
    ['telegram.bot_token', '""', 'Optional bot token from @BotFather. Empty turns Telegram off; the app, dashboard, Slack and API still work.', 'TELEGRAM_BOT_TOKEN'],
    ['telegram.enabled', 'token set', 'Defaults to true when bot_token is set. false turns a configured bot off; true without a token is an error.'],
    ['telegram.allowed_chat_ids', '[]', 'Integer chat IDs. An empty list rejects every chat.', 'VIGYL_ALLOWED_CHAT_IDS'],
  ]],
  ['model', 'Model provider', [
    ['provider', 'openai', 'Choose openai, anthropic, ollama, lmstudio, gemini or openai_compatible. With no explicit choice, the OpenAI key wins if both keys exist. A lone Anthropic key selects anthropic.', 'VIGYL_PROVIDER'],
    ['openai.api_key', 'Required for OpenAI', 'Keep the key private.', 'OPENAI_API_KEY'],
    ['openai.model', openaiDefault, 'Model used when OpenAI is active.'],
    ['anthropic.api_key', 'Required for Anthropic', 'Omit the provider block if unused.', 'ANTHROPIC_API_KEY'],
    ['anthropic.model', anthropicDefault, 'Model used when Anthropic is active.'],
    ['ollama.model', 'llama3.1', 'Local Ollama model; ollama.base_url defaults to http://127.0.0.1:11434.'],
    ['gemini.api_key', 'Required for Gemini', 'Set it only in the environment, never in the file.', 'GEMINI_API_KEY'],
    ['llm.agents', 'Unset', 'Per-agent "provider:model" for supervisor, analyzer and investigate; unset agents use provider.'],
    ['llm.offline', 'false', 'Refuse every model that is not on this machine, at load and before each call.'],
  ]],
  ['actions', 'Approvals and self-healing', [
    ['hitl.require_for', '["production", "env", "delete", "migrate", "push"]', 'Case-insensitive substrings checked against command, action and target.'],
    ['hitl.timeout_seconds', '300', 'Positive integer lifetime of an approval.', 'VIGYL_HITL_TIMEOUT_SECONDS'],
    ['self_heal.enabled', 'true', 'Allow automatic patches after a failure.'],
    ['self_heal.max_retries', '3', 'Non-negative integer. The loop caps retries at three.'],
    ['self_heal.context_lines', '80', 'Positive number of output lines sent for a fix.'],
  ]],
  ['phone', 'Phone connection', [
    ['ws.enabled', 'false', 'Start the WebSocket listener. Register a device before connecting.'],
    ['ws.host', '127.0.0.1', 'Bind address. Only use a trusted LAN or VPN for remote access.'],
    ['ws.port', '8472', 'WebSocket port from 1 to 65535.'],
  ]],
  ['dashboard', 'Local dashboard', [
    ['dashboard.enabled', 'true', 'Serve history and output on 127.0.0.1 only.'],
    ['dashboard.port', '8473', 'Local port from 1024 to 65535.', 'VIGYL_DASHBOARD_PORT'],
    ['dashboard.terminal', 'false', 'Allow requests and approvals in the local dashboard.', 'VIGYL_DASHBOARD_TERMINAL'],
  ]],
  ['saml', 'SAML sign-in', [
    ['saml.enabled', 'false', 'SSO into the dashboard. Works only while the licence plan is Enterprise. vigyl saml configure writes this block.'],
    ['saml.idp.metadata_file', 'Unset', 'Absolute path to the IdP metadata XML. Use this or the three fields below, not both.'],
    ['saml.idp.entry_point', 'Unset', 'IdP sign-in URL, https (plain http only for a test IdP on 127.0.0.1).'],
    ['saml.idp.issuer', 'Unset', 'IdP entity ID.'],
    ['saml.idp.cert_file', 'Unset', 'Absolute path to the IdP signing certificate (PEM).'],
    ['saml.allowed_email_domains', '[]', 'Required when enabled. Exact email domains; subdomains do not match.'],
    ['saml.required', 'false', 'true sends a visit without a session straight to the IdP. The vigyl dashboard link keeps working either way.'],
    ['saml.session_hours', '8', 'SAML session length, from 1 to 24 hours.'],
  ]],
  ['slack', 'Slack', [
    ['slack.enabled', 'false', 'Enable Socket Mode. Both tokens and at least one member are required.'],
    ['slack.bot_token', '""', 'Bot User OAuth Token. Store in .env.', 'SLACK_BOT_TOKEN'],
    ['slack.app_token', '""', 'App-level token with connections:write. Store in .env.', 'SLACK_APP_TOKEN'],
    ['slack.allowed_user_ids', '[]', 'Members who can send requests (U or W IDs).', 'VIGYL_SLACK_ALLOWED_USER_IDS'],
    ['slack.allowed_channel_ids', '[]', 'C, G or D IDs. Empty allows any conversation the bot is in.', 'VIGYL_SLACK_ALLOWED_CHANNEL_IDS'],
    ['slack.team_id', '""', 'Optional workspace restriction (T ID).', 'VIGYL_SLACK_TEAM_ID'],
    ['slack.trigger_prefix', '!vigyl', 'Command prefix of 1 to 32 characters.'],
    ['slack.notify_channel_id', '""', 'Optional conversation for self-healing notices.'],
  ]],
  ['webhooks', 'Incoming webhooks', [
    ['webhooks.enabled', 'false', 'Start a separate HTTP listener for signed requests.', 'VIGYL_WEBHOOKS_ENABLED'],
    ['webhooks.host', '127.0.0.1', 'Bind address. Use a tunnel or TLS reverse proxy for cloud callers.'],
    ['webhooks.port', '8474', 'Listener port from 1 to 65535.', 'VIGYL_WEBHOOKS_PORT'],
  ]],
  ['api', 'REST API', [
    ['api.enabled', 'false', 'Start a separate HTTP listener for the REST API. Keys are managed with vigyl api-key.'],
    ['api.host', '127.0.0.1', 'Bind address. A non-loopback address is logged as a warning: the API is plain HTTP, so use a TLS reverse proxy.'],
    ['api.port', '8475', 'Listener port from 1 to 65535.'],
    ['api.requests_per_minute', '60', 'Accepted requests per API key per minute, from 1 to 10000. More are refused with Retry-After.'],
  ]],
  ['analyze', 'Log analysis', [
    ['analyze.paths', '[]', 'Extra log folders the phone, Telegram and Slack may analyse, besides the workspace.'],
    ['analyze.watch.enabled', 'false', 'Watch the listed files and alert on new errors.'],
    ['analyze.watch.files', '[]', 'Files to watch, each with a path, a name and a level (error or warning).'],
    ['analyze.watch.max_alerts_per_minute', '3', 'Alerts per file per minute; the rest are summarised.'],
  ]],
  ['metrics', 'Metrics widget', [
    ['metrics.datadog.enabled', 'true', 'Answer /metrics from the Datadog MCP server for the Agents screen in the app.'],
    ['metrics.datadog.cache_seconds', '60', 'Seconds one snapshot is shared by every device, from 10 to 3600.'],
    ['metrics.datadog.queries', 'CPU, Memory, Load', 'One to eight entries: name, Datadog query, unit, optional warn and critical, lower_is_worse.'],
  ]],
  ['escalation', 'PagerDuty escalation', [
    ['escalation.pagerduty.enabled', 'false', 'Open a PagerDuty incident when self-heal gives up.'],
    ['escalation.pagerduty.max_per_hour', '10', 'Incidents per hour, from 1 to 60. Repeats of one command share an incident.'],
    ['escalation.pagerduty.routing_key', 'Unset', 'Events API v2 routing key. Set it only in the environment, never in the file.', 'PAGERDUTY_ROUTING_KEY'],
  ]],
  ['mcp', 'MCP servers', [
    ['mcp_servers', '[]', 'Array of server entries. Each entry uses the fields below.'],
    ['mcp_servers[].name', 'Required', 'Non-empty server name.'],
    ['mcp_servers[].command', 'Required', 'Executable available to the daemon.'],
    ['mcp_servers[].args', '[]', 'Command arguments as strings.'],
    ['mcp_servers[].env', '{}', 'Map of environment variable names to strings.'],
    ['mcp_servers[].plugin', 'false', 'Marks a third-party plugin. vigyl plugin install writes it. Every tool of a plugin needs approval.'],
    ['mcp_servers[].enabled', 'true', 'Whether the daemon starts this server. A plugin is installed with false.'],
    ['mcp_servers[].trust_tools', '[]', 'Plugin tools that may run without asking, at your own risk. Allowed only with plugin true.'],
  ]],
  ['monitor', 'Health monitoring', [
    ['monitor.enabled', 'true', 'Check host metrics and configured services.'],
    ['monitor.interval_seconds', '300', 'Positive integer seconds between checks.'],
    ['monitor.cooldown_seconds', '3600', 'Seconds before repeating an alert. Zero is allowed.'],
    ['monitor.cpu_percent', '90', 'CPU threshold from 1 to 100.'],
    ['monitor.memory_percent', '90', 'Memory threshold from 1 to 100.'],
    ['monitor.disk_percent', '85', 'Disk threshold from 1 to 100.'],
    ['monitor.services', '[]', 'Service probes. Each needs a name and a URL or port.'],
    ['monitor.services[].name', 'Required', 'Non-empty service label.'],
    ['monitor.services[].url', 'Unset', 'HTTP endpoint to check.'],
    ['monitor.services[].port', 'Unset', 'TCP port from 1 to 65535.'],
    ['monitor.services[].host', '127.0.0.1', 'Host for a TCP probe.'],
    ['monitor.anomaly.enabled', 'false', 'Learn normal levels of CPU, memory, disk and service latency, and alert on unusual highs.'],
    ['monitor.anomaly.window_samples', '100', 'Readings kept per metric, from 10 to 1000.'],
    ['monitor.anomaly.min_samples', '20', 'Readings before anything is judged, from 5 to 1000 and not above window_samples.'],
    ['monitor.anomaly.warn_sigma', '3', 'Spreads above the usual level for a warning, from 1 to 20.'],
    ['monitor.anomaly.critical_sigma', '4', 'Spreads for a critical alert, from 1 to 20 and at least warn_sigma.'],
    ['monitor.anomaly.consecutive', '2', 'High readings in a row before an alert, from 1 to 20.'],
    ['monitor.anomaly.cooldown_minutes', '30', 'At most one anomaly alert per metric in this time, from 1 to 1440.'],
  ]],
  ['audit', 'Audit log', [
    ['audit.retention_days', '365', 'Always on. At startup, month files whose last day is older than this are deleted, from 1 to 3650 days. The newest file is kept.'],
  ]],
  ['billing', 'Billing', [
    ['billing.url', 'https://billing.vigyl.dev', 'Licence endpoint. HTTPS required except on loopback.', 'VIGYL_BILLING_URL'],
    ['billing.free_command_limit', '100', 'Positive integer monthly Free command limit.'],
    ['billing.upgrade_url', 'https://vigyl.dev/pricing', 'HTTPS page the app opens for plans.'],
  ]],
  ['logs', 'Daemon logs', [
    ['daemon.log_level', 'info', 'Choose debug, info, warn or error.', 'VIGYL_LOG_LEVEL'],
    ['daemon.log_retention_days', '7', 'Positive integer number of days to retain logs.'],
  ]],
];

export const configuration = [
  page('config-file', 'vigyl.config.json',
    'Run vigyl init in your project to create the file. The reference lists each field with its default or requirement. A dot denotes a nested field and [] denotes an array entry.',
    section('loading', 'Load the file',
      'Use a single JSON object. Unknown keys fail validation. Keep the generated credentials private. Edit the existing fields, then reload a running daemon from the project directory.',
      code('vigyl stop', 'vigyl doctor', 'vigyl start'),
      link('Check environment overrides', '/docs/configuration/environment/')),
    ...groups.map(([id, title, settings]) => section(id, title,
      rows(...settings.map(([field, fallback, description]): [string, string] =>
        [field, fallback + ' — ' + description])))),
  ),
  page('environment', 'Environment variables',
    'The process environment takes precedence over .env in the working directory, then vigyl.config.json, then the defaults below. Empty overrides are ignored.',
    section('loading', 'Set overrides',
      'You can supply the required settings entirely through the environment. Use comma-separated IDs for lists. Boolean overrides accept true or 1 and false or 0. Keep .env out of version control.',
      code('VIGYL_WORKSPACE=/home/you/my-project', 'TELEGRAM_BOT_TOKEN=<your-bot-token>', 'OPENAI_API_KEY=<your-api-key>'),
      rows(['VIGYL_CONFIG', 'Defaults to vigyl.config.json in the working directory. Set the path to select another file.'],
        ['VIGYL_SHELL', 'Defaults to automatic shell selection. On Windows the daemon prefers pwsh, then cmd.exe.'])),
    ...groups.flatMap(([id, title, settings]) => {
      const entries: [string, string][] = [];
      for (const [field, fallback, , variable] of settings) {
        if (variable) entries.push([variable, field + ' — ' + fallback]);
      }
      if (id === 'model') {
        entries.push(['VIGYL_MODEL', 'Active model — ' + openaiDefault + ' for OpenAI or ' + anthropicDefault + ' for Anthropic.']);
      }
      return entries.length ? [section(id, title, rows(...entries))] : [];
    }),
    section('verify', 'Verify your changes',
      'VIGYL_PROVIDER takes precedence over the provider in the file. With neither set, the daemon prefers OpenAI when both keys are present. Run vigyl doctor to check the active key.',
      link('See provider selection rules', '/docs/configuration/config-file/#model')),
  ),
];
