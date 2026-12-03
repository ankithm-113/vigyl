export interface Config {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  stripePricePro: string;
  stripePriceTeam: string;
  licenseKeySecret: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  mailFrom: string;
  publicUrl: string;
  dbPath: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  function required(name: string, fallback?: string): string {
    const value = env[name] ?? fallback;
    if (!value?.trim()) throw new Error('Missing or empty ' + name);
    return value;
  }

  function port(name: string, fallback: string): number {
    const value = required(name, fallback);
    const number = Number(value);
    if (/[^0-9]/.test(value) || !Number.isInteger(number) || number < 1 || number > 65535) {
      throw new Error('Invalid ' + name + ': expected a port from 1 to 65535');
    }
    return number;
  }

  const licenseKeySecret = required('LICENSE_KEY_SECRET');
  if (licenseKeySecret.length < 32) {
    throw new Error('Invalid LICENSE_KEY_SECRET: expected at least 32 characters');
  }

  let publicUrl = required('PUBLIC_URL', 'https://vigyl.dev');
  try {
    const url = new URL(publicUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) throw new Error();
    publicUrl = url.href;
    while (publicUrl.endsWith('/')) publicUrl = publicUrl.slice(0, -1);
  } catch {
    throw new Error('Invalid PUBLIC_URL: expected an HTTP(S) base URL');
  }

  return {
    stripeSecretKey: required('STRIPE_SECRET_KEY'),
    stripeWebhookSecret: required('STRIPE_WEBHOOK_SECRET'),
    stripePricePro: required('STRIPE_PRICE_PRO'),
    stripePriceTeam: required('STRIPE_PRICE_TEAM'),
    licenseKeySecret,
    smtpHost: required('SMTP_HOST'),
    smtpPort: port('SMTP_PORT', '587'),
    smtpUser: required('SMTP_USER'),
    smtpPass: required('SMTP_PASS'),
    mailFrom: required('MAIL_FROM', 'Vigyl <hello@vigyl.dev>'),
    publicUrl,
    dbPath: required('DB_PATH', './billing.db'),
    port: port('PORT', '3001'),
  };
}
