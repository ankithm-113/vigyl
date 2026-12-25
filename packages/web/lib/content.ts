export const REPO_URL = 'https://github.com/ankithm-113/vigyl';
export const NPM_URL = 'https://www.npmjs.com/package/@vigylx/cli';
export const VERSION = '2.0.2';

export interface Link {
  label: string;
  href: string;
}

/** Display names for the plan ids the billing server returns. */
export const PLAN_NAMES = { pro: 'Pro', team: 'Team', enterprise: 'Enterprise' } as const;

export const INTEGRATIONS = [
  'GitHub',
  'Firebase',
  'Postgres',
  'Vercel',
  'Railway',
  'Supabase',
  'AWS CloudWatch',
  'Datadog',
  'PagerDuty',
] as const;

const link = (label: string, href: string): Link => ({ label, href });
const enterpriseLink = link(PLAN_NAMES.enterprise, '/enterprise');
const enterprisePrice = {
  price: '$499', period: ' / month', annualPrice: '$3,990 / year',
  action: link('Buy Enterprise →', '/checkout?plan=enterprise'),
};
const product = [link('How it works', '/works'), link('Security', '/security'), link('Pricing', '/pricing'), enterpriseLink];
const resources = [link('Docs', '/docs'), link('About', '/about'), link('Blog', '/blog')];
const access = link('Early access', '/pricing#waitlist');
const licence = link('Check a licence key', '/activate');
const purchase = link('Buy Pro, Team or Enterprise', '/checkout');
const privacy = link('Privacy', '/privacy');
const terms = link('Terms', '/terms');
const network = 'The app connection has no TLS yet. Use a trusted network or a VPN.';
const provider = 'The daemon calls your configured model provider, OpenAI (gpt-4o-mini by default) or Anthropic.';
const example = [
  'you    ▸ run the build',
  'vigyl  ▸ ▶ Running (attempt 1/4): npm run build',
  '       ▸ ✗ Failed (exit 1) — build_error: src/app.ts(12,5): error TS2304',
  '       ▸ 🔧 Asking the model for a fix...',
  '       ▸ ✍ Patched src/app.ts: added the missing import',
  '       ▸ ▶ Running (attempt 2/4): npm run build',
  '       ▸ ✅ Done — succeeded on attempt 2 after self-healing.',
];
const shared = ['All four agents', 'Self-healing loop'];
const unlimited = [...shared, 'Nine integrations', 'Unlimited commands', 'Local dashboard', 'Slack integration'];

export interface Item {
  title: string;
  body: string;
  link?: Link;
  date?: string;
}
const item = (title: string, body: string, link?: Link): Item => ({ title, body, link });
const post = (date: string, title: string, body: string): Item => ({ date, title, body });
const intro = (label: string, heading: string[], description: string) => ({ label, heading, description });

/** A link to a page under docs/ in the repository on GitHub. */
export const DOCS_BLOB = REPO_URL + '/blob/main/docs/';
const doc = (label: string, file: string): Link => link(label, DOCS_BLOB + file);

export interface MatrixRow {
  name: string;
  /** One value for every plan, or four: Free, Pro, Team, Enterprise. */
  values: string[];
}
const every = (name: string): MatrixRow => ({ name, values: ['Every plan'] });
const byPlan = (name: string, free: string, pro: string, team: string, enterprise: string): MatrixRow =>
  ({ name, values: [free, pro, team, enterprise] });
const fakes = 'Integrations added since v1.1 are built and tested against faithful fakes. None has run against a real account yet.';

// Only command limits, seats (and so invites), SAML and the Team usage page
// are checked against the plan in the daemon. Every other row is every plan.
const matrix = {
  heading: 'Compare plans',
  note: 'The daemon checks your plan for command limits, seats, SAML sign-in and the Team usage page. Everything else runs on every plan, Free included.',
  fakes,
  safety: 'On every plan a person approves every change, and destructive actions are approved only in the Vigyl app, with your fingerprint or face.',
  columns: ['Free', 'Pro', 'Team', PLAN_NAMES.enterprise], allPlans: 'All plans', feature: 'Capability',
  groups: [
    {
      title: 'Usage and seats',
      rows: [
        byPlan('Commands', '100 a month', 'Unlimited', 'Unlimited', 'Unlimited'),
        byPlan('Seats', '1', '1 by default', '10 by default', 'Unlimited'),
        byPlan('Team invites', 'No', 'No', 'Yes', 'Yes'),
        byPlan('SAML sign-in', 'No', 'No', 'No', 'Yes'),
        byPlan('Team usage page', 'No', 'No', 'No', 'Yes'),
        byPlan('Priority email support', 'No', 'No', 'No', 'Yes'),
      ],
    },
    {
      title: 'Integrations',
      rows: [
        every('The nine original integrations, from GitHub to PagerDuty'),
        every('Kubernetes, ArgoCD, Docker, Helm, Terraform and Pulumi'),
        every('CI servers, more clouds, Prometheus, Grafana and error trackers'),
        every('Ticketing and incident tools: Jira, Linear, Opsgenie, incident.io, ServiceNow'),
        every('Databases, feature flags, vector databases, inference servers and AI gateways'),
      ],
    },
    {
      title: 'Incident intelligence',
      rows: [
        every('Read-only investigation with competing hypotheses'),
        every('Incident memory: have we seen this before?'),
        every('Runbooks, service catalog and triage'),
        every('Incident timeline and postmortem drafts'),
        every('Status page, built as static files you host'),
        every('Red CI pipeline: proposed fix as a pull request'),
      ],
    },
    {
      title: 'Channels',
      rows: [
        every('Telegram and Slack'),
        every('Discord, Microsoft Teams and WhatsApp'),
        every('Email-to-command (off by default, needs a public inbound address)'),
        every('Destructive approvals in the Vigyl app only'),
      ],
    },
    {
      title: 'Security and cost',
      rows: [
        every('Vulnerability scans and a secrets check before deploys'),
        every('Cloud cost report and spike explanations'),
        every('Idle-resource reaper, after a dry run and your approval'),
        every('Backup verification and certificate expiry warnings'),
        every('Policy-as-code and just-in-time access'),
        every('Evidence export for audits (records, not certification)'),
      ],
    },
    {
      title: 'Platform',
      rows: [
        every('Scheduler and workflows (never a destructive action)'),
        every('Your own and local models'),
        every('Team analytics and session recordings'),
        every('REST API, plugins and custom agents'),
        byPlan('MSP mode and client branding', 'Separate MSP plan', 'Separate MSP plan', 'Separate MSP plan', 'Separate MSP plan'),
      ],
    },
    {
      title: 'Agent era (v1.9 and v2.0)',
      rows: [
        every('MCP for other tools and agent-to-agent tasks (off by default)'),
        every('Agent identities, scoped tokens, passports and step-up'),
        every('Autonomy levels per service (destructive always asks)'),
        every('Sandboxed fixes, durable runs, undo and task limits'),
        every('Memory, knowledge base and infrastructure graphs'),
        every('Local traces and the red team against Vigyl’s own gates'),
        every('Governance records: reasoning trail, data residency, approved models'),
      ],
    },
  ],
};

const addons = {
  heading: 'Add-ons', status: 'Coming soon',
  note: 'Nothing for these is hosted yet, so none of them can be bought today. Prices will be on this page when they can.',
  list: [
    item('Managed Relay', 'Reach your daemon from any network through a hosted, end-to-end encrypted relay instead of your own LAN or VPN.'),
    item('Status page custom domain', 'Serve the status page Vigyl builds on your own domain. Today you build it as static files and host it yourself.'),
    item('Extra audit retention', 'Keep audit records for longer, off the server. Today audit.retention_days sets local retention on every plan.'),
  ],
};

export interface Capability {
  id: string;
  title: string;
  body: string;
  docs: Link[];
}
const capability = (id: string, title: string, body: string, ...docs: Link[]): Capability => ({ id, title, body, docs });
const release = (slug: string, version: string, theme: string, summary: string, capabilities: Capability[]) =>
  ({ slug, version, title: 'Version ' + version, theme, summary, capabilities });

/** What each release since v1.0.0 added, grouped as in its release notes. */
export const RELEASES = [
  release('v2-0', '2.0', 'The agentic era, with a person still in charge',
    'Autonomy levels let an admin choose, per service, which plain writes may run without asking. They start at L1 (ask, as before), and destructive actions ask at every level. ' + fakes,
    [
      capability('identity', 'Who the agent is, and what it may do',
        'Agent identities, short-lived scoped tokens, permission passports that can only restrict, step-up authentication on top of approval and an inventory of every non-human identity.',
        doc('Identity', 'AGENT-IDENTITY.md'), doc('Tokens', 'TOKENS.md'), doc('Passports', 'PASSPORTS.md'), doc('Step-up', 'STEP-UP.md'), doc('NHI', 'NHI.md')),
      capability('observe', 'Watching and testing the agents',
        'OpenTelemetry GenAI traces, local traces, LLM usage, claim checks, model routing, scenario tests and a red team that attacks Vigyl’s own gates.',
        doc('OTel status', 'OTEL-STATUS.md'), doc('Red team', 'RED-TEAM.md')),
      capability('memory', 'Memory and knowledge',
        'Layered memory, context compaction that never cuts the error line, a knowledge base over your docs, repository and infrastructure graphs, and prompt caching.',
        doc('Memory', 'MEMORY.md'), doc('Compaction', 'COMPACTION.md'), doc('Knowledge', 'KNOWLEDGE.md'), doc('Repo graph', 'REPO-GRAPH.md'), doc('Infra graph', 'INFRA-GRAPH.md'), doc('Prompt caching', 'PROMPT-CACHING.md')),
      capability('execution', 'Safe execution',
        'Fixes tested in a sandbox before they are written, clone-and-test, durable runs that survive a restart, checkpoints and undo, a guardrail layer and task limits on tokens, time and money.',
        doc('Sandbox', 'SANDBOX.md'), doc('Clone test', 'CLONE-TEST.md'), doc('Durable runs', 'DURABLE-RUNS.md'), doc('Undo', 'UNDO.md'), doc('Guardrails', 'GUARDRAILS.md'), doc('Limits', 'LIMITS.md')),
      capability('interact', 'New ways to interact',
        'A hands-free voice agent that can never approve, computer-use and browser agent scaffolds (off by default, recorded, every submit approved), screenshot diagnosis, generated dashboards from a closed set of panels, glanceable surfaces and one inbox for everything agents need from you.',
        doc('Voice agent', 'VOICE-AGENT.md'), doc('Computer use', 'COMPUTER-USE.md'), doc('Browser agent', 'BROWSER-AGENT.md'), doc('Images', 'IMAGES.md'), doc('Panels', 'PANELS.md'), doc('Glanceable', 'GLANCEABLE.md'), doc('Inbox', 'INBOX.md')),
      capability('autonomy', 'Graduated autonomy',
        'Autonomy levels L0 to L4 per service and action, earned trust that only proposes raises, background investigators, predictions from past incidents, change risk scoring and chaos game days for staging.',
        doc('Autonomy', 'AUTONOMY.md'), doc('Earned trust', 'EARNED-TRUST.md'), doc('Investigators', 'INVESTIGATORS.md'), doc('Predictions', 'PREDICTIONS.md'), doc('Change risk', 'CHANGE-RISK.md'), doc('Game days', 'GAMEDAY.md')),
      capability('local-models', 'Local and open models',
        'Any OpenAI-compatible server (Ollama, llama.cpp, vLLM, LM Studio), on-device alert triage in the app, cost-aware routing that never sends a decision to the cheap model, and edge inference on small boards.',
        doc('Local models', 'LOCAL-MODELS.md'), doc('Edge', 'EDGE.md'), doc('Ops model', 'OPS-MODEL.md')),
      capability('economy', 'The agent economy',
        'Agent purchases (off by default, every purchase approved in the app), usage metering, pay-per-call read-only API products, an agent marketplace and savings-share pricing on verified savings only.',
        doc('Purchases', 'AGENT-PURCHASES.md'), doc('Metering', 'USAGE-METERING.md'), doc('Pay per call', 'PAY-PER-CALL.md'), doc('Marketplace', 'AGENT-MARKETPLACE.md'), doc('Savings share', 'SAVINGS-SHARE.md')),
      capability('ai-apps', 'Operating AI applications',
        'LLM app monitoring and MCP servers for vector databases, inference servers and AI gateways. Model rollouts never promote on their own.',
        doc('LLM apps', 'LLM-APP-MONITORING.md'), doc('Vector databases', 'VECTOR-DB.md'), doc('Inference servers', 'INFERENCE-SERVERS.md'), doc('Model rollouts', 'MODEL-ROLLOUT.md'), doc('AI gateway', 'AI-GATEWAY.md')),
      capability('governance', 'Governance',
        'An evidence export that verifies the audit chain, a reasoning trail per action, and data residency and an approved-model list, both enforced before anything is sent. These are records, not a compliance certification or legal advice.',
        doc('Governance', 'AI-GOVERNANCE.md'), doc('Reasoning trail', 'REASONING-TRAIL.md'), doc('Data residency', 'DATA-RESIDENCY.md'), doc('Approved models', 'APPROVED-MODELS.md')),
    ]),
  release('v1-9', '1.9', 'Smarter, safer, and part of the agent world',
    'Nothing new can approve on its own: read-only work runs, and every write and destructive action waits for a person. ' + fakes,
    [
      capability('mobile', 'Mobile',
        'An offline queue (commands only, never approvals), read-only assistant shortcuts, a lock-screen status, approval notifications that show the exact command, a low-bandwidth mode and an incident mode.',
        doc('Mobile', 'MOBILE.md')),
      capability('workflow', 'Developer workflow',
        'Preview environments, feature flags, deploy freezes, canary and blue-green help that never promotes on its own, and dependency upgrades that open a pull request only when tests pass.',
        doc('Previews', 'PREVIEWS.md'), doc('Feature flags', 'FEATURE-FLAGS.md'), doc('Deploy freezes', 'DEPLOY-FREEZE.md'), doc('Canary', 'CANARY.md'), doc('Dependencies', 'DEPENDENCIES.md')),
      capability('security', 'Security and trust',
        'A login watcher, auto-ban that can never lock you out (off by default), port, firewall and config drift alerts, a safe mode for juniors and a prompt-injection shield that can only add an approval.',
        doc('Login watch', 'LOGIN-WATCH.md'), doc('Auto-ban', 'AUTO-BAN.md'), doc('Drift', 'DRIFT.md'), doc('Safe mode', 'SAFE-MODE.md'), doc('Injection shield', 'INJECTION-SHIELD.md')),
      capability('ecosystem', 'Platform and ecosystem',
        'Plugins run only with an approved permission manifest. Also one-click templates, a community runbook hub, shell integration, a browser extension and status badges.',
        doc('Plugin permissions', 'PLUGIN-PERMISSIONS.md'), doc('Templates', 'TEMPLATES.md'), doc('Runbook hub', 'RUNBOOK-HUB.md'), doc('Shell', 'SHELL.md'), doc('Browser extension', 'BROWSER-EXTENSION.md'), doc('Badges', 'BADGES.md')),
      capability('business', 'Business',
        'Credit packs, a student and open-source licence, affiliates, an expert marketplace scaffold, monthly LLM spend caps and an MSP client health board. No code moves money; payouts stay manual.',
        doc('Credits', 'CREDITS.md'), doc('Student and OSS', 'STUDENT-OSS.md'), doc('Affiliates', 'AFFILIATES.md'), doc('Experts', 'EXPERTS.md'), doc('LLM budget', 'LLM-BUDGET.md')),
      capability('fleet', 'New territories',
        'Raspberry Pi fleets, a home lab (Proxmox, TrueNAS, Home Assistant, Pi-hole), game servers, WordPress and Shopify care, mobile app releases and CDNs.',
        doc('Fleet', 'FLEET.md')),
      capability('mcp', 'MCP, today’s spec',
        'Protocol negotiation, progress for long tools, MCP Apps in a locked-down sandbox, remote MCP servers over HTTPS with OAuth, per-role server access, vigyl-mcp-self for using Vigyl from other tools (it can never approve) and a local MCP gateway.',
        doc('Spec status', 'MCP-SPEC-STATUS.md'), doc('Remote MCP', 'REMOTE-MCP.md'), doc('MCP self', 'MCP-SELF.md'), doc('MCP gateway', 'MCP-GATEWAY.md')),
      capability('a2a', 'Agent-to-agent',
        'Vigyl can take tasks from other agents (off by default, a remote agent can never approve), reads a repository’s AGENTS.md as guidance that cannot weaken its safety, exports Agent Skills, hands evidence to coding agents and keeps delegation contracts.',
        doc('A2A', 'A2A.md'), doc('AGENTS.md', 'AGENTS-MD.md'), doc('Skills', 'SKILLS.md'), doc('Hand-off', 'HANDOFF.md'), doc('Delegation', 'DELEGATION.md')),
    ]),
  release('v1-6', '1.6', 'Reach me anywhere, keep it safe, build on it',
    'No chat app approves a destructive action any more: chats show Deny only, and the Vigyl app approves with your fingerprint or face. ' + fakes,
    [
      capability('approvals', 'Destructive approvals move to the app',
        'Telegram, Slack and the other chat channels can approve writes. A destructive request goes to the Vigyl app. One setting, channels.chat_destructive_approval, turns chat approval back on.',
        doc('Approvals', 'APPROVALS.md')),
      capability('channels', 'Channels',
        'Discord and Microsoft Teams through one channel layer, WhatsApp with signed webhooks, email-to-command that opens an incident, and in the Android app push-to-talk input, Wear OS approvals and a home-screen widget.',
        doc('Discord', 'DISCORD.md'), doc('Teams', 'TEAMS.md'), doc('WhatsApp', 'WHATSAPP.md'), doc('Email intake', 'EMAIL-INTAKE.md'), doc('Voice input', 'VOICE.md'), doc('Widgets and watch', 'ANDROID-WIDGETS-WEAR.md')),
      capability('security-cost', 'Security, cost and audit evidence',
        'Vulnerability scans and a secrets check before deploys, certificate and backup checks, cloud cost and spike explanations, an idle-resource reaper that deletes only after approval, secrets from vaults, policy-as-code that can only add restrictions, just-in-time access and an evidence export (evidence, not certification).',
        doc('Scans', 'SECURITY-SCANS.md'), doc('Certificates', 'CERT-WATCH.md'), doc('Backups', 'BACKUP-VERIFY.md'), doc('Cost', 'COST.md'), doc('Reaper', 'REAPER.md'), doc('Vaults', 'VAULTS.md'), doc('Policy', 'POLICY.md'), doc('Access grants', 'JIT-ACCESS.md'), doc('Evidence export', 'COMPLIANCE-EXPORT.md')),
      capability('platform', 'Platform',
        'A natural-language scheduler and workflows that can never run a destructive action, your own and local models, an OpenAPI-to-MCP generator, session recordings, team analytics, MSP mode, paid plugins, a GitHub Action and a VS Code extension.',
        doc('Schedules', 'SCHEDULES.md'), doc('Workflows', 'WORKFLOWS.md'), doc('Models', 'MODELS.md'), doc('MCP generator', 'MCP-GENERATE.md'), doc('Recordings', 'RECORDINGS.md'), doc('Analytics', 'ANALYTICS.md'), doc('MSP', 'MSP.md'), doc('Marketplace', 'MARKETPLACE.md'), doc('GitHub Action', 'GITHUB-ACTION.md'), doc('VS Code', 'VSCODE.md')),
      capability('agents', 'Smarter agents',
        'Per-server memory you can see and delete, a confidence score that can only add an approval, dry run and explain, and an independent second check before any destructive action that can block it but never approve it.',
        doc('Memory', 'MEMORY.md'), doc('Dry run and explain', 'DRY-RUN.md'), doc('Second opinion', 'SECOND-OPINION.md')),
      capability('health', 'Built-in server health',
        'A health snapshot, plain-language log search, a port explorer, a service map and capacity forecasts, with no extra tools.',
        doc('Built-in health', 'BUILT-IN-HEALTH.md')),
      capability('data', 'Data safety',
        'A SQL console that is read-only by default, a migration guard, more databases and masking of emails, cards and tokens before anything reaches the model.',
        doc('SQL console', 'SQL-CONSOLE.md'), doc('Migrations', 'MIGRATION-GUARD.md'), doc('Databases', 'DATABASES.md'), doc('Masking', 'DATA-MASKING.md')),
      capability('team', 'Team process',
        'Shift handovers, war rooms, two-person approvals for the riskiest actions, blameless scorecards, customer-impact estimates and SLOs with error budgets.',
        doc('Two-person', 'TWO-PERSON.md'), doc('Handover', 'HANDOVER.md'), doc('War room', 'WAR-ROOM.md'), doc('Scorecards', 'SCORECARDS.md'), doc('Impact', 'IMPACT.md'), doc('SLOs', 'SLO.md')),
    ]),
  release('v1-3', '1.3', 'Vigyl investigates, you decide',
    'Investigation can only read, and that is enforced in code, not in the prompt. ' + fakes,
    [
      capability('ci-heal', 'Red CI, proposed fix',
        'When a GitHub or GitLab pipeline fails, Vigyl reads the failing log and proposes a retry or a patch. After your approval it opens a pull request from a new branch. It never pushes to the default branch and never merges. Off by default.',
        doc('CI heal', 'CI-HEAL.md')),
      capability('investigate', 'Investigation',
        'Gathers alerts, health, logs and recent changes, asks the model for competing hypotheses and tests each with read-only checks. A write or destructive tool the model asks for is refused and recorded.',
        doc('Investigate', 'INVESTIGATE.md')),
      capability('runbooks', 'Runbooks, service catalog and triage',
        'Markdown runbooks whose steps are tagged read, write or destructive. A tag can never lower a step’s real risk; read steps run and every other step asks.',
        doc('Runbooks', 'RUNBOOKS.md'), doc('Catalog', 'CATALOG.md')),
      capability('incidents', 'Incidents',
        'Incidents with a merged timeline, postmortem drafts that leave lessons learned to the people who were there, a search of past incidents and a static status page you host yourself.',
        doc('Incidents', 'INCIDENTS.md'), doc('Status page', 'STATUS-PAGE.md')),
      capability('ticketing', 'Ticketing and incident tools',
        'Jira, Linear, Opsgenie, incident.io and ServiceNow. Creating or updating tickets asks; closing an alert or resolving an incident is destructive.',
        doc('Jira', 'integrations/JIRA.md'), doc('Linear', 'integrations/LINEAR.md'), doc('Opsgenie', 'integrations/OPSGENIE.md'), doc('incident.io', 'integrations/INCIDENTIO.md'), doc('ServiceNow', 'integrations/SERVICENOW.md')),
    ]),
  release('v1-1', '1.1', 'Kubernetes, containers and more of your stack',
    'Every tool now declares a risk: read tools run on their own, and every write and destructive tool waits for approval. ' + fakes,
    [
      capability('risk', 'Every tool declares its risk',
        'Each tool on every Vigyl MCP server is tagged read, write or destructive, and the tag sets what the approval gate sees. A server cannot start with an untagged tool.',
        doc('MCP architecture', 'MCP-ARCHITECTURE.md')),
      capability('kubernetes', 'Kubernetes and containers',
        'Kubernetes through your own kubectl, self-heal playbooks that never run a destructive tool, deploy watch that proposes a rollback but never rolls back on its own, ArgoCD, and Docker, Helm, Terraform and Pulumi that only apply the exact preview you were shown.',
        doc('Kubernetes', 'KUBERNETES.md'), doc('Self-heal playbooks', 'KUBERNETES-SELF-HEAL.md'), doc('Deploy watch', 'DEPLOY-WATCH.md'), doc('ArgoCD', 'ARGOCD.md'), doc('Docker', 'MCP-DOCKER.md'), doc('Helm', 'MCP-HELM.md'), doc('Terraform', 'MCP-TERRAFORM.md'), doc('Pulumi', 'MCP-PULUMI.md')),
      capability('observability', 'Prometheus and Grafana',
        'PromQL, alerts, dashboards and Loki logs. Annotations ask; a silence is destructive.',
        doc('Prometheus', 'PROMETHEUS.md'), doc('Grafana', 'GRAFANA.md')),
      capability('ci-clouds', 'CI servers and more clouds',
        'GitLab, Jenkins, CircleCI and Azure DevOps pipelines, GCP and Azure, and Cloudflare, DigitalOcean, Hetzner, Sentry, New Relic and Better Stack. Retries, builds and comments ask.',
        doc('GitLab', 'MCP-GITLAB.md'), doc('Jenkins', 'MCP-JENKINS.md'), doc('CircleCI', 'MCP-CIRCLECI.md'), doc('Azure DevOps', 'MCP-AZURE-DEVOPS.md'), doc('GCP', 'GCP.md'), doc('Azure', 'AZURE.md'),
        doc('Cloudflare', 'integrations/CLOUDFLARE.md'), doc('DigitalOcean', 'integrations/DIGITALOCEAN.md'), doc('Hetzner', 'integrations/HETZNER.md'), doc('Sentry', 'integrations/SENTRY.md'), doc('New Relic', 'integrations/NEWRELIC.md'), doc('Better Stack', 'integrations/BETTERSTACK.md')),
    ]),
];

const agents = [
  {
    name: 'Supervisor', role: 'Plans the work.',
    body: 'Turns your request into one shell command with the help of your model.',
    detail: 'When a build fails on a code error, the Supervisor asks the model for a patch.',
  },
  {
    name: 'Machine Peer', role: 'Runs on your server.',
    body: 'Runs builds in a real terminal inside your project directory.',
    detail: 'It streams the output to your phone and runs the command again after a patch.',
  },
  {
    name: 'Monitor', role: 'Watches the build.',
    body: 'Reads terminal output as it arrives and flags a failed command the moment it exits.',
    detail: 'It uses fast rules to classify the failure and find the file and line involved.',
  },
  {
    name: 'MCP Guy', role: 'Connects your tools.',
    body: 'Brings Firebase, GitHub and AWS CloudWatch together through one JSON-RPC interface.',
    detail: 'The connector lists available tools across Model Context Protocol servers and sends each request to the right service.',
  },
];
const protections = [
  item('Cryptographic auth', 'Your phone signs requests with a device secret. The daemon verifies the HMAC before running a command.'),
  item('Path sandboxing', 'Vigyl resolves file paths and checks them against your workspace. It rejects patches outside that directory.'),
  item('Non-root execution', 'Shells inherit the daemon’s privileges. Run it under a dedicated account without administrator access.'),
  item('Biometric approval', 'Flagged commands wait for your fingerprint or Face ID in the app. Your approval rules run alongside the model’s checks.'),
];

const steps = [
  {
    tab: 'Build', title: 'Send a command from your phone', route: 'You → Supervisor',
    body: 'Ask Vigyl X to run the build on staging. The Supervisor turns the request into a command and the Machine Peer starts the build.',
    screen: ['Run the build', '▶ Running (attempt 1/4):', 'npm run build'],
  },
  {
    tab: 'Detect', title: 'Catch the failure', route: 'Monitor → Failure report',
    body: 'The Monitor watches the terminal stream. When the build exits with code 1, it extracts the error and the lines around it.',
    screen: ['Build failed · exit 1', 'src/app.ts(12,5)', 'error TS2304'],
  },
  {
    tab: 'Classify', title: 'Identify the cause', route: 'Monitor · Local rules',
    body: 'Vigyl’s fast rules classify the failure. A code error can go back for a patch. A missing dependency or a network problem comes back to you.',
    screen: ['Build error', 'src/app.ts · line 12', 'Missing import'],
  },
  {
    tab: 'Patch', title: 'Apply a targeted fix', route: 'Supervisor → Machine Peer',
    body: 'The Supervisor sends the error and relevant source files to your model. Vigyl checks the patch path, backs up the file and applies the fix.',
    screen: ['src/app.ts   +1', '✍ Patched src/app.ts:', 'added the missing import'],
  },
  {
    tab: 'Verify', title: 'Check the second build', route: 'Monitor → Phone',
    body: 'The Monitor checks the new exit code. Follow the retry on your phone and see whether the build passed.',
    screen: ['✓ Build successful · exit 0', 'Done — succeeded on attempt 2', 'after self-healing.'],
  },
];

export const content = {
  meta: {
    title: 'Vigyl X — Your infrastructure, in your pocket.',
    description: 'Vigyl X brings natural language commands, autonomous agents, and self-healing systems to your phone.',
  },
  nav: { logo: 'Vigyl X', label: 'Main navigation', menu: 'Menu', resourcesLabel: 'Resources', product, resources, access },
  hero: {
    heading: ['Your infrastructure,', 'in your pocket.'],
    primary: link('Get early access', access.href), secondary: product[0]!,
    pause: 'Pause animation', play: 'Play animation',
    tools: ['GitHub', 'Firebase', 'AWS', 'Node.js', 'Postgres', 'MCP'],
  },
  agents: {
    heading: 'Four agents. One command center', highlight: 'in your pocket.',
    intro: 'When production breaks away from your desk, skip the mobile SSH keyboard and the maze of dashboards. Tell Vigyl X what you need in plain language.',
    list: agents,
    integrations: {
      heading: 'Cloud integrations', list: INTEGRATIONS,
      descriptions: [
        'Check pull requests, inspect CI runs and trigger workflows.',
        'Query Firestore and check authentication user counts.',
        'Check database health, inspect the schema and run queries.',
        'List projects, check deployments and redeploy a build.',
        'Inspect services and deployments across projects.',
        'Check project health, functions and storage buckets.',
        'Review alarms, metrics and log groups.',
        'Query metrics and list monitors. Live account testing is pending.',
        'Check incidents and see who’s on call. Live account testing is pending.',
      ],
    },
  },
  howItWorks: {
    label: 'Self-healing loop', heading: 'Your build fails at 2 AM. Here’s how Vigyl X gets it running again.',
    intro: 'Fast rules classify failures on your server. Your model turns requests into commands and proposes fixes for code errors.',
    nav: 'Self-healing steps', exampleLabel: 'Example', steps, example,
  },
  security: {
    intro: intro('Security model', ['You stay in control.', 'Always.'], 'Vigyl X’s triple lock covers command authentication, filesystem access and process privileges.'),
    heading: 'You stay in control, even when agents work on their own.',
    summary: 'Three layers restrict what agents can do. Your project policy decides when Vigyl X needs your approval.',
    link: link('Explore security →', '/security'), protections, lock: 'The triple lock',
    tree: [
      'Filesystem boundary · patch example', '', '/', '├── etc/                     outside workspace',
      '├── usr/                     outside workspace', '├── home/user/               outside workspace',
      '└── workspace/target-app/', '    ├── src/', '    │   └── app.ts           existing file', '    └── build/',
    ],
    threats: 'Threat model',
    risks: ['Unauthorized commands', 'Path traversal', 'Privilege escalation', 'Accidental production changes'],
    network,
  },
  home: {
    problems: 'When you step away from your desk',
    pain: [
      item('SSH on mobile', 'Typing a complex command on a six-inch keyboard leaves little room for error.'),
      item('Noisy logs', 'Progress bars and raw terminal output can bury the one line that explains why a build failed.'),
      item('Disconnected clouds', 'Firebase, AWS and GitHub each have their own dashboard. An incident can span all three.'),
    ],
    why: 'Why now?',
    reasons: [
      item('MCP', 'A shared interface reduces the work of connecting cloud tools.'),
      item('Local classification', 'Vigyl’s own rules classify failures on the host. The optional local model package is off by default.'),
      item('Autonomous operations', 'Agents can retry a staging build while you retain approval over changes to production.'),
    ],
    roadmap: 'Three phases. Six months to beta.',
    phases: [
      item('Months 1–2 · Core & security', ['Host daemon in Node.js', 'WebSocket and device secrets', 'node-pty terminal engine', 'Filesystem sandboxing'].join(String.fromCharCode(10))),
      item('Months 3–4 · Agents & MCP', ['Four agents', 'Self-healing loop', 'MCP and JSON-RPC routing', 'Local classification rules'].join(String.fromCharCode(10))),
      item('Months 5–6 · Mobile beta', ['React Native dashboard', 'Biometric approval gates', 'Command history', 'Android from source, iPhone via Expo Go'].join(String.fromCharCode(10))),
    ],
  },
  works: {
    intro: intro('How it works', ['Four agents.', 'One mission.'], 'Each agent has a focused role, from understanding your command to checking the final result.'),
    team: 'Meet the team inside your infrastructure.', loop: 'The self-healing loop',
    approvals: 'When does Vigyl X ask for approval?',
    modes: [
      item('Autonomous mode', 'Read logs and files, run staging builds, check resources and list MCP tools when your policy allows it.'),
      item('Biometric approval', 'The app asks for your fingerprint or Face ID for destructive commands and keyword matches. MCP writes also need approval. Adjust the policy per project.'),
    ],
  },
  enterprise: {
    intro: intro(PLAN_NAMES.enterprise, ['Vigyl for teams that run their own servers'],
      'Enterprise adds SAML sign-in, unlimited seats and priority email support.'),
    pricing: { ...enterprisePrice, seats: 'Unlimited seats', saving: 'Save $1,998 a year' },
    features: [
      item('SAML sign-in', 'Each person signs in to the dashboard, terminal and desktop app with Okta, Google Workspace or Microsoft Entra ID and has their own history and approvals.'),
      item('Unlimited seats', 'Use team invites to add as many teammates as you need.'),
      item('On-call rotation', 'Approval requests from team devices also go to whoever is on call. Available on every plan.'),
      item('PagerDuty escalation', 'Vigyl can open a PagerDuty incident when self-heal gives up. Available on every plan.'),
      item('Signed webhooks', 'Send signed requests to Vigyl from Zapier, n8n or Make. Available on every plan.'),
      item('Priority email support', 'Your team gets priority when you contact support by email.'),
    ],
    runtime: item('How it runs', 'Vigyl runs on your own servers. Destructive commands always require approval.'),
    contact: {
      title: 'Talk to us', name: 'Name', email: 'Work email', company: 'Company', size: 'Team size',
      choose: 'Select team size', sizes: ['1-10', '11-50', '51-200', '200+'], message: 'Message (optional)',
      submit: 'Send message', success: 'Thanks, we’ve received your message.',
      error: 'Could not send your message. Please try again.',
    },
  },
  plans: {
    intro: intro('Pricing', ['Simple pricing.', 'No surprises.'], 'Start free. Scale when you need it.'),
    list: [
      { name: 'Free', price: '$0', summary: 'Forever free. No credit card.', features: [...shared, '1 device seat', 'Nine integrations', '100 commands a month'], action: link('Join waitlist →', '#waitlist') },
      { name: 'Pro', price: '$49', summary: 'Per month', features: unlimited, action: link('Buy Pro →', '/checkout?plan=pro') },
      { name: 'Team', price: '$149', summary: 'Per team per month, 10 seats by default', features: [...unlimited, 'Team invites'], action: link('Buy Team →', '/checkout?plan=team') },
      {
        name: PLAN_NAMES.enterprise, price: enterprisePrice.price, period: enterprisePrice.period,
        annualPrice: enterprisePrice.annualPrice, action: enterprisePrice.action,
        summary: 'For larger teams',
        features: [...unlimited, 'Unlimited seats', 'Team invites', 'Priority email support'],
        details: link('Learn more', enterpriseLink.href),
      },
    ],
    matrix, addons,
    pricingPath: '/pricing', pricingLinkLabel: 'See prices', checkoutLink: purchase,
    faq: 'Frequently asked questions',
    questions: [
      item('What happens after 100 free commands?', 'Your daemon stays running. New commands pause until the next monthly cycle.'),
      item('Does Vigyl X store my code or logs?', 'The daemon keeps command history locally. ' + provider + ' The model receives your request and, for fixes, error output and relevant source files. MCP actions use the services you connect.'),
      item('What is a server node?', 'Any machine running the daemon, including a VPS, an EC2 instance or your development machine.'),
      item('What does local classification cost?', 'The built-in rules run on your server without per-call API fees. Your provider may charge for commands and fixes.'),
    ],
  },
  about: {
    intro: intro('About', ['Built by one person.', 'For everyone off-desk.'], 'Vigyl X started with a familiar problem. Production breaks while you’re away from your desk, and all you have is a phone.'),
    why: 'Why Vigyl X exists',
    story: [
      item('Two thumbs and a terminal', 'Reading raw logs on a small screen is hard enough. Then you have to switch between Firebase, AWS and GitHub to fix the problem. Vigyl X brings the command, the plan and the result into one view.'),
      item('Ankith · Founder', 'I’m a student at IIITDM Jabalpur building Vigyl X solo. I’m taking six months to build the daemon, agents, mobile app and security model, and sharing the decisions and mistakes in the', link('build log →', '/blog')),
      item('Who I’m building for', 'The solo founder in a small city in India. The independent consultant managing five clients. Anyone responsible for a service when they leave their desk.'),
    ],
    numbers: 'Vigyl X in numbers',
    stats: [item('4', 'Agents on your server'), item('9', 'Cloud integrations'), item('100', 'Free commands each month')],
    beliefs: 'What we believe',
    values: [
      item('Security first', 'Server access is a responsibility. Every architecture decision starts with how it could be misused.'),
      item('Radical transparency', 'An open source core, public build logs and an honest changelog.'),
      item('Respect for cost', 'Local classification keeps cloud API costs manageable for students and small teams.'),
    ],
  },
  blog: {
    intro: intro('Build log', ['Building Vigyl X in public.'], 'Architecture decisions, mistakes and lessons from building Vigyl X.'),
    posts: [
      post('Jul 14, 2026　 /　 Architecture', 'Why I built a 4-agent system instead of one big LLM', 'A single model would have to watch every line of terminal output. Splitting the work lets the Monitor catch exit codes while the Supervisor focuses on decisions.'),
      post('Jul 07, 2026　 /　 Security', 'The triple-lock model for remote server execution', 'A signed command tells the daemon who sent it. Workspace checks and the daemon account’s permissions limit what that command can do.'),
      post('Jun 30, 2026　 /　 Infrastructure', 'How node-pty makes terminal emulation possible', 'The Machine Peer needs a continuous view of the build. A pseudo-terminal gives the Monitor a live stream to clean and classify.'),
      post('Jun 23, 2026　 /　 AI', 'Classifying build failures locally', 'Fast rules catch familiar errors on the host. Noisy logs make it harder to pick out the line that matters.'),
      post('Jun 16, 2026　 /　 MCP', 'Building a multi-server JSON-RPC aggregator', 'Firebase, GitHub and AWS each expose different tools. The connector lists them together and routes each call back to the right server.'),
      post('Jun 09, 2026　 /　 Product', 'From mobile code editor to mobile SRE hub', 'Three weeks in, I realized the problem I wanted to solve was responding to incidents away from my desk. That changed the product from an editor to a command center.'),
    ],
  },
  signup: {
    waitlist: { title: 'Join the private beta.', subtitle: 'Be first to operate your infrastructure from anywhere.', submit: 'Join waitlist', success: 'You’re on the waitlist.' },
    newsletter: { title: 'Get the build log in your inbox.', subtitle: '', submit: 'Subscribe', success: 'You’re subscribed.' },
    email: 'Email address', placeholder: 'your@email.com', pending: 'Sending…', error: 'Could not save your email. Please try again.',
  },
  footer: {
    tagline: 'Your infrastructure, in your pocket.', credit: 'Built by Nulldesk. Made in India.', copyright: '© 2026 Nulldesk',
    groups: [
      { title: 'Product', links: [...product, purchase, licence] },
      { title: 'Resources', links: [resources[0]!, link('Configuration', '/docs#config'), link('Integrations', '/works#integrations'), link('GitHub', REPO_URL), link('npm', NPM_URL)] },
      { title: 'Company', links: [...resources.slice(1), link('Roadmap', '/#roadmap'), privacy, terms] },
      { title: 'Beta', links: [access, link('Requirements', '/docs#requirements')] },
    ],
  },
  legal: { privacy, terms, draft: 'Draft: being written' },

  activate: {
    meta: {
      title: 'Check a licence key: Vigyl',
      description: 'Paste a Vigyl licence key to see its plan, seats and expiry, and the command that activates it.',
    },
    heading: 'Check a licence key',
    intro:
      'Paste the key from your licence email to see whether it is valid, and get the command that activates it on your server.',
    keyLabel: 'Licence key',
    submit: 'Check key',
    checking: 'Checking…',
    privacy:
      'The key is sent only to the billing server, in the body of one request. This page does not store it or put it in the address bar.',
    noscript: 'This check runs in your browser and needs JavaScript. You can also run the activate command on your server directly.',
    result: {
      heading: 'This key is valid',
      plan: 'Plan',
      seats: 'Seats',
      validUntil: 'Valid until',
      commandLabel: 'Run this on your server, replacing <key> with the key from your email.',
      usage: 'For this month’s usage, run this on the server:',
      usageCommand: 'vigyl license status',
    },
    errors: {
      badShape:
        'That does not look like a licence key. Keys are 8 to 200 characters: letters, digits, "_" and "-", with no spaces.',
      invalid: 'This key is not valid. It may be unknown, revoked or expired.',
      network: 'Could not reach the billing server. Check your connection and try again.',
      timeout: 'The billing server did not answer within 10 seconds. Try again in a moment.',
      unexpected: 'The billing server sent an unexpected reply. Try again later.',
    },
  },

  checkout: {
    meta: {
      title: 'Buy Pro, Team or Enterprise: Vigyl',
      description: 'Choose a Vigyl plan and billing period, then pay on Stripe. The licence key is emailed to you.',
    },
    heading: 'Buy Pro, Team or Enterprise',
    intro:
      'Choose a plan, a billing period and the email address your licence key should go to. Payment happens on the Stripe checkout page.',
    pricesNote: 'Prices are on the pricing page, and Stripe shows the amount again before you pay.',
    pricesPath: '/pricing',
    pricesLinkLabel: 'See prices',
    cards: [
      { plan: 'pro', name: 'Pro' },
      { plan: 'team', name: 'Team' },
      { plan: 'enterprise', name: 'Enterprise' },
    ],
    selected: 'Selected',
    billingLegend: 'Billing',
    monthly: 'Monthly',
    annual: 'Annual',
    annualNote: 'Annual billing may not be offered for every plan. If it is not, the billing server says so and nothing is charged.',
    emailLabel: 'Email for your licence key',
    submit: 'Continue to payment',
    after: {
      heading: 'After you pay',
      emailed: 'Your licence key is emailed to you after payment.',
      activate: 'Activate it on your server with:',
      command: 'vigyl license activate <key>',
      promo: 'Have a promotion code? Enter it on the Stripe checkout page.',
    },
    checkKey: licence,
  },
};
