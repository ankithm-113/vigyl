/**
 * Live credential checks.
 *
 * Run by `vigyl init` before it writes a config file, and by `vigyl start`
 * before it goes to the background. The point is that every failure mode a
 * user can hit — wrong key, revoked token, no network, a model their account
 * cannot reach — surfaces in the terminal with a readable message, rather than
 * two minutes later inside a detached process whose only symptom is that
 * Telegram never replies.
 *
 * Nothing here throws. Each check returns a result the caller can render.
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { LlmSettings } from './config';
import { SupervisorError } from './errors';
import { endpointResidencyProblem } from './governance';
import { DEFAULT_ANTHROPIC_URL, DEFAULT_OPENAI_URL, modelHttp, providerEndpoint } from './llm';
import { DEFAULT_GEMINI_URL, DEFAULT_LMSTUDIO_URL, DEFAULT_OLLAMA_URL, trimBase } from './llm-endpoints';
import { logger } from './logger';
import { Supervisor } from './supervisor';
import { resolveShell } from './executor';

export interface CheckResult {
  ok: boolean;
  /** One line, safe to print. Never contains the credential. */
  detail: string;
  /** Present on success where there is something useful to show. */
  info?: Record<string, string | number>;
}

const CHECK_TIMEOUT_MS = 20_000;

/**
 * Verify the Anthropic key and that the account can reach the model.
 *
 * Uses models.retrieve rather than a messages call: it is free, it is fast,
 * and it distinguishes "bad key" from "key is fine but this model id is wrong
 * for your account", which a 400 from messages would not.
 */
export async function checkAnthropicKey(apiKey: string, model: string): Promise<CheckResult> {
  if (apiKey.trim() === '') return { ok: false, detail: 'No API key provided.' };

  // Part 3 feature 192: the same residency rule as a model call, before contacting it.
  const refused = endpointResidencyProblem(DEFAULT_ANTHROPIC_URL);
  if (refused !== '') return { ok: false, detail: refused };
  const client = new Anthropic({ apiKey, maxRetries: 1, timeout: CHECK_TIMEOUT_MS, baseURL: DEFAULT_ANTHROPIC_URL });

  try {
    const found = await client.models.retrieve(model);
    return {
      ok: true,
      detail: `Key valid; ${found.display_name} is available.`,
      info: { model: found.id, displayName: found.display_name },
    };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      return { ok: false, detail: 'Anthropic rejected this key. Check it at console.anthropic.com.' };
    }
    if (err instanceof Anthropic.NotFoundError) {
      return {
        ok: false,
        detail: `The key works, but model "${model}" is not available to this account.`,
      };
    }
    if (err instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, detail: 'This key does not have permission to use the Models API.' };
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return { ok: false, detail: 'Could not reach api.anthropic.com. Check your network.' };
    }
    return { ok: false, detail: describe(err) };
  }
}

/**
 * Verify an OpenAI key and that the account can reach the model.
 *
 * models.retrieve, for the same reasons as the Anthropic check: free, fast,
 * and it tells "bad key" apart from "wrong model id for this account".
 */
export async function checkOpenAIKey(apiKey: string, model: string): Promise<CheckResult> {
  if (apiKey.trim() === '') return { ok: false, detail: 'No API key provided.' };

  const refused = endpointResidencyProblem(DEFAULT_OPENAI_URL);
  if (refused !== '') return { ok: false, detail: refused };
  const client = new OpenAI({ apiKey, maxRetries: 1, timeout: CHECK_TIMEOUT_MS, baseURL: DEFAULT_OPENAI_URL });

  try {
    const found = await client.models.retrieve(model);
    return {
      ok: true,
      detail: `Key valid; ${found.id} is available.`,
      info: { model: found.id },
    };
  } catch (err) {
    if (err instanceof OpenAI.AuthenticationError) {
      return { ok: false, detail: 'OpenAI rejected this key. Check it at platform.openai.com.' };
    }
    if (err instanceof OpenAI.NotFoundError) {
      return {
        ok: false,
        detail: `The key works, but model "${model}" is not available to this account.`,
      };
    }
    if (err instanceof OpenAI.PermissionDeniedError) {
      return { ok: false, detail: 'This key does not have permission to use the Models API.' };
    }
    if (err instanceof OpenAI.APIConnectionError) {
      return { ok: false, detail: 'Could not reach api.openai.com. Check your network.' };
    }
    return { ok: false, detail: describe(err) };
  }
}

/** Check whichever provider is configured. */
export function checkLlmKey(settings: LlmSettings): Promise<CheckResult> {
  if (settings.provider === 'openai') return checkOpenAIKey(settings.api_key, settings.model);
  if (settings.provider === 'anthropic') return checkAnthropicKey(settings.api_key, settings.model);
  return checkModelEndpoint(settings);
}

function names(list: unknown, field: string): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (item !== null && typeof item === 'object' ? (item as Record<string, unknown>)[field] : undefined))
    .filter((value): value is string => typeof value === 'string');
}

/**
 * Reachability for Ollama, LM Studio, Gemini and OpenAI-compatible servers
 * (Month 16): list the models (free, no tokens) and look for the configured
 * one. Same URL, offline and redirect rules as a real call (llm.ts modelHttp).
 */
export async function checkModelEndpoint(settings: LlmSettings): Promise<CheckResult> {
  const offline = settings.offline === true;
  const common = { method: 'GET' as const, timeoutMs: CHECK_TIMEOUT_MS, offline, what: 'list its models' };
  const refused = endpointResidencyProblem(providerEndpoint(settings));
  if (refused !== '') return { ok: false, detail: refused };
  try {
    switch (settings.provider) {
      case 'ollama': {
        const base = trimBase(settings.base_url ?? DEFAULT_OLLAMA_URL);
        const reply = (await modelHttp({ ...common, url: base + '/api/tags', label: 'Ollama' })) as Record<string, unknown>;
        const models = names(reply['models'], 'name');
        const found = models.includes(settings.model) || models.includes(settings.model + ':latest');
        return found
          ? { ok: true, detail: 'Ollama is running; ' + settings.model + ' is pulled.', info: { model: settings.model } }
          : { ok: false, detail: 'Ollama is running, but ' + settings.model + ' is not pulled. Run: ollama pull ' + settings.model };
      }
      case 'gemini': {
        if (offline) return { ok: false, detail: 'Offline mode (llm.offline) refuses Gemini.' };
        if (settings.api_key === '') return { ok: false, detail: 'GEMINI_API_KEY is not set in .env.' };
        const base = trimBase(settings.base_url ?? DEFAULT_GEMINI_URL);
        await modelHttp({
          ...common,
          url: base + '/models/' + encodeURIComponent(settings.model),
          headers: { 'x-goog-api-key': settings.api_key },
          label: 'Gemini',
          secrets: [settings.api_key],
          authHint: 'GEMINI_API_KEY in .env',
        });
        return { ok: true, detail: 'Key valid; ' + settings.model + ' is available.', info: { model: settings.model } };
      }
      case 'lmstudio':
      case 'openai_compatible': {
        const title = settings.provider === 'lmstudio' ? 'LM Studio' : 'The OpenAI-compatible server';
        const base = trimBase(settings.base_url ?? DEFAULT_LMSTUDIO_URL);
        const reply = (await modelHttp({
          ...common,
          url: base + '/models',
          headers: settings.api_key === '' ? {} : { Authorization: 'Bearer ' + settings.api_key },
          label: title,
          secrets: [settings.api_key],
          ...(settings.api_key_env === undefined ? {} : { authHint: settings.api_key_env }),
        })) as Record<string, unknown>;
        const models = names(reply['data'], 'id');
        return models.length === 0 || models.includes(settings.model)
          ? { ok: true, detail: title + ' answered; using ' + settings.model + '.', info: { model: settings.model } }
          : { ok: false, detail: title + ' answered, but does not list ' + settings.model + '. It has: ' + models.slice(0, 5).join(', ') };
      }
      default:
        return { ok: false, detail: 'No reachability check for ' + settings.provider + '.' };
    }
  } catch (err) {
    return { ok: false, detail: err instanceof SupervisorError ? err.message : describe(err) };
  }
}

/**
 * Exercise the real request shape the daemon will use.
 *
 * A valid key does not prove structured outputs work: the schema still has to
 * compile server-side and the model still has to fill it. This is the only
 * check that covers that path, and it is the one that would have caught a
 * broken output_config before a user hit it from their phone. Costs a few
 * hundred tokens on a small model.
 */
export async function checkCommandParsing(
  settings: LlmSettings,
  workspaceRoot: string,
): Promise<CheckResult> {
  const supervisor = new Supervisor(settings);

  try {
    const parsed = await supervisor.parseCommand('show me the last 20 lines of the app log', {
      workspaceRoot,
      platform: process.platform,
      shell: resolveShell().label,
    });
    return {
      ok: true,
      detail: `Parsed a test request into: ${parsed.command}`,
      info: { action: parsed.action, command: parsed.command },
    };
  } catch (err) {
    return { ok: false, detail: describe(err) };
  }
}

interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function telegram<T>(token: string, method: string, query = ''): Promise<TelegramResponse<T>> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}${query}`, {
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  return (await response.json()) as TelegramResponse<T>;
}

/** Verify the bot token with getMe, and report the bot's @username. */
export async function checkTelegramToken(token: string): Promise<CheckResult> {
  if (token.trim() === '') return { ok: false, detail: 'No bot token provided.' };

  try {
    const body = await telegram<{ username: string; first_name: string }>(token, 'getMe');
    if (!body.ok || body.result === undefined) {
      return {
        ok: false,
        detail: `Telegram rejected this token: ${body.description ?? 'unknown reason'}`,
      };
    }
    return {
      ok: true,
      detail: `Connected to @${body.result.username}.`,
      info: { username: body.result.username, name: body.result.first_name },
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return { ok: false, detail: 'Timed out reaching api.telegram.org.' };
    }
    return { ok: false, detail: describe(err) };
  }
}

export interface ChatIdResult {
  ok: boolean;
  chatId?: number;
  detail: string;
}

/**
 * Wait for someone to message the bot, and report which chat they used.
 *
 * The build guide's version advances the getUpdates offset ONLY when it fails
 * to find a chat id, so any non-message update at the head of the queue is
 * re-read forever and the wizard hangs until it times out. This acknowledges
 * every update it has seen regardless, and scans the whole batch rather than
 * just the first entry.
 */
export async function captureChatId(token: string, timeoutMs = 120_000): Promise<ChatIdResult> {
  const deadline = Date.now() + timeoutMs;
  let offset = 0;

  while (Date.now() < deadline) {
    let body: TelegramResponse<Array<Record<string, unknown>>>;
    try {
      body = await telegram(token, 'getUpdates', `?offset=${offset}&timeout=10`);
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') continue; // long-poll expiry
      return { ok: false, detail: describe(err) };
    }

    if (!body.ok) {
      return { ok: false, detail: `Telegram error: ${body.description ?? 'unknown'}` };
    }

    for (const update of body.result ?? []) {
      // Acknowledge every update, whether or not it is the one we want.
      const updateId = update['update_id'];
      if (typeof updateId === 'number') offset = Math.max(offset, updateId + 1);

      const chatId = extractChatId(update);
      if (chatId !== undefined) {
        logger.debug('Captured Telegram chat id', { chatId });
        return { ok: true, chatId, detail: `Captured chat ID ${chatId}.` };
      }
    }
  }

  return {
    ok: false,
    detail: 'Timed out waiting for a message. Open Telegram, find your bot, and send it anything.',
  };
}

/** Pull chat.id out of whichever update shape arrived. */
function extractChatId(update: Record<string, unknown>): number | undefined {
  for (const key of ['message', 'edited_message', 'channel_post', 'my_chat_member']) {
    const payload = update[key];
    if (typeof payload !== 'object' || payload === null) continue;
    const chat = (payload as Record<string, unknown>)['chat'];
    if (typeof chat !== 'object' || chat === null) continue;
    const id = (chat as Record<string, unknown>)['id'];
    if (typeof id === 'number') return id;
  }
  return undefined;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
