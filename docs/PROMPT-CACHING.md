# Prompt caching

Vigyl's prompts put what is stable (the rules, the command mappings, the tool
list) in the system prompt and what changes (the request, memory, recent
output, evidence) in the user message. Caching reuses the stable part. The
wording of every prompt is unchanged: only the request's structure is.

## Anthropic

The system prompt is sent as one text block marked
`cache_control: { "type": "ephemeral" }` (5 minutes), with the same text as
before. Anthropic renders tools, then system, then messages, so the user
message after the breakpoint is never part of the cached prefix.

A prefix shorter than the model's minimum is not cached and nothing fails:
`cache_creation_input_tokens` stays 0. The minimums (Anthropic's prompt
caching documentation, checked 2026-12-25) are 512 tokens for the newest
models, 1,024 for Claude Sonnet 4.5 and 4.6 and Opus 4.8, 2,048 for Opus 4.7
and Haiku 3.5, and 4,096 for Opus 4.5 and 4.6 and Haiku 4.5.

`llm.prompt_cache: false` sends the system prompt as the plain string again.

## OpenAI

OpenAI caches the start of a prompt automatically from 1,024 tokens. The
system message already comes first, so nothing changes in the request.

## What is recorded

`cache_read_input_tokens` and `cache_creation_input_tokens` (Anthropic) and
`usage.prompt_tokens_details.cached_tokens` (OpenAI) are added up per agent
in `.vigyl/llm-spend.json` and shown by `vigyl llm spend`:

```
supervisor: USD 0.01, 52340 tokens, 41 calls (prompt cache: 30720 read, 1210 written)
```

Cached tokens still count in the token total, so the spend estimate is an
upper bound, as before (cache reads are cheaper than the blended rate).

## Measured

On gpt-4o-mini (2026-12-25), with no earlier turns, six parses of three
probes ("where am I", "delete the notes folder", "restart the api", each
twice) gave the same answer both times (a refusal, a refusal and
`pm2 restart api`: the first two are the known refusals without earlier turns,
see MEMORY.md) and 0 cached tokens: the parse prompt is about 950 tokens,
under OpenAI's 1,024-token minimum. The OpenAI request is byte for byte what
it was (only the reply's usage is read now), so its outputs cannot have
moved. The Anthropic request shape is
checked with a fake transport in `prompt-cache.test.ts`; it has not been run
against the real Anthropic API here (no key on this machine), so the cache
hit numbers for Anthropic are still to be measured.
