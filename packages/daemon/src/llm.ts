/**
 * LLM providers: the one seam between Vigyl and a model vendor.
 *
 * The Supervisor needs exactly one capability from a model — "given a system
 * prompt, a user message and a schema, return an object that parses against
 * the schema" — so that is the whole interface. Each provider maps its
 * vendor's structured-output feature onto it and normalises its errors into
 * SupervisorError kinds, so callers (self-heal, the bot) react to a rate limit
 * or a bad key identically whichever vendor is behind it.
 *
 * How strongly the schema is enforced differs by vendor: Anthropic
 * output_config and OpenAI strict json_schema hold the model to it server-side;
 * Ollama's `format`, Gemini's responseSchema (a subset of JSON Schema) and
 * whatever an OpenAI-compatible server does with json_schema are weaker. So no
 * provider is trusted: every answer goes through validated() below, which
 * parses it against the zod schema here, asks once more on a failure, and
 * then fails with kind 'invalid_output'. Nothing unparsed reaches a caller.
 *
 * Offline mode (llm.offline, Month 16): only a provider on this machine may be
 * called. config.ts refuses anything else at load; each provider checks again
 * before every request, so a provider built by hand cannot slip past it.
 */
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import OpenAI from 'openai';
import { LengthFinishReasonError } from 'openai/error';
import { zodResponseFormat } from 'openai/helpers/zod';
import type { z } from 'zod/v4';
import type { LlmSettings, Provider } from './config';
import { SupervisorError } from './errors';
import {
  DEFAULT_GEMINI_URL,
  DEFAULT_LMSTUDIO_URL,
  DEFAULT_OLLAMA_URL,
  isLoopbackUrl,
  modelEndpointProblem,
  trimBase,
} from './llm-endpoints';
import { maskingProvider } from './data-mask';
import { governedProvider } from './governance';
import type { DataClass } from './governance-config';
import { budgetedProvider } from './llm-budget';
import { observedProvider } from './agent-observe';
import { logger } from './logger';

export type ProviderName = Provider;

export interface StructuredRequest<S extends z.ZodType> {
  /** Short identifier for the schema; OpenAI requires one. */
  schemaName: string;
  schema: S;
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
  /** Human phrase for error messages: "parse the command". */
  what: string;
  /**
   * Part 3 feature 164: one image beside the user text (image-diagnosis.ts
   * validates it first). Only OpenAI, Anthropic and Gemini send it; every
   * other provider refuses a request that carries one, rather than drop it.
   */
  image?: ModelImage;
  /**
   * Part 3 feature 193: an explicit data class for this request. It can only
   * raise the class the approved-model list detects (governance.ts).
   */
  dataClass?: DataClass;
}

/** A PNG or JPEG, already checked for type and size, as base64. */
export interface ModelImage {
  mime: 'image/png' | 'image/jpeg';
  base64: string;
}

/** Thrown before any request by a provider that cannot take an image. */
function refuseImage(label: string): never {
  throw new SupervisorError(label + ' is not set up to read images here. Use an OpenAI, Anthropic or Gemini model for screenshots (docs/IMAGES.md).', 'api');
}

export interface StructuredResponse<T> {
  /** undefined when the model refused, was truncated, or returned nothing. */
  parsed: T | undefined;
  stopReason: string;
  totalTokens: number;
  /** Part 3 feature 141: the split, when the vendor reports it (OpenTelemetry gen_ai.usage.*). */
  inputTokens?: number;
  outputTokens?: number;
  /** Part 3 feature 154: prompt tokens served from the provider's cache, when it reports them. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the cache (Anthropic only). */
  cacheWriteTokens?: number;
}

export interface LlmProvider {
  readonly name: ProviderName;
  readonly model: string;
  /**
   * Part 3 features 175-176 follow-up: true when the calls stay on this
   * machine (a local-model provider whose base URL is loopback). Such a call
   * is priced at 0 by the spend and usage ledgers and the task limits, unless
   * llm.budget.prices names the model. Wrappers pass it through.
   */
  readonly local?: boolean | undefined;
  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>>;
}

export interface ProviderOptions {
  /** llm.offline: refuse to send anything off this machine. */
  offline?: boolean;
  /**
   * OpenAI and Anthropic: the API base URL, passed to the SDK explicitly so
   * the endpoint data residency checks is the one the SDK sends to (an
   * OPENAI_BASE_URL or ANTHROPIC_BASE_URL in the environment cannot move it).
   */
  baseUrl?: string;
}

export const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';
export const DEFAULT_ANTHROPIC_URL = 'https://api.anthropic.com';

/*
 * Part 3 feature 193: every provider object built here is noted when tracking
 * is on (tests only), so a test can prove each one went through
 * governedProvider and none was built around it.
 */
let tracked: LlmProvider[] | undefined;

/** Tests only: start (true) or stop (false) noting every provider built. */
export function trackProviders(on: boolean): void {
  tracked = on ? [] : undefined;
}

/** Tests only: the providers built since trackProviders(true). */
export function trackedProviders(): readonly LlmProvider[] {
  return tracked ?? [];
}

function noteCreated(provider: LlmProvider): void {
  tracked?.push(provider);
}

/*
 * Part 3 feature 154: prompt caching. Structure only, never wording.
 *
 * Anthropic caches a prefix the request marks with cache_control; the render
 * order is tools, then system, then messages. Every Vigyl prompt puts the
 * stable part (the rules, the command mappings, the tool list, the catalog
 * and guidance a prompt carries) in the system prompt and everything that
 * changes per request (the request, memory, recent output, evidence) in the
 * user message. So the system prompt is sent as one text block marked
 * ephemeral (5 minutes), byte for byte the same text as before. A prefix below
 * the model's minimum (512 to 4,096 tokens depending on the model) is simply
 * not cached: no error, cache_creation_input_tokens stays 0.
 *
 * OpenAI caches automatically from 1,024 prompt tokens when the start of the
 * prompt repeats; the system message already comes first, so nothing
 * changes there except recording usage.prompt_tokens_details.cached_tokens.
 */
let promptCache = true;

/** Set once by the daemon from llm.prompt_cache (default on). */
export function configurePromptCache(on: boolean): void {
  promptCache = on;
}

export function promptCacheEnabled(): boolean {
  return promptCache;
}

/** The Anthropic system field: the same text, as a cached block when caching is on. */
export function anthropicSystem(system: string, cache = promptCache): string | Array<{ type: 'text'; text: string; cache_control: { type: 'ephemeral' } }> {
  return cache && system !== '' ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : system;
}

/**
 * Part 3 feature 175: how an OpenAI-compatible server is asked for JSON.
 * json_schema: response_format json_schema (Ollama 0.5+, vLLM, LM Studio,
 * llama.cpp's OpenAI wrapper). json_object: plain JSON mode with the schema
 * in the prompt. prompt: no response_format at all, the schema in the prompt.
 * auto: json_schema first, and on a server that rejects it (HTTP 400, 404,
 * 415, 422 or 501 to a request carrying response_format) json_object, then
 * prompt, remembered for the rest of the process. Whatever the mode, the
 * answer goes through validated(): strict JSON.parse, the zod schema, one retry.
 */
export const SCHEMA_MODES = ['auto', 'json_schema', 'json_object', 'prompt'] as const;
export type SchemaMode = (typeof SCHEMA_MODES)[number];

/** A model server answered with an HTTP status outside 2xx (and not 401, 403 or 429). */
export class ModelHttpStatusError extends SupervisorError {
  /** @param detail the server's own explanation, redacted (may be ''). */
  constructor(message: string, readonly status: number, readonly detail: string = '') {
    super(message, 'api');
    this.name = 'ModelHttpStatusError';
  }
}

/** Statuses that mean "not supported" whatever the body says. */
const FORMAT_UNSUPPORTED: ReadonlySet<number> = new Set([415, 501]);
/** Statuses that mean it only when the server's explanation names the format. */
const FORMAT_MAYBE: ReadonlySet<number> = new Set([400, 404, 422]);
const FORMAT_WORDS: readonly string[] = ['response_format', 'json_schema', 'schema', 'format', 'grammar'];

/**
 * Did the server reject the response_format, rather than the model name or
 * the prompt? Ollama answers 404 for an unknown model: that must not step
 * the mode down.
 */
export function formatRejected(err: unknown): boolean {
  if (!(err instanceof ModelHttpStatusError)) return false;
  if (FORMAT_UNSUPPORTED.has(err.status)) return true;
  const detail = err.detail.toLowerCase();
  return FORMAT_MAYBE.has(err.status) && FORMAT_WORDS.some((word) => detail.includes(word));
}

// ---------------------------------------------------------------------------
// Validation: every provider's answer goes through here
// ---------------------------------------------------------------------------

/** One answer as a provider got it, before validation. */
interface Attempt {
  /** An object the vendor SDK already parsed. */
  value?: unknown;
  /** Raw model text; parsed as JSON here. */
  text?: string;
  /** The answer was there but unusable (bad JSON, empty). Worth one more ask. */
  malformed?: boolean;
  stopReason: string;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

function withCache<T>(response: StructuredResponse<T>, read: number, write: number): StructuredResponse<T> {
  return {
    ...response,
    ...(read > 0 ? { cacheReadTokens: read } : {}),
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
  };
}

/** One ask and one retry: a model that slips once usually gets it right the second time. */
export const VALIDATION_ATTEMPTS = 2;

const NL = String.fromCharCode(10);
const FENCE = String.fromCharCode(96).repeat(3);

/** Some servers wrap JSON in a markdown fence even when asked for JSON. */
function unfence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith(FENCE)) return trimmed;
  const firstBreak = trimmed.indexOf(NL);
  if (firstBreak < 0) return trimmed;
  let body = trimmed.slice(firstBreak + 1);
  if (body.trimEnd().endsWith(FENCE)) body = body.trimEnd().slice(0, -FENCE.length);
  return body.trim();
}

async function validated<S extends z.ZodType>(
  req: StructuredRequest<S>,
  label: string,
  attempt: () => Promise<Attempt>,
): Promise<StructuredResponse<z.infer<S>>> {
  let tokens = 0;
  let input: number | undefined;
  let output: number | undefined;
  let cacheRead = 0;
  let cacheWrite = 0;
  let problem = 'was empty';
  for (let i = 0; i < VALIDATION_ATTEMPTS; i += 1) {
    const result = await attempt();
    tokens += result.totalTokens;
    if (result.inputTokens !== undefined) input = (input ?? 0) + result.inputTokens;
    if (result.outputTokens !== undefined) output = (output ?? 0) + result.outputTokens;
    const split = { ...(input === undefined ? {} : { inputTokens: input }), ...(output === undefined ? {} : { outputTokens: output }) };
    cacheRead += result.cacheReadTokens ?? 0;
    cacheWrite += result.cacheWriteTokens ?? 0;
    // A refusal or a truncation: no answer at all. Callers have their own
    // wording for those, and asking again does not change them.
    if (result.value === undefined && result.text === undefined && result.malformed !== true) {
      return withCache<z.infer<S>>({ parsed: undefined, stopReason: result.stopReason, totalTokens: tokens, ...split }, cacheRead, cacheWrite);
    }
    let candidate: unknown = result.value;
    if (candidate === undefined && result.text !== undefined) {
      try {
        candidate = JSON.parse(unfence(result.text));
      } catch {
        candidate = undefined;
      }
    }
    if (candidate === undefined) {
      problem = 'was not JSON';
    } else {
      const check = req.schema.safeParse(candidate);
      if (check.success) {
        return withCache({ parsed: check.data as z.infer<S>, stopReason: result.stopReason, totalTokens: tokens, ...split }, cacheRead, cacheWrite);
      }
      problem = 'did not match the expected shape';
    }
    // The output itself is not logged: it can echo code and command output.
    if (i + 1 < VALIDATION_ATTEMPTS) logger.warn('Model output failed validation; asking once more', { model: label, problem });
  }
  throw new SupervisorError(
    label + ' answered ' + VALIDATION_ATTEMPTS + ' times with output that ' + problem + ' while trying to ' + req.what +
      '. A stronger model may be needed for this task (see docs/MODELS.md).',
    'invalid_output',
  );
}

function refuseOffline(label: string, what: string): never {
  throw new SupervisorError(
    'Offline mode is on (llm.offline) and ' + label + ' is not on this machine, so Vigyl did not ' + what + '.',
    'offline',
  );
}

/** The SDK's own parse step threw: the model's JSON was broken or the wrong shape. */
function isOutputParseError(err: unknown): boolean {
  return err instanceof SyntaxError || (err instanceof Error && err.name.endsWith('ZodError'));
}

/** The JSON schema OpenAI's strict mode accepts; reused for every other vendor. */
function openAiResponseFormat<S extends z.ZodType>(req: StructuredRequest<S>): {
  type: 'json_schema';
  json_schema: { name: string; strict?: boolean | null; schema?: Record<string, unknown> };
} {
  const format = zodResponseFormat(req.schema, req.schemaName);
  // Only the wire fields: the helper also carries a parse function and a brand.
  return { type: 'json_schema', json_schema: format.json_schema };
}

function jsonSchemaOf<S extends z.ZodType>(req: StructuredRequest<S>): Record<string, unknown> {
  return openAiResponseFormat(req).json_schema.schema ?? {};
}

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

export class OpenAIProvider implements LlmProvider {
  readonly name = 'openai' as const;
  private readonly client: OpenAI;

  /** @param client injected only by tests. */
  constructor(
    apiKey: string,
    readonly model: string,
    client?: OpenAI,
    private readonly options: ProviderOptions = {},
  ) {
    // The SDK retries 429 and 5xx with exponential backoff itself.
    this.client = client ?? new OpenAI({ apiKey, maxRetries: 3, baseURL: options.baseUrl ?? DEFAULT_OPENAI_URL });
    noteCreated(this);
  }

  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    if (this.options.offline === true) refuseOffline('OpenAI', req.what);
    return validated(req, 'OpenAI (' + this.model + ')', async () => {
      try {
        const completion = await this.client.chat.completions.parse(
          {
            model: this.model,
            max_completion_tokens: req.maxTokens,
            // Same request, same command. At the default temperature the live phone
            // test got rmdir behind an approval on one run and a refusal on the next.
            temperature: 0,
            messages: [
              { role: 'system', content: req.system },
              req.image === undefined
                ? { role: 'user', content: req.user }
                : {
                    role: 'user',
                    content: [
                      { type: 'text', text: req.user },
                      { type: 'image_url', image_url: { url: 'data:' + req.image.mime + ';base64,' + req.image.base64 } },
                    ],
                  },
            ],
            response_format: zodResponseFormat(req.schema, req.schemaName),
          },
          { timeout: req.timeoutMs },
        );

        const choice = completion.choices[0];
        // A refusal fills message.refusal and leaves parsed null.
        const parsed = choice?.message.refusal ? undefined : (choice?.message.parsed ?? undefined);
        const cached = completion.usage?.prompt_tokens_details?.cached_tokens ?? 0;
        return {
          ...(parsed === undefined ? {} : { value: parsed }),
          stopReason: choice?.message.refusal ? 'refusal' : (choice?.finish_reason ?? 'unknown'),
          totalTokens: completion.usage?.total_tokens ?? 0,
          ...tokenSplit(completion.usage?.prompt_tokens, completion.usage?.completion_tokens),
          ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        };
      } catch (err) {
        // The SDK throws on truncation rather than returning a partial object.
        if (err instanceof LengthFinishReasonError) {
          return { stopReason: 'length', totalTokens: 0 };
        }
        if (isOutputParseError(err)) return { malformed: true, stopReason: 'invalid_output', totalTokens: 0 };
        throw normaliseOpenAIError(err, req.what);
      }
    });
  }
}

function normaliseOpenAIError(err: unknown, what: string): SupervisorError {
  if (err instanceof OpenAI.AuthenticationError) {
    return new SupervisorError('OpenAI rejected the API key. Check OPENAI_API_KEY / openai.api_key.', 'auth', err);
  }
  if (err instanceof OpenAI.RateLimitError) {
    return new SupervisorError('OpenAI rate limit reached and retries were exhausted. Try again shortly.', 'rate_limit', err);
  }
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new SupervisorError(`Timed out waiting for the model to ${what}.`, 'timeout', err);
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new SupervisorError(`Could not reach the OpenAI API to ${what}.`, 'connection', err);
  }
  if (err instanceof OpenAI.APIError) {
    return new SupervisorError(`OpenAI API error while trying to ${what}: ${err.message}`, 'api', err);
  }
  return unexpected(err, what);
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  private readonly client: Anthropic;

  /** @param client injected only by tests. */
  constructor(
    apiKey: string,
    readonly model: string,
    client?: Anthropic,
    private readonly options: ProviderOptions = {},
  ) {
    this.client = client ?? new Anthropic({ apiKey, maxRetries: 3, baseURL: options.baseUrl ?? DEFAULT_ANTHROPIC_URL });
    noteCreated(this);
  }

  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    if (this.options.offline === true) refuseOffline('Anthropic', req.what);
    return validated(req, 'Anthropic (' + this.model + ')', async () => {
      try {
        const response = await this.client.messages.parse(
          {
            model: this.model,
            max_tokens: req.maxTokens,
            system: anthropicSystem(req.system),
            messages: [
              req.image === undefined
                ? { role: 'user', content: req.user }
                : {
                    role: 'user',
                    content: [
                      { type: 'image', source: { type: 'base64', media_type: req.image.mime, data: req.image.base64 } },
                      { type: 'text', text: req.user },
                    ],
                  },
            ],
            output_config: { format: zodOutputFormat(req.schema) },
          },
          { timeout: req.timeoutMs },
        );
        const parsed = response.parsed_output ?? undefined;
        // input_tokens counts only the uncached part, so the cached parts are
        // added back: the total (and the spend estimate) means what it did.
        const cacheRead = response.usage.cache_read_input_tokens ?? 0;
        const cacheWrite = response.usage.cache_creation_input_tokens ?? 0;
        return {
          ...(parsed === undefined ? {} : { value: parsed }),
          stopReason: response.stop_reason ?? 'unknown',
          totalTokens: response.usage.input_tokens + cacheRead + cacheWrite + response.usage.output_tokens,
          ...tokenSplit(response.usage.input_tokens, response.usage.output_tokens),
          ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        };
      } catch (err) {
        if (isOutputParseError(err)) return { malformed: true, stopReason: 'invalid_output', totalTokens: 0 };
        throw normaliseAnthropicError(err, req.what);
      }
    });
  }
}

function normaliseAnthropicError(err: unknown, what: string): SupervisorError {
  if (err instanceof Anthropic.AuthenticationError) {
    return new SupervisorError(
      'Anthropic rejected the API key. Check anthropic.api_key in vigyl.config.json.',
      'auth',
      err,
    );
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new SupervisorError(
      'Anthropic rate limit reached and retries were exhausted. Try again shortly.',
      'rate_limit',
      err,
    );
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new SupervisorError(`Timed out waiting for Claude to ${what}.`, 'timeout', err);
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new SupervisorError(`Could not reach the Anthropic API to ${what}.`, 'connection', err);
  }
  if (err instanceof Anthropic.APIError) {
    return new SupervisorError(`Anthropic API error while trying to ${what}: ${err.message}`, 'api', err);
  }
  return unexpected(err, what);
}

function unexpected(err: unknown, what: string): SupervisorError {
  if (err instanceof SupervisorError) return err;
  return new SupervisorError(
    `Unexpected failure while trying to ${what}: ${err instanceof Error ? err.message : String(err)}`,
    'unknown',
    err,
  );
}

// ---------------------------------------------------------------------------
// Plain HTTP, for the providers without an SDK here (Month 16)
// ---------------------------------------------------------------------------

/** A model reply bigger than this is refused, not read. */
export const LLM_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ERROR_DETAIL_CHARS = 200;

interface ModelHttpCall {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  offline: boolean;
  /** "Ollama (llama3.1)": for messages. */
  label: string;
  what: string;
  /** Values that must never appear in an error message. */
  secrets?: string[];
  /** What to check on HTTP 401/403. */
  authHint?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Input and output tokens, only when the vendor reported both as numbers. */
function tokenSplit(input: unknown, output: unknown): { inputTokens?: number; outputTokens?: number } {
  if (typeof input !== 'number' || typeof output !== 'number') return {};
  return { inputTokens: count(input), outputTokens: count(output) };
}

function printableOnly(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  return out;
}

/** The server's own explanation (Ollama: "model 'x' not found"), short, printable and redacted. */
function errorDetail(text: string, secrets: readonly string[]): string {
  let detail = '';
  try {
    const body = asRecord(JSON.parse(text));
    const error = body['error'];
    if (typeof error === 'string') detail = error;
    else if (typeof asRecord(error)['message'] === 'string') detail = asRecord(error)['message'] as string;
    else if (typeof body['message'] === 'string') detail = body['message'];
  } catch {
    detail = '';
  }
  for (const secret of secrets) if (secret !== '') detail = detail.split(secret).join('[redacted]');
  detail = printableOnly(detail).trim().slice(0, ERROR_DETAIL_CHARS);
  return detail === '' ? '' : ': ' + detail;
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > LLM_MAX_RESPONSE_BYTES) throw new RangeError('too large');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > LLM_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RangeError('too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One JSON request to a model server: the URL rule again (https, or http to
 * this machine), offline mode again, no redirects (one would carry the prompt
 * and the key somewhere else), a timeout and a size cap.
 */
export async function modelHttp(call: ModelHttpCall): Promise<unknown> {
  const problem = modelEndpointProblem(call.url);
  if (problem !== '') throw new SupervisorError('The ' + call.label + ' URL ' + problem + '.', 'api');
  if (call.offline && !isLoopbackUrl(call.url)) refuseOffline(call.label, call.what);
  const secrets = call.secrets ?? [];

  const controller = new AbortController();
  // Not unref'd: the request below waits on it.
  const timer = setTimeout(() => controller.abort(), call.timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(call.url, {
        method: call.method,
        headers: {
          Accept: 'application/json',
          ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(call.headers ?? {}),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new SupervisorError('Timed out waiting for ' + call.label + ' to ' + call.what + '.', 'timeout', err);
      }
      throw new SupervisorError('Could not reach ' + call.label + ' to ' + call.what + '. Is it running?', 'connection', err);
    }

    let text: string;
    try {
      text = await readCapped(response);
    } catch (err) {
      if (controller.signal.aborted) {
        throw new SupervisorError('Timed out waiting for ' + call.label + ' to ' + call.what + '.', 'timeout', err);
      }
      if (err instanceof RangeError) {
        throw new SupervisorError(call.label + ' sent a reply larger than ' + LLM_MAX_RESPONSE_BYTES + ' bytes.', 'api');
      }
      throw new SupervisorError('Could not read the reply from ' + call.label + '.', 'connection', err);
    }

    const status = response.status;
    if (status === 401 || status === 403) {
      throw new SupervisorError(
        call.label + ' rejected the credentials (HTTP ' + status + ').' + (call.authHint ? ' Check ' + call.authHint + '.' : ''),
        'auth',
      );
    }
    if (status === 429) throw new SupervisorError(call.label + ' rate limited the request (HTTP 429). Try again shortly.', 'rate_limit');
    if (status < 200 || status >= 300) {
      const detail = errorDetail(text, secrets);
      throw new ModelHttpStatusError(call.label + ' error (HTTP ' + status + ') while trying to ' + call.what + detail + '.', status, detail);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new SupervisorError(call.label + ' did not answer with JSON.', 'api');
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Ollama
// ---------------------------------------------------------------------------

/**
 * A local Ollama server: POST /api/chat with `format` set to the JSON schema
 * (Ollama 0.5+ constrains decoding to it). Small local models still drift, so
 * the answer is validated like every other.
 */
export class OllamaProvider implements LlmProvider {
  readonly name = 'ollama' as const;
  readonly local: boolean;
  private readonly baseUrl: string;

  constructor(
    readonly model: string,
    baseUrl: string = DEFAULT_OLLAMA_URL,
    private readonly options: ProviderOptions = {},
  ) {
    this.baseUrl = trimBase(baseUrl);
    this.local = isLoopbackUrl(this.baseUrl);
    noteCreated(this);
  }

  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const label = 'Ollama (' + this.model + ')';
    if (req.image !== undefined) refuseImage(label);
    return validated(req, label, async () => {
      const reply = asRecord(
        await modelHttp({
          url: this.baseUrl + '/api/chat',
          method: 'POST',
          body: {
            model: this.model,
            stream: false,
            format: jsonSchemaOf(req),
            options: { temperature: 0, num_predict: req.maxTokens },
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.user },
            ],
          },
          timeoutMs: req.timeoutMs,
          offline: this.options.offline === true,
          label,
          what: req.what,
        }),
      );
      const content = asRecord(reply['message'])['content'];
      const stopReason = typeof reply['done_reason'] === 'string' ? reply['done_reason'] : 'stop';
      const totalTokens = count(reply['prompt_eval_count']) + count(reply['eval_count']);
      const split = tokenSplit(reply['prompt_eval_count'], reply['eval_count']);
      if (stopReason === 'length') return { stopReason: 'length', totalTokens, ...split };
      if (typeof content !== 'string' || content.trim() === '') return { malformed: true, stopReason, totalTokens, ...split };
      return { text: content, stopReason, totalTokens, ...split };
    });
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible servers (LM Studio, vLLM, llama.cpp, hosted gateways)
// ---------------------------------------------------------------------------

/**
 * Any server that speaks OpenAI's /chat/completions. The request is the one
 * OpenAIProvider sends (the same strict json_schema response_format, built by
 * the same helper), but it goes through modelHttp rather than the OpenAI SDK:
 * the SDK follows redirects and its errors name OPENAI_API_KEY, both wrong for
 * a server the operator chose.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly name: ProviderName = 'openai_compatible';
  protected readonly title: string = 'OpenAI-compatible server';
  /** A loopback base URL: the model runs here, so its calls cost nothing (features 175-176). */
  readonly local: boolean;
  private readonly baseUrl: string;
  /** Part 3 feature 175: the mode in use; auto steps down once per rejection. */
  private mode: Exclude<SchemaMode, 'auto'>;
  private readonly auto: boolean;

  constructor(
    readonly model: string,
    baseUrl: string,
    private readonly apiKey: string = '',
    private readonly options: ProviderOptions & { keyName?: string; schemaMode?: SchemaMode } = {},
  ) {
    this.baseUrl = trimBase(baseUrl);
    this.local = isLoopbackUrl(this.baseUrl);
    const mode = options.schemaMode ?? 'auto';
    this.auto = mode === 'auto';
    this.mode = mode === 'auto' ? 'json_schema' : mode;
    noteCreated(this);
  }

  /** The mode the next request uses (json_schema, json_object or prompt). */
  get schemaMode(): Exclude<SchemaMode, 'auto'> {
    return this.mode;
  }

  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const label = this.title + ' (' + this.model + ')';
    if (req.image !== undefined) refuseImage(label);
    return validated(req, label, async () => {
      for (;;) {
        const mode = this.mode;
        try {
          return await this.ask(req, label, mode);
        } catch (err) {
          const next = mode === 'json_schema' ? 'json_object' : mode === 'json_object' ? 'prompt' : undefined;
          if (!this.auto || next === undefined || !formatRejected(err)) throw err;
          logger.warn('The model server rejected the response format; asking with the schema in the prompt instead', {
            model: label,
            from: mode,
            to: next,
            status: (err as ModelHttpStatusError).status,
          });
          this.mode = next;
        }
      }
    });
  }

  private async ask<S extends z.ZodType>(req: StructuredRequest<S>, label: string, mode: Exclude<SchemaMode, 'auto'>): Promise<Attempt> {
    const system = mode === 'json_schema' ? req.system : req.system + NL + NL + schemaInstruction(req);
    const reply = asRecord(
        await modelHttp({
          url: this.baseUrl + '/chat/completions',
          method: 'POST',
          headers: this.apiKey === '' ? {} : { Authorization: 'Bearer ' + this.apiKey },
          body: {
            model: this.model,
            temperature: 0,
            max_tokens: req.maxTokens,
            stream: false,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: req.user },
            ],
            ...(mode === 'json_schema'
              ? { response_format: openAiResponseFormat(req) }
              : mode === 'json_object'
                ? { response_format: { type: 'json_object' } }
                : {}),
          },
          timeoutMs: req.timeoutMs,
          offline: this.options.offline === true,
          label,
          what: req.what,
          secrets: [this.apiKey],
          ...(this.options.keyName === undefined ? {} : { authHint: this.options.keyName }),
        }),
      );
      const choices = reply['choices'];
      const choice = asRecord(Array.isArray(choices) ? choices[0] : undefined);
      const message = asRecord(choice['message']);
      const usage = asRecord(reply['usage']);
      const totalTokens = count(usage['total_tokens']);
      const split = tokenSplit(usage['prompt_tokens'], usage['completion_tokens']);
      const finish = typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : 'unknown';
      if (typeof message['refusal'] === 'string' && message['refusal'] !== '') return { stopReason: 'refusal', totalTokens, ...split };
      if (finish === 'length') return { stopReason: 'length', totalTokens, ...split };
      const content = message['content'];
      if (typeof content !== 'string' || content.trim() === '') return { malformed: true, stopReason: finish, totalTokens, ...split };
      return { text: content, stopReason: finish, totalTokens, ...split };
  }
}

/** For a server without json_schema: the schema goes in the system prompt. */
function schemaInstruction<S extends z.ZodType>(req: StructuredRequest<S>): string {
  return 'Answer with one JSON object and nothing else: no prose, no code fence. It must match this JSON Schema (' +
    req.schemaName + '):' + NL + JSON.stringify(jsonSchemaOf(req));
}

/** LM Studio's local server (Developer tab, "Start server"): OpenAI-compatible on :1234/v1. */
export class LmStudioProvider extends OpenAICompatibleProvider {
  override readonly name: ProviderName = 'lmstudio';
  protected override readonly title: string = 'LM Studio';

  constructor(model: string, baseUrl: string = DEFAULT_LMSTUDIO_URL, apiKey = '', options: ProviderOptions = {}) {
    super(model, baseUrl, apiKey, options);
  }
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

const GEMINI_DEPTH = 16;

/**
 * Gemini's responseSchema is an OpenAPI subset: no $ref, no additionalProperties,
 * no const, enums of strings only, nullable instead of a null type. Translate
 * what it can express and drop the rest; validated() enforces the full schema.
 */
export function toGeminiSchema(node: unknown, root: Record<string, unknown> = asRecord(node), depth = 0): Record<string, unknown> {
  const schema = asRecord(node);
  if (depth > GEMINI_DEPTH) return { type: 'STRING' };
  const ref = schema['$ref'];
  if (typeof ref === 'string') {
    const parts = ref.startsWith('#/') ? ref.slice(2).split('/') : [];
    let target: unknown = root;
    for (const part of parts) target = asRecord(target)[part];
    return toGeminiSchema(target, root, depth + 1);
  }
  const out: Record<string, unknown> = {};
  if (typeof schema['description'] === 'string') out['description'] = schema['description'];

  const variants = Array.isArray(schema['anyOf']) ? schema['anyOf'] : Array.isArray(schema['oneOf']) ? schema['oneOf'] : undefined;
  if (variants !== undefined) {
    const real = variants.filter((v) => asRecord(v)['type'] !== 'null');
    const nullable = real.length < variants.length;
    if (real.length === 1) return { ...toGeminiSchema(real[0], root, depth + 1), ...out, ...(nullable ? { nullable: true } : {}) };
    return { ...out, anyOf: real.map((v) => toGeminiSchema(v, root, depth + 1)), ...(nullable ? { nullable: true } : {}) };
  }

  let type = schema['type'];
  if (Array.isArray(type)) {
    const real = type.filter((t) => t !== 'null');
    if (real.length < type.length) out['nullable'] = true;
    type = real[0];
  }
  const values = Array.isArray(schema['enum']) ? schema['enum'] : 'const' in schema ? [schema['const']] : undefined;
  if (values !== undefined && values.every((v) => typeof v === 'string')) {
    return { ...out, type: 'STRING', enum: values };
  }
  switch (type) {
    case 'object': {
      const properties = asRecord(schema['properties']);
      const converted: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(properties)) converted[key] = toGeminiSchema(value, root, depth + 1);
      const required = Array.isArray(schema['required'])
        ? schema['required'].filter((r): r is string => typeof r === 'string' && r in converted)
        : [];
      return {
        ...out,
        type: 'OBJECT',
        properties: converted,
        ...(required.length > 0 ? { required } : {}),
        propertyOrdering: Object.keys(converted),
      };
    }
    case 'array':
      return {
        ...out,
        type: 'ARRAY',
        items: toGeminiSchema(schema['items'], root, depth + 1),
        ...(typeof schema['minItems'] === 'number' ? { minItems: schema['minItems'] } : {}),
        ...(typeof schema['maxItems'] === 'number' ? { maxItems: schema['maxItems'] } : {}),
      };
    case 'integer':
      return { ...out, type: 'INTEGER' };
    case 'number':
      return { ...out, type: 'NUMBER' };
    case 'boolean':
      return { ...out, type: 'BOOLEAN' };
    default:
      return { ...out, type: 'STRING' };
  }
}

const GEMINI_REFUSALS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

/**
 * Google's Gemini API: models/<model>:generateContent with a responseSchema.
 * The key goes in the x-goog-api-key header, never the URL, so it cannot end up
 * in a log line that prints a URL.
 */
export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini' as const;
  private readonly baseUrl: string;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    baseUrl: string = DEFAULT_GEMINI_URL,
    private readonly options: ProviderOptions = {},
  ) {
    this.baseUrl = trimBase(baseUrl);
    noteCreated(this);
  }

  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const label = 'Gemini (' + this.model + ')';
    // Google's servers are never on this machine, whatever base_url says.
    if (this.options.offline === true) refuseOffline('Gemini', req.what);
    if (this.apiKey === '') throw new SupervisorError('GEMINI_API_KEY is not set in .env.', 'auth');
    return validated(req, label, async () => {
      const reply = asRecord(
        await modelHttp({
          url: this.baseUrl + '/models/' + encodeURIComponent(this.model) + ':generateContent',
          method: 'POST',
          headers: { 'x-goog-api-key': this.apiKey },
          body: {
            systemInstruction: { parts: [{ text: req.system }] },
            contents: [
              {
                role: 'user',
                parts: req.image === undefined ? [{ text: req.user }] : [{ text: req.user }, { inline_data: { mime_type: req.image.mime, data: req.image.base64 } }],
              },
            ],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: req.maxTokens,
              responseMimeType: 'application/json',
              responseSchema: toGeminiSchema(jsonSchemaOf(req)),
            },
          },
          timeoutMs: req.timeoutMs,
          offline: false,
          label,
          what: req.what,
          secrets: [this.apiKey],
          authHint: 'GEMINI_API_KEY in .env',
        }),
      );
      const usage = asRecord(reply['usageMetadata']);
      const totalTokens = count(usage['totalTokenCount']);
      const split = tokenSplit(usage['promptTokenCount'], usage['candidatesTokenCount']);
      if (typeof asRecord(reply['promptFeedback'])['blockReason'] === 'string') return { stopReason: 'refusal', totalTokens, ...split };
      const candidates = reply['candidates'];
      const candidate = asRecord(Array.isArray(candidates) ? candidates[0] : undefined);
      const finish = typeof candidate['finishReason'] === 'string' ? candidate['finishReason'] : 'unknown';
      if (GEMINI_REFUSALS.has(finish)) return { stopReason: 'refusal', totalTokens, ...split };
      if (finish === 'MAX_TOKENS') return { stopReason: 'length', totalTokens, ...split };
      const parts = asRecord(candidate['content'])['parts'];
      const text = Array.isArray(parts)
        ? parts.map((part) => asRecord(part)['text']).filter((t): t is string => typeof t === 'string').join('')
        : '';
      if (text.trim() === '') return { malformed: true, stopReason: finish, totalTokens, ...split };
      return { text, stopReason: finish, totalTokens, ...split };
    });
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Every provider the daemon builds masks personal data on the way out
 * (data-mask.ts, feature 84). Given an agent name, its calls are also
 * counted and capped by llm.budget (llm-budget.ts, part 2 feature 113),
 * and observed (agent-observe.ts, part 3: telemetry spans, the trace
 * record, per-feature usage and latency). The observer sits outside the
 * budget so a refused call is seen too.
 */
export function createProvider(settings: LlmSettings, agent?: string, variant?: string): LlmProvider {
  // Part 3 features 192-193: residency and the approved-model list, outside the
  // mask so the request is classified as written (governance.ts). The one place.
  const raw = createUnmaskedProvider(settings);
  const governed = governedProvider(maskingProvider(raw), providerEndpoint(settings), raw);
  return agent === undefined ? governed : observedProvider(budgetedProvider(governed, agent), agent, variant);
}

/** The URL a provider built from these settings sends to. */
export function providerEndpoint(settings: LlmSettings): string {
  switch (settings.provider) {
    case 'anthropic':
      return settings.base_url ?? DEFAULT_ANTHROPIC_URL;
    case 'ollama':
      return settings.base_url ?? DEFAULT_OLLAMA_URL;
    case 'lmstudio':
      return settings.base_url ?? DEFAULT_LMSTUDIO_URL;
    case 'gemini':
      return settings.base_url ?? DEFAULT_GEMINI_URL;
    case 'openai_compatible':
      return settings.base_url ?? '';
    case 'openai':
    default:
      return settings.base_url ?? DEFAULT_OPENAI_URL;
  }
}

function createUnmaskedProvider(settings: LlmSettings): LlmProvider {
  const options: ProviderOptions = { offline: settings.offline === true };
  switch (settings.provider) {
    case 'anthropic':
      return new AnthropicProvider(settings.api_key, settings.model, undefined, { ...options, baseUrl: providerEndpoint(settings) });
    case 'ollama':
      return new OllamaProvider(settings.model, settings.base_url ?? DEFAULT_OLLAMA_URL, options);
    case 'lmstudio':
      return new LmStudioProvider(settings.model, settings.base_url ?? DEFAULT_LMSTUDIO_URL, settings.api_key, options);
    case 'gemini':
      return new GeminiProvider(settings.api_key, settings.model, settings.base_url ?? DEFAULT_GEMINI_URL, options);
    case 'openai_compatible':
      if (settings.base_url === undefined) {
        throw new SupervisorError('openai_compatible needs a base_url in vigyl.config.json.', 'api');
      }
      return new OpenAICompatibleProvider(settings.model, settings.base_url, settings.api_key, {
        ...options,
        ...(settings.api_key_env === undefined ? {} : { keyName: settings.api_key_env }),
        ...(settings.schema_mode === undefined ? {} : { schemaMode: settings.schema_mode }),
      });
    case 'openai':
    default:
      return new OpenAIProvider(settings.api_key, settings.model, undefined, { ...options, baseUrl: providerEndpoint(settings) });
  }
}
