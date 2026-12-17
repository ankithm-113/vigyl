/**
 * Every word on the landing page. Components only render this module.
 *
 * Each claim here has to be true of the released version (v0.5.0). The
 * honesty tests in content.test.ts fail the build on the claims that have
 * crept into earlier drafts: prices, store links, "nothing leaves your
 * server", integrations that do not exist.
 */

export const REPO_URL = 'https://github.com/ankithm-113/vigyl';
export const NPM_URL = 'https://www.npmjs.com/package/@vigylx/cli';
export const VERSION = '0.5.0';

export interface Link {
  label: string;
  href: string;
}

export interface Step {
  title: string;
  body: string;
  /** Shell lines shown under the step, if any. */
  code?: string[];
}

export interface TerminalLine {
  who: 'you' | 'vigyl';
  text: string;
}

export interface Agent {
  name: string;
  role: string;
  body: string;
}

export interface Plan {
  name: string;
  summary: string;
  features: string[];
}

export interface SiteContent {
  meta: { title: string; description: string };
  nav: { logo: string; cursor: string; anchors: Link[]; github: Link };
  hero: {
    badge: string;
    heading: string;
    lede: string;
    install: { label: string; lines: string[] };
    primary: Link;
    secondary: Link;
    notes: string[];
  };
  howItWorks: {
    id: string;
    heading: string;
    intro: string;
    steps: Step[];
    example: { caption: string; live: string; lines: TerminalLine[] };
    selfHealLimits: string;
  };
  agents: {
    id: string;
    heading: string;
    intro: string;
    list: Agent[];
    integrations: { heading: string; body: string; list: string[] };
  };
  plans: {
    id: string;
    heading: string;
    intro: string;
    list: Plan[];
    /** Path on the billing server; the base comes from lib/config. */
    pricingPath: string;
    pricingLinkLabel: string;
    pricingNote: string;
    /** The site's own checkout page. */
    checkoutLink: Link;
  };
  activate: {
    meta: { title: string; description: string };
    heading: string;
    intro: string;
    keyLabel: string;
    show: string;
    hide: string;
    submit: string;
    checking: string;
    privacy: string;
    noscript: string;
    result: {
      heading: string;
      plan: string;
      seats: string;
      validUntil: string;
      commandLabel: string;
      usage: string;
      usageCommand: string;
    };
    errors: {
      badShape: string;
      invalid: string;
      network: string;
      timeout: string;
      unexpected: string;
    };
  };
  checkout: {
    meta: { title: string; description: string };
    heading: string;
    intro: string;
    pricesNote: string;
    /** Path on the billing server; the base comes from lib/config. */
    pricesPath: string;
    pricesLinkLabel: string;
    /** Display names for the two paid plans; summaries and features come from plans.list. */
    cards: { plan: 'pro' | 'team'; name: string }[];
    selected: string;
    billingLegend: string;
    monthly: string;
    annual: string;
    annualNote: string;
    emailLabel: string;
    submit: string;
    after: { heading: string; emailed: string; activate: string; command: string; promo: string };
    checkKey: Link;
  };
  footer: { links: Link[]; licence: string; version: string };
}

/** Display names for the plan ids the billing server returns. */
export const PLAN_NAMES = { pro: 'Pro', team: 'Team' } as const;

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

export const content: SiteContent = {
  meta: {
    title: 'Vigyl: an AI SRE for your own server, in your pocket',
    description:
      'Vigyl is a self-hosted daemon with four AI agents. Type commands in plain English in the Vigyl app; it runs them on your server, fixes code errors and retries, and asks before anything destructive.',
  },

  nav: {
    logo: 'vigyl',
    cursor: '_',
    // Root-relative, so the same nav works on /activate and /checkout.
    anchors: [
      { label: 'how it works', href: '/#how-it-works' },
      { label: 'plans', href: '/#plans' },
      { label: 'licence', href: '/activate' },
    ],
    github: { label: 'GitHub', href: REPO_URL },
  },

  hero: {
    badge: `v${VERSION} early beta`,
    heading: 'Your server, run from your phone, in plain English.',
    lede:
      'Vigyl is a daemon that runs on your own server. You type what you want in the Vigyl app, such as "run the build" or "deploy to staging", and four AI agents run it in a real terminal, fix code errors and try again, and wait for your fingerprint before anything destructive.',
    install: {
      label: 'Install on your server (Node 20 or newer)',
      lines: ['npm install -g @vigylx/cli', 'vigyl init', 'vigyl start'],
    },
    primary: { label: 'View on GitHub', href: REPO_URL },
    secondary: { label: '@vigylx/cli on npm', href: NPM_URL },
    notes: [
      'The daemon calls the model provider you configure: OpenAI (gpt-4o-mini by default) or Anthropic. The model reads your request and, when fixing a failure, the error output and the source files involved.',
      'The app is not in any store yet. Build it for Android from source, or run it on iPhone through Expo Go.',
      'Open source under AGPL-3.0. Early beta: read the README before pointing it at anything you care about.',
    ],
  },

  howItWorks: {
    id: 'how-it-works',
    heading: 'How it works',
    intro: 'Four steps from install to a fixed build.',
    steps: [
      {
        title: 'Pair your phone',
        body:
          'Turn on the app connection in vigyl.config.json, then add a device on the server. It prints a device ID and a secret, shown once. In the app, add the server with its host, port 8472, the ID and the secret.',
        code: ['vigyl device add "my phone"'],
      },
      {
        title: 'Type what you want',
        body:
          'Write a request in plain English in the app. The Supervisor asks the model to turn it into one shell command, returned as schema-checked structured output.',
      },
      {
        title: 'Approve anything destructive',
        body:
          'Every command is checked against a blocklist and your approval rules. A command waits for you to approve it on the phone, with your fingerprint or Face ID, when the model marks it destructive or it matches one of your keywords (by default delete, push, migrate, env and production).',
      },
      {
        title: 'It runs, and fixes code errors',
        body:
          'The Machine Peer runs the command in a real terminal in your workspace and streams the output to the app. If it fails, the Monitor classifies the failure; for a code error, the model proposes a fix to one existing file, Vigyl backs that file up, writes the patch and runs the command again, up to 3 retries.',
      },
    ],
    example: {
      caption: 'A TypeScript error, fixed by a patch',
      live: 'live output',
      lines: [
        { who: 'you', text: 'run the build' },
        { who: 'vigyl', text: '▶ Running (attempt 1/4): npm run build' },
        {
          who: 'vigyl',
          text: "✗ Failed (exit 1): build_error: src/report.ts(12,18): error TS2551: Property 'lenght' does not exist on type 'string[]'. Did you mean 'length'?",
        },
        { who: 'vigyl', text: '… Asking the model for a fix' },
        { who: 'vigyl', text: "✎ Patched src/report.ts: 'lenght' to 'length' (backup saved)" },
        { who: 'vigyl', text: '▶ Running (attempt 2/4): npm run build' },
        { who: 'vigyl', text: '✓ Done: succeeded on attempt 2 after self-healing.' },
      ],
    },
    selfHealLimits:
      'Self-heal fixes code: one existing workspace file per attempt. It does not try to fix missing dependencies, permission, network or out-of-memory errors; those come back to you with the output.',
  },

  agents: {
    id: 'agents',
    heading: 'Four agents on your server',
    intro: 'Each has one job. They run inside the daemon, on your machine.',
    list: [
      {
        name: 'Supervisor',
        role: 'decides',
        body: 'Works out what to run from your request, and proposes a fix when a command fails on a code error.',
      },
      {
        name: 'Machine Peer',
        role: 'runs',
        body: 'Runs the command in a real terminal session in your workspace and streams the output.',
      },
      {
        name: 'Monitor',
        role: 'classifies',
        body: 'Reads a failure and classifies it, so only errors a file edit can fix go back for a patch.',
      },
      {
        name: 'MCP Guy',
        role: 'connects',
        body: 'Talks to your cloud services. Write actions wait for your approval.',
      },
    ],
    integrations: {
      heading: 'Integrations',
      body: 'MCP Guy works with nine services today. Anything that changes something waits for your approval:',
      list: [...INTEGRATIONS],
    },
  },

  plans: {
    id: 'plans',
    heading: 'Plans',
    intro: 'Start free. Upgrade when you outgrow it.',
    list: [
      {
        name: 'Free',
        summary: 'For trying it on one server.',
        features: ['100 commands a month', '1 device seat'],
      },
      {
        name: 'Pro',
        summary: 'For daily use.',
        features: ['Unlimited commands'],
      },
      {
        name: 'Team',
        summary: 'For a team sharing servers.',
        features: ['Unlimited commands', 'Team invites'],
      },
    ],
    pricingPath: '/pricing',
    pricingLinkLabel: 'See prices',
    pricingNote: 'Prices are shown on the pricing page.',
    checkoutLink: { label: 'Buy Pro or Team', href: '/checkout' },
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
    show: 'Show',
    hide: 'Hide',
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
      commandLabel: 'Run this on your server',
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
      title: 'Buy Pro or Team: Vigyl',
      description: 'Choose a Vigyl plan and billing period, then pay on Stripe. The licence key is emailed to you.',
    },
    heading: 'Buy Pro or Team',
    intro:
      'Choose a plan, a billing period and the email address your licence key should go to. Payment happens on the Stripe checkout page.',
    pricesNote: 'Prices are on the pricing page, and Stripe shows the amount again before you pay.',
    pricesPath: '/pricing',
    pricesLinkLabel: 'See prices',
    cards: [
      { plan: 'pro', name: 'Pro' },
      { plan: 'team', name: 'Team' },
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
    checkKey: { label: 'Check a licence key', href: '/activate' },
  },

  footer: {
    links: [
      { label: 'GitHub', href: REPO_URL },
      { label: 'npm', href: NPM_URL },
    ],
    licence: 'AGPL-3.0',
    version: `v${VERSION} early beta`,
  },
};
