# Agent identity: which standards Vigyl uses, and why

Checked on 2026-12-25, before building part 3 features 135-140. The part 3
guide said its SPIFFE notes came from background knowledge, not research, so
each standard below was looked up first.

| Standard | Status found | Used? | How |
|---|---|---|---|
| OAuth 2.0 Token Exchange, [RFC 8693](https://datatracker.ietf.org/doc/rfc8693/) | Proposed Standard, January 2020 | Yes, its claims | `act` for delegation, `scope` as a space-separated string, `client_id` for the parent key. Vigyl does not run a token-exchange endpoint: it only issues tokens itself, so the claims are what matter. |
| JWT, RFC 7519 | Internet Standard track, stable | Yes | Compact JWS, three base64url parts. |
| Fully-specified algorithms, [RFC 9864](https://www.rfc-editor.org/rfc/rfc9864.html) | RFC, October 2025 | Yes | `alg: "Ed25519"`. RFC 9864 deprecates the polymorphic `EdDSA` of RFC 8037 because it does not say which curve is meant. |
| TOTP, RFC 6238, over HOTP, RFC 4226 | Informational and Proposed Standard, stable for over a decade | Yes | HMAC-SHA1, 30 s steps, 6 digits, ±1 step, each code used once. The test suite runs the RFC test vectors. |
| SPIFFE / SVID ([JWT-SVID](https://spiffe.io/docs/latest/spiffe-specs/jwt-svid/)) | A CNCF graduated project (since 2022). The spec lives in the SPIFFE repo, not at the IETF. An IETF draft (draft-ietf-oauth-spiffe-client-auth, -03, November 2026) builds on it, and it is still a draft | No | SPIFFE solves workload identity between many services through a SPIRE server, a trust domain and workload attestation. Vigyl is one daemon whose agents are code inside one process, so there is nothing to attest and no trust domain to join. The ids are `agent:<name>`, not `spiffe://` URIs. If a team runs SPIRE, an SVID could later be mapped onto an agent id. No SPIFFE library was added. |
| IETF WIMSE (workload identity in multi-system environments) | Working-group drafts (architecture -08, July 2026; workload credentials -03, October 2026). An AI-agent applicability draft exists, but as an individual draft | No | Still changing. Nothing here depends on it. |

## What that means in the code

- Keys: Ed25519 from `node:crypto` (`generateKeyPairSync('ed25519')`), stored
  as JWK (`x`, `d`) in owner-only files. No new dependency.
- Tokens: signed and verified by hand in `agent-tokens.ts`. The verifier checks
  that the header is exactly `{alg: "Ed25519", typ: "JWT", kid}` before it
  looks at the signature, so `alg: none` and HS256 confusion are not possible.
- Interop caveat: some JWT libraries do not know `Ed25519` yet, only `EdDSA`.
  A third party that opts in to delegation tokens (docs/AGENT-IDENTITY.md)
  needs a library that supports RFC 9864, or it can treat `Ed25519` as `EdDSA`
  with the Ed25519 curve, which is the same signature.
