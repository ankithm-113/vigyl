# Approved models

`governance.models` says which provider and model may see which kind of data. A call to a model
that is not on the list for the request's data class is **refused before it is sent** and written
to the audit log (`governance_decision`, `detail.rule: models`). Off by default.

It is checked in one place, `governedProvider()` (`packages/daemon/src/governance.ts`), which
`createProvider` wraps around every provider it builds. So it applies to every agent, plugin path
and integration that uses a model, without each one opting in: the supervisor and its fallback
chain, the reviewer, the analyzer and investigator, cost routing's cheap model, A/B candidates,
the budget's local fallback, the ops model, knowledge answers, panels and image diagnosis.

## Data classes

From least to most sensitive: `public`, `internal`, `confidential`, `secret`. A request's class
is the **most sensitive** of:

| Signal | Class |
|---|---|
| nothing else | `default_class` (internal) |
| an explicit label (`dataClass` on the request, or code running inside `withDataScope({ label })`) | that label |
| the catalog service the request is about (`withDataScope({ service })`) | `tier_classes[<tier>]`; a service the catalog does not list counts as tier 1 |
| the data mask would change the text (emails, cards, JWTs, your own rules), even when masking is off | `mask_hit_class` (confidential) |
| a token-shaped value or a registered secret (the logger's scrub) | `secret_hit_class` (secret) |

A label can raise the class but never lower what was detected. The class is decided on the
request as the caller wrote it, before masking, so a request that mentions a customer's email
counts as confidential even though the model would only see the masked form.

## Rules

```json
{
  "governance": {
    "models": {
      "enabled": true,
      "allow": [
        { "model": "ollama:*", "classes": ["public", "internal", "confidential", "secret"] },
        { "model": "openai:gpt-4o-mini", "classes": ["public", "internal"] },
        { "model": "anthropic:claude-*", "classes": ["public", "internal", "confidential"] }
      ]
    }
  }
}
```

`model` is `provider:model`, `provider:*`, `provider:<prefix>*` or `*:*`. A call is allowed when
at least one rule matches its provider and model and lists its class. A model no rule matches is
refused for every class.

With the rules above: a secret-bearing request may go only to a local Ollama model; a request
about a tier 1 service may go to Claude or Ollama but not to gpt-4o-mini; everyday requests may go
anywhere listed.

## Together with residency

Residency is checked first, then the model list. Both must allow the call. See
[DATA-RESIDENCY.md](DATA-RESIDENCY.md).

## What a refusal looks like

`The approved-model list (governance.models) refused a call to openai:gpt-4o-mini to explain a
command: openai:gpt-4o-mini is not approved for confidential data (default:internal, mask_hit).
Nothing was sent.`

The reasons list says which signals set the class. The router does not fall back on a refusal;
configure a model that is approved for the class instead.

## Limits

- Detection is pattern-based. A secret in a shape no pattern knows, or personal data the mask has
  no rule for, is not detected: label such requests, or add `data_mask.rules`.
- The class of a request about a service depends on the caller saying which service; requests
  that do not are classed by their text alone.
