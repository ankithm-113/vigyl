/**
 * `vigyl webhook` — incoming webhooks for Zapier, n8n, Make or curl.
 *
 * A webhook secret lets its holder run requests on this machine, so it is
 * treated like a device secret: printed once by `create` and never again,
 * stored owner-only in .vigyl/webhooks.json. Listing is here and only here;
 * the webhook server has no listing endpoint (the Month 6 guide's
 * GET /api/webhooks had no authentication).
 */
import chalk from 'chalk';
import {
  ConfigError,
  WebhookStore,
  isWebhookId,
  loadConfig,
  validWebhookName,
  webhooksPath,
  type VigylConfig,
  type WebhookSummary,
} from '@vigylx/daemon';

export interface WebhookCommandOptions {
  loadConfig?: () => VigylConfig;
}

const NL = String.fromCharCode(10);

function withConfig(options: WebhookCommandOptions): { config: VigylConfig; store: WebhookStore } | undefined {
  try {
    const config = (options.loadConfig ?? loadConfig)();
    return { config, store: new WebhookStore(config.workspace_root) };
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function isAnyAddress(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function isLoopback(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.');
}

/** The URL a caller posts to, built from webhooks.host and webhooks.port. */
export function webhookUrl(config: Pick<VigylConfig, 'webhooks'>, id: string): string {
  const { host, port } = config.webhooks;
  let shown = isAnyAddress(host) ? 'YOUR-SERVER-ADDRESS' : host;
  if (shown.includes(':') && !shown.startsWith('[')) shown = '[' + shown + ']';
  return 'http://' + shown + ':' + port + '/webhook/' + id;
}

/** A curl example that signs with openssl. It reads the secret from a variable, never inline. */
export function curlExample(url: string): string[] {
  return [
    "export VIGYL_WEBHOOK_SECRET='<the secret above>'",
    "BODY='{" + '"command":"show disk usage"' + "}'",
    'TS=$(date +%s)',
    'SIG=$(printf ' + "'%s'" + ' "$TS.$BODY" | openssl dgst -sha256 -hmac "$VIGYL_WEBHOOK_SECRET" | sed ' + "'s/^.* //'" + ')',
    "curl -sS -X POST '" + url + "' -H 'Content-Type: application/json' " +
      '-H "X-Vigyl-Timestamp: $TS" -H "X-Vigyl-Signature: sha256=$SIG" --data-raw "$BODY"',
  ];
}

function cleanId(id: string | undefined): string | undefined {
  const trimmed = id?.trim() ?? '';
  return isWebhookId(trimmed) ? trimmed : undefined;
}

function noSuchWebhook(id: string | undefined): number {
  console.error(chalk.red('✗ No webhook with id ' + (id ?? '').trim()));
  console.error(chalk.gray('  See: vigyl webhook list'));
  return 1;
}

export function webhookCreate(name: string | undefined, options: WebhookCommandOptions & { source?: string } = {}): number {
  if (name !== undefined && name.trim() !== '' && !validWebhookName(name)) {
    console.error(chalk.red('✗ A webhook name is 1 to 64 printable characters.'));
    return 1;
  }
  const source = (options.source ?? 'vigyl').trim().toLowerCase();
  if (source !== 'vigyl' && source !== 'github' && source !== 'gitlab') {
    console.error(chalk.red('✗ --source is vigyl, github or gitlab.'));
    return 1;
  }
  const found = withConfig(options);
  if (found === undefined) return 1;
  const { config, store } = found;

  let record;
  try {
    record = store.create(name, source);
  } catch (err) {
    console.error(chalk.red('✗ Could not write the webhook file: ' + (err as Error).message));
    return 1;
  }
  const url = webhookUrl(config, record.id);

  console.log(chalk.green(NL + '✓ Webhook created'));
  console.log('  Name:   ' + chalk.white(record.name));
  console.log('  ID:     ' + chalk.white(record.id));
  console.log('  URL:    ' + chalk.white(url));
  console.log('  Secret: ' + chalk.white(record.secret));
  console.log('');
  console.log(chalk.yellow('  Copy the secret now — it is not shown again.'));
  console.log(chalk.gray('  Anyone holding it can send requests to Vigyl on this machine.'));
  console.log(chalk.gray('  Stored in ' + webhooksPath(config.workspace_root)));
  console.log('');
  if (source === 'github' || source === 'gitlab') {
    // A CI webhook (Month 12): the provider signs it its own way; see docs/CI-HEAL.md.
    console.log(chalk.white('  This webhook takes ' + source + ' CI events for CI heal (ci_heal in vigyl.config.json).'));
    console.log(chalk.gray(source === 'github'
      ? '  In GitHub: Settings > Webhooks > Add webhook. Payload URL: the URL above (over https), content type' + NL +
        '  application/json, Secret: the secret above, events: Workflow runs (and/or Check suites).'
      : '  In GitLab: Settings > Webhooks. URL: the URL above (over https), Secret token: the secret above,' + NL +
        '  trigger: Pipeline events.'));
    console.log(chalk.gray('  Every heal asks for approval. Setup: docs/CI-HEAL.md'));
    console.log('');
    return 0;
  }

  if (!config.webhooks.enabled) {
    console.log(chalk.yellow('  The webhook server is off. Set "webhooks": { "enabled": true } in vigyl.config.json'));
    console.log(chalk.yellow('  (or VIGYL_WEBHOOKS_ENABLED=true in .env) and restart: vigyl stop && vigyl start'));
    console.log('');
  }
  if (isLoopback(config.webhooks.host)) {
    console.log(chalk.gray('  This URL only works on this machine (webhooks.host is ' + config.webhooks.host + ').'));
    console.log(chalk.gray('  For Zapier or another cloud service, expose it over HTTPS: a tunnel (cloudflared,'));
    console.log(chalk.gray('  ngrok, Tailscale Funnel) pointing at this port, or a reverse proxy with TLS (Caddy,'));
    console.log(chalk.gray('  nginx). Give the service the public https URL with the same /webhook/<id> path.'));
    console.log('');
  } else {
    console.log(chalk.gray('  webhooks.host is ' + config.webhooks.host + ': the server is reachable from the network over plain HTTP.'));
    console.log(chalk.gray('  Put it behind TLS (a reverse proxy or a tunnel) before giving the URL to a cloud service.'));
    console.log('');
  }

  console.log(chalk.white('  Every request is signed. Try it with curl:'));
  for (const line of curlExample(url)) console.log('    ' + line);
  console.log('');
  console.log(chalk.gray('  Signature: X-Vigyl-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>,'));
  console.log(chalk.gray('  with X-Vigyl-Timestamp: <unix seconds> within 5 minutes. A signature works once.'));
  console.log('');
  console.log(chalk.white('  Zapier:'));
  console.log(
    chalk.gray(
      '  Add a "Code by Zapier" (JavaScript) step that builds the body, takes the time in seconds and' + NL +
        "  computes the HMAC with crypto.createHmac('sha256', secret).update(ts + '.' + body).digest('hex')," + NL +
        '  then a "Webhooks by Zapier" Custom Request step: POST to the URL, Data = that exact body,' + NL +
        '  headers Content-Type: application/json, X-Vigyl-Timestamp and X-Vigyl-Signature: sha256=<hex>.' + NL +
        '  Use Custom Request, not POST: the POST action re-encodes the data and the signature stops matching.' + NL +
        '  A command still running after 25 s answers 202; its result is in the history (vigyl dashboard).',
    ),
  );
  console.log('');
  console.log(chalk.gray('  Commands that need approval are refused (403) unless you run'));
  console.log(chalk.gray('  vigyl webhook allow-destructive ' + record.id + ' on  and the request says "approved": true.'));
  console.log('');
  return 0;
}

function row(webhook: WebhookSummary): string {
  return (
    '  ' + chalk.white(webhook.id) +
    '  ' + (webhook.enabled ? chalk.green('enabled ') : chalk.yellow('disabled')) +
    '  ' + (webhook.allowDestructive ? chalk.red('destructive allowed') : chalk.gray('approval refused  ')) +
    '  ' + chalk.gray(webhook.createdAt) +
    '  ' + webhook.name +
    (webhook.source === undefined || webhook.source === 'vigyl' ? '' : chalk.cyan('  [' + webhook.source + ' CI]'))
  );
}

export function webhookList(options: WebhookCommandOptions = {}): number {
  const found = withConfig(options);
  if (found === undefined) return 1;
  const webhooks = found.store.list();
  if (webhooks.length === 0) {
    console.log(chalk.gray('No webhooks.'));
    console.log(chalk.gray('  Run: vigyl webhook create "zapier"'));
    return 0;
  }
  console.log(chalk.white(webhooks.length + ' webhook(s)') + chalk.gray(found.config.webhooks.enabled ? '' : ' (webhook server is off: webhooks.enabled)'));
  console.log(chalk.gray('  ' + webhooksPath(found.config.workspace_root)));
  console.log('');
  // Secrets are never printed here: list() does not return them.
  for (const webhook of webhooks) console.log(row(webhook));
  console.log('');
  return 0;
}

export function webhookDelete(id: string, options: WebhookCommandOptions = {}): number {
  const clean = cleanId(id);
  if (clean === undefined) return noSuchWebhook(id);
  const found = withConfig(options);
  if (found === undefined) return 1;
  let removed: boolean;
  try {
    removed = found.store.delete(clean);
  } catch (err) {
    console.error(chalk.red('✗ Could not write the webhook file: ' + (err as Error).message));
    return 1;
  }
  if (!removed) return noSuchWebhook(clean);
  console.log(chalk.green('✓ Deleted webhook ' + clean + '. Requests to it are refused from now on.'));
  return 0;
}

function setFlag(
  id: string,
  options: WebhookCommandOptions,
  change: (store: WebhookStore, id: string) => WebhookSummary | undefined,
): WebhookSummary | undefined | null {
  const clean = cleanId(id);
  if (clean === undefined) {
    noSuchWebhook(id);
    return null;
  }
  const found = withConfig(options);
  if (found === undefined) return null;
  try {
    const updated = change(found.store, clean);
    if (updated === undefined) noSuchWebhook(clean);
    return updated ?? null;
  } catch (err) {
    console.error(chalk.red('✗ Could not write the webhook file: ' + (err as Error).message));
    return null;
  }
}

export function webhookEnable(id: string, options: WebhookCommandOptions = {}): number {
  const updated = setFlag(id, options, (store, clean) => store.setEnabled(clean, true));
  if (!updated) return 1;
  console.log(chalk.green('✓ Webhook ' + updated.id + ' enabled.'));
  return 0;
}

export function webhookDisable(id: string, options: WebhookCommandOptions = {}): number {
  const updated = setFlag(id, options, (store, clean) => store.setEnabled(clean, false));
  if (!updated) return 1;
  console.log(chalk.green('✓ Webhook ' + updated.id + ' disabled. Requests to it are refused until you enable it.'));
  return 0;
}

export function webhookAllowDestructive(id: string, value: string, options: WebhookCommandOptions = {}): number {
  const setting = value?.trim().toLowerCase();
  if (setting !== 'on' && setting !== 'off') {
    console.error(chalk.red('✗ Say on or off: vigyl webhook allow-destructive <id> on|off'));
    return 1;
  }
  const allow = setting === 'on';
  const updated = setFlag(id, options, (store, clean) => store.setAllowDestructive(clean, allow));
  if (!updated) return 1;
  if (allow) {
    console.log(chalk.yellow('✓ Webhook ' + updated.id + ': commands that need approval now run when the request says "approved": true.'));
    console.log(chalk.red('  Warning: anyone holding this secret can then run destructive commands without your approval.'));
    console.log(chalk.gray('  Turn it off again with: vigyl webhook allow-destructive ' + updated.id + ' off'));
  } else {
    console.log(chalk.green('✓ Webhook ' + updated.id + ': commands that need approval are refused (403).'));
  }
  return 0;
}
