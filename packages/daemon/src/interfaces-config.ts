/**
 * The config blocks of part 3 features 161-167 ("new ways to interact"). Its
 * own file with only zod, like dev-workflow-config.ts, so config.ts imports
 * it without pulling in the features.
 *
 * Everything that can act on a screen is off by default (board X-15): the
 * computer-use and browser agents need `enabled: true` and an allow-list, and
 * even then every step that submits or changes something asks first.
 */
import { z } from 'zod';

/** An app name the computer-use agent may drive, as the driver reports it. */
const APP_NAME = new RegExp('^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$');

/** An allow-listed address: https (or http on loopback), no credentials, no fragment. */
export function isAllowedUrlEntry(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return url.hostname !== '';
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

export const ImagesConfigSchema = z
  .object({
    /** Off by default: an image goes to the configured model, which may be a cloud one. */
    enabled: z.boolean().default(false),
    /** At most 5 MB; a smaller cap is allowed. */
    max_bytes: z.number().int().min(1024).max(5 * 1024 * 1024).default(5 * 1024 * 1024),
  })
  .strict();

export const PanelsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Service names a template may be given; empty means any name that passes the pattern. */
    services: z.array(z.string().regex(new RegExp('^[a-z0-9][a-z0-9_-]{0,63}$'))).max(100).default([]),
    /** Saved panels kept in .vigyl/panels. */
    max_saved: z.number().int().min(1).max(500).default(50),
  })
  .strict();

export const InboxConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Summaries (handovers, postmortems) older than this drop out of the inbox. */
    summary_days: z.number().int().min(1).max(90).default(7),
    max_items: z.number().int().min(1).max(500).default(100),
  })
  .strict();

export const ComputerUseConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Apps the agent may drive. Empty: none, so an enabled agent with no list does nothing. */
    allow_apps: z.array(z.string().regex(APP_NAME)).max(50).default([]),
    max_steps: z.number().int().min(1).max(200).default(25),
    /** How long one step's approval waits. */
    approval_timeout_seconds: z.number().int().min(10).max(3600).default(300),
  })
  .strict();

export const BrowserAgentConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * Chrome's DevTools endpoint. Loopback only: the operator starts Chrome
     * with --remote-debugging-port and --remote-debugging-address=127.0.0.1.
     */
    debug_url: z
      .string()
      .url()
      .refine((value) => {
        try {
          const url = new URL(value);
          return (url.protocol === 'http:' || url.protocol === 'ws:') && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]');
        } catch {
          return false;
        }
      }, 'browser_agent.debug_url must be http:// or ws:// on 127.0.0.1')
      .default('http://127.0.0.1:9222'),
    /** URL prefixes the agent may open (origin plus path prefix). Empty: none. */
    allow_urls: z.array(z.string().refine(isAllowedUrlEntry, 'must be an https URL (or http on 127.0.0.1)')).max(50).default([]),
    max_steps: z.number().int().min(1).max(200).default(25),
    approval_timeout_seconds: z.number().int().min(10).max(3600).default(300),
  })
  .strict();

export type ImagesConfig = z.infer<typeof ImagesConfigSchema>;
export type PanelsConfig = z.infer<typeof PanelsConfigSchema>;
export type InboxConfig = z.infer<typeof InboxConfigSchema>;
export type ComputerUseConfig = z.infer<typeof ComputerUseConfigSchema>;
export type BrowserAgentConfig = z.infer<typeof BrowserAgentConfigSchema>;
