/**
 * Status badges (part 2, feature 108): small SVGs for a README or a website,
 * written beside the status page into .vigyl/status-page/badges/.
 *
 *   uptime.svg             the lowest uptime of the public services
 *   status.svg             the overall state
 *   last-deploy.svg        the date of the last successful deploy (UTC)
 *   uptime-<service>.svg   one per public service
 *   README-snippet.md      Markdown to paste, with <STATUS_PAGE_URL> to fill in
 *
 * Built only from StatusPageData, which is already scrubbed of every private
 * string the status page knows (status-page.ts); the badge text is scrubbed
 * again and file names come from the scrubbed public names. No host names, no
 * commands: a deploy shows only its date.
 *
 * Served later with the status page (the billing server, board X-10). Nothing
 * is uploaded from here.
 */
import * as path from 'path';
import { writeFileAtomic } from './incidents';
import { isDeployCommand } from './deploy-watch';
import type { AuditEntry } from './audit-log';
import { scrubPrivate, statusPageDir, type PrivateStrings, type ServiceState, type StatusPageData } from './status-page';

const NL = String.fromCharCode(10);
export const BADGES_DIRNAME = 'badges';

const STATE_TEXT: Record<ServiceState, string> = {
  operational: 'operational',
  degraded: 'degraded',
  partial_outage: 'partial outage',
  major_outage: 'major outage',
};

const STATE_COLOR: Record<ServiceState, string> = {
  operational: '#1f9d55',
  degraded: '#b58a00',
  partial_outage: '#e07b00',
  major_outage: '#d12c2c',
};

const GREY = '#555';
const UNKNOWN = '#9f9f9f';

function escapeXml(value: string): string {
  return value
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&apos;');
}

/** Rough text width at 11px Verdana, the usual badge font. Good enough for layout. */
function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if ('ilI.,:;|!'.includes(char)) width += 3.5;
    else if ('mwMW%'.includes(char)) width += 10;
    else if (char === ' ') width += 3.6;
    else if (char >= 'A' && char <= 'Z') width += 7.5;
    else width += 6.6;
  }
  return Math.ceil(width);
}

/** A flat two-part badge. Pure; label and message are escaped. */
export function renderBadge(label: string, message: string, color: string): string {
  const left = textWidth(label) + 12;
  const right = textWidth(message) + 12;
  const total = left + right;
  const l = escapeXml(label);
  const m = escapeXml(message);
  const safeColor = new RegExp('^#[0-9a-fA-F]{3,6}$').test(color) ? color : UNKNOWN;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${l}: ${m}">`,
    `<title>${l}: ${m}</title>`,
    `<rect width="${left}" height="20" fill="${GREY}"/>`,
    `<rect x="${left}" width="${right}" height="20" fill="${safeColor}"/>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">`,
    `<text x="${left / 2}" y="14">${l}</text>`,
    `<text x="${left + right / 2}" y="14">${m}</text>`,
    '</g></svg>',
    '',
  ].join(NL);
}

export function uptimeColor(percent: number): string {
  if (percent >= 99.9) return '#1f9d55';
  if (percent >= 99) return '#4c9a2a';
  if (percent >= 95) return '#b58a00';
  return '#d12c2c';
}

/** a-z, 0-9 and -, from a public name; empty names become "service". */
export function badgeSlug(name: string): string {
  let out = '';
  for (const char of name.toLowerCase()) {
    const ok = (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9');
    out += ok ? char : '-';
  }
  out = out.split('-').filter((part) => part !== '').join('-').slice(0, 40);
  return out === '' ? 'service' : out;
}

/** The time of the last successful deploy command in the audit log, if any. Only the time leaves this function. */
export function lastDeployFromAudit(entries: readonly AuditEntry[]): string | undefined {
  let last: string | undefined;
  for (const entry of entries) {
    if (entry.type !== 'command_run' || entry.outcome !== 'success') continue;
    if (!isDeployCommand({ command: entry.target })) continue;
    if (last === undefined || entry.at > last) last = entry.at;
  }
  return last;
}

export interface BadgeOptions {
  /** ISO time of the last deploy; "unknown" when absent. */
  lastDeployAt?: string;
  privateStrings?: PrivateStrings;
}

export interface BadgeFile {
  name: string;
  body: string;
}

/** Every badge and the README snippet. Pure. */
export function buildBadges(data: StatusPageData, options: BadgeOptions = {}): BadgeFile[] {
  const secrets = options.privateStrings ?? { values: [] };
  const safe = (text: string): string => scrubPrivate(text, secrets);
  const files: BadgeFile[] = [];
  const lowest = data.services.length === 0 ? undefined : Math.min(...data.services.map((service) => service.uptime));
  files.push({
    name: 'uptime.svg',
    body: renderBadge('uptime', lowest === undefined ? 'no data' : lowest.toFixed(2) + '%', lowest === undefined ? UNKNOWN : uptimeColor(lowest)),
  });
  files.push({ name: 'status.svg', body: renderBadge('status', STATE_TEXT[data.overall], STATE_COLOR[data.overall]) });
  const deployed = options.lastDeployAt !== undefined && !Number.isNaN(Date.parse(options.lastDeployAt))
    ? new Date(options.lastDeployAt).toISOString().slice(0, 10)
    : undefined;
  files.push({ name: 'last-deploy.svg', body: renderBadge('last deploy', deployed ?? 'unknown', deployed === undefined ? UNKNOWN : '#007ec6') });

  const used = new Set<string>();
  const perService: Array<{ name: string; file: string }> = [];
  for (const service of data.services) {
    let slug = badgeSlug(safe(service.name));
    for (let n = 2; used.has(slug); n += 1) slug = badgeSlug(safe(service.name)) + '-' + n;
    used.add(slug);
    const file = 'uptime-' + slug + '.svg';
    perService.push({ name: safe(service.name), file });
    files.push({ name: file, body: renderBadge(safe(service.name), service.uptime.toFixed(2) + '%', uptimeColor(service.uptime)) });
  }

  const snippet = [
    '<!-- Vigyl status badges. Replace <STATUS_PAGE_URL> with where the status page is served. -->',
    `[![uptime](<STATUS_PAGE_URL>/badges/uptime.svg)](<STATUS_PAGE_URL>)`,
    `[![status](<STATUS_PAGE_URL>/badges/status.svg)](<STATUS_PAGE_URL>)`,
    `[![last deploy](<STATUS_PAGE_URL>/badges/last-deploy.svg)](<STATUS_PAGE_URL>)`,
    ...perService.map((entry) => `[![${escapeXml(entry.name)} uptime](<STATUS_PAGE_URL>/badges/${entry.file})](<STATUS_PAGE_URL>)`),
    '',
    'HTML:',
    '',
    `<a href="<STATUS_PAGE_URL>"><img src="<STATUS_PAGE_URL>/badges/uptime.svg" alt="uptime"></a>`,
    '',
  ].join(NL);
  files.push({ name: 'README-snippet.md', body: snippet });
  return files;
}

export function badgesDir(stateDir: string): string {
  return path.join(statusPageDir(stateDir), BADGES_DIRNAME);
}

/** Write the badges (0600, atomically). Returns the folder. */
export function writeBadges(stateDir: string, files: readonly BadgeFile[]): string {
  const dir = badgesDir(stateDir);
  for (const file of files) writeFileAtomic(path.join(dir, file.name), file.body);
  return dir;
}
