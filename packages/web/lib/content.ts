export const REPO_URL = 'https://github.com/ankithm-113/vigyl';
export const NPM_URL = 'https://www.npmjs.com/package/@vigylx/cli';
export const VERSION = '0.5.0';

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

type Block = string | Link | { heading: string } | { code: string[] } | { quote: string }
  | { notice: string; text: string } | { rows: [string, string][] };

function chapter(id: string, title: string, blocks: Block[]) {
  return { id, title, blocks };
}

const link = (label: string, href: string): Link => ({ label, href });
const product = [link('How it works', '/works'), link('Security', '/security'), link('Pricing', '/pricing')];
const resources = [link('Docs', '/docs'), link('About', '/about'), link('Blog', '/blog')];
const access = link('Early access', '/pricing#waitlist');
const licence = link('Check a licence key', '/activate');
const purchase = link('Buy Pro, Team or Enterprise', '/checkout');
const privacy = link('Privacy', '/privacy');
const terms = link('Terms', '/terms');
const install = ['npm install -g @vigylx/cli', 'vigyl init', 'vigyl start'];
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
  plans: {
    intro: intro('Pricing', ['Simple pricing.', 'No surprises.'], 'Start free. Scale when you need it.'),
    list: [
      { name: 'Free', price: '$0', summary: 'Forever free. No credit card.', features: [...shared, '1 device seat', 'Nine integrations', '100 commands a month'], action: link('Join waitlist →', '#waitlist') },
      { name: 'Pro', price: '$49', summary: 'Per month', features: unlimited, action: link('Buy Pro →', '/checkout?plan=pro') },
      { name: 'Team', price: '$149', summary: 'Per team per month, 10 seats by default', features: [...unlimited, 'Team invites'], action: link('Buy Team →', '/checkout?plan=team') },
      {
        name: 'Enterprise', price: '$499', period: ' / month', annualPrice: '$3,990 / year',
        summary: 'For larger teams',
        features: [...unlimited, 'Unlimited seats', 'Team invites', 'Priority email support'],
        action: link('Buy Enterprise →', '/checkout?plan=enterprise'),
      },
    ],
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

  docs: {
    label: 'Documentation', title: 'Vigyl X docs', copy: 'Copy', copied: 'Copied', failed: 'Select and copy manually',
    chapters: [
      chapter('intro', 'Introduction', [
        'Pair your phone with a server, check a service, and follow a build without keeping a terminal open. This guide starts with a read-only check on a staging node.',
        { notice: 'Early beta · v' + VERSION, text: network + ' ' + provider + ' This website does not install a daemon or connect to your machines.' },
        { heading: 'What runs where?' },
        'The mobile app sends signed requests. A host daemon runs on each machine you connect. The Supervisor turns a request into a command, the Machine Peer executes it, and the Monitor watches the result. The MCP connector routes requests to external tools.',
        link('Check the requirements ↓', '#requirements'),
      ]),
      chapter('requirements', 'Requirements', [
        'A node is one machine running the daemon. Start with a test project on a machine where you can inspect the output directly.',
        { rows: [
          ['Host', 'Linux, macOS or Windows'],
          ['Runtime', 'Node.js 20 or newer'],
          ['Credentials', 'A model provider key and a Telegram test bot token for the setup wizard.'],
          ['Phone', 'Android from source, or iPhone via Expo Go.'],
          ['Connection', 'WebSocket on port 8472 by default. ' + network],
        ] },
        link('View the source on GitHub →', REPO_URL),
      ]),
      chapter('install', 'Install the daemon', [
        'Use a non-root account with access to the staging project. From the project directory, install the CLI and initialize the daemon.',
        { code: install.slice(0, 2) },
        'The wizard checks your credentials and writes vigyl.config.json. Keep it private. Check workspace_root and the approval rules. Set ws.enabled to true and ws.host to the server’s trusted LAN or VPN address for a phone on that network.',
      ]),
      chapter('connect', 'Connect your phone', [
        'On the host, run the device command from the project directory.',
        { code: ['vigyl device add "my phone"'] },
        'The command prints a device ID and shows the secret once. Keep both private. Start the daemon after adding your phone.',
        { code: install.slice(2) },
        'The daemon starts in the background. Use vigyl status to check it or vigyl logs -f to follow its log.',
        'In the app, tap SERVERS → ADD SERVER. Enter the host, port, device ID and secret.',
        'Register each phone separately. If a phone is lost or replaced, revoke that device using its registered ID.',
        { code: ['vigyl device list', 'vigyl device revoke <deviceId>'] },
        'After adding or revoking a device from the CLI, restart a running daemon with vigyl stop and vigyl start. This closes existing connections and reloads the device list.',
      ]),
      chapter('first-command', 'Your first command', [
        'Choose the staging node. Ask for a read-only check in the command bar.',
        { quote: 'Show the current Git branch and working tree status.' },
        'Compare the output on your phone with git status on the host. For a read-only view of command history, open the local dashboard on the host at 127.0.0.1 using the link printed by this command.',
        { code: ['vigyl dashboard'] },
        { heading: 'Try a staging build' },
        { quote: 'Run the test suite.' },
        'A failed test is useful information. Review the changes before deploying. A passing build alone does not confirm that production is healthy.',
      ]),
      chapter('loop', 'Self-healing loop', [
        'For a staging project with automatic fixes enabled, this example shows how a missing import moves through the agents.',
        { code: example },
        'The Monitor classifies the failure. For a code error, the model can propose a patch to one existing workspace file. Vigyl backs it up before writing and retries up to three times by default. Review the diff and rerun tests before promoting a release.',
      ]),
      chapter('config', 'vigyl.config.json', [
        'Merge these example settings into the file created by vigyl init. Replace the example paths and address with your own. Keep your existing credentials.',
        { code: [JSON.stringify({
          workspace_root: '/workspace/your-app',
          ws: { enabled: true, host: '192.168.1.20', port: 8472 },
          hitl: { require_for: ['production', 'env', 'delete', 'migrate', 'push'], timeout_seconds: 300 },
          self_heal: { enabled: true, max_retries: 3 },
          mcp_servers: [],
        }, null, 2)] },
        { rows: [
          ['workspace_root', 'Absolute path to the project directory.'],
          ['ws.host', 'Defaults to 127.0.0.1 for local connections only.'],
          ['ws.port', 'WebSocket listener used by the phone.'],
          ['self_heal', 'Controls automatic fixes and the retry limit.'],
        ] },
        'Restart the daemon after editing the configuration.',
        { code: ['vigyl stop', 'vigyl start'] },
      ]),
      chapter('hitl-config', 'Approval rules', [
        'Human-in-the-loop (HITL) rules tell Vigyl when to pause for confirmation. The app uses your fingerprint or Face ID. A command waits if it matches a configured keyword or the model flags it as destructive.',
        { heading: 'Review a request' },
        'Check the target node, environment and proposed change. Reject the request if the target or command is unfamiliar. If a request expires, check the current state of the node before submitting it again.',
        'Slack is optional and off by default. Allow-listed members can run commands and approve their own requests. Live workspace testing is pending.',
        { code: ['vigyl slack connect', 'vigyl slack status'] },
      ]),
      chapter('mcp-setup', 'MCP server setup', [
        'Model Context Protocol (MCP) servers expose tools to the connector. Start with a read-only request. Install the servers on the host and check that vigyl-mcp-github is on the daemon’s PATH.',
        { code: ['npm install -g @vigylx/mcp-servers'] },
        'For GitHub, set mcp_servers in vigyl.config.json using this example. Replace the repository name with your own.',
        { code: [JSON.stringify({ mcp_servers: [{ name: 'github', command: 'vigyl-mcp-github', env: {
          GITHUB_REPO: 'ankithm-113/vigyl',
        } }] }, null, 2)] },
        'This example uses a public repository. For private access, pass GITHUB_TOKEN through the environment. Keep its value out of the project file. Restart the daemon. MCP writes require approval.',
        { quote: 'Show the latest workflow result for the staging branch.' },
      ]),
      chapter('data', 'Data and cloud calls', [
        'Terminal events are processed on the host. Vigyl uses fast classification rules. The optional local model package is off by default.',
        provider + ' Your request goes to the model. For a fix, it can also receive error output, the failing file and local files it imports.',
        'Review the data each connected service receives before using it with sensitive projects.',
      ]),
      chapter('troubleshooting', 'Troubleshooting', [
        { heading: 'The phone cannot connect' },
        'Confirm the daemon is running, the phone can reach the configured host and port, and the device registration is current. Check ws.host and your trusted network or VPN.',
        { heading: 'The build stopped at approval' },
        'Check the pending request and its timeout. Review the proposed change on your phone. If you see no request, reconnect to the same node and inspect its command history.',
        { heading: 'The model cannot respond' },
        'Check your provider and model name. Run vigyl doctor to test credentials. Live checks may incur charges.',
        { heading: 'An integration is missing' },
        'Confirm the connector command is available and the daemon can see the environment variable by name. Keep token values out of shared logs.',
      ]),
    ],
  },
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
