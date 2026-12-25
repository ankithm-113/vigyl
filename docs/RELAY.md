# The relay

The relay lets the Vigyl app reach a daemon that sits behind NAT or a firewall,
from any network, without opening a port or running a VPN. The daemon dials
**out** to the relay over `wss://`; the phone connects to the same relay; the
relay copies frames between them.

The relay is untrusted by design. Every frame between the app and the daemon is
end-to-end encrypted with a key the relay never holds, so a compromised relay
can drop or delay traffic but cannot read or change commands, output or
approvals.

## What changed from the Month 10 guide

| The guide | Here |
|---|---|
| Claimed "the relay never sees command content, it forwards encrypted frames", but nothing encrypted anything | AES-256-GCM envelopes end to end, keys from the device secret (below) |
| Tokens in the query string (`?room=&token=`), which end up in proxy and access logs | `Authorization: Bearer` or the `Sec-WebSocket-Protocol` header; any URL with a query string is refused with 400 |
| One `RELAY_SECRET` signed every token, daemon and phone alike | Server credentials: HMAC with `RELAY_SIGNING_KEY`, issued only by the billing server. Client credentials: Ed25519, signed by each daemon's own room key. The relay can check both and mint neither |
| The cluster code imported the relay's token issuer on the client side | The relay package contains no issuer at all |

## Pieces

| Piece | Where | Does |
|---|---|---|
| Relay | `packages/relay` (private, deployed separately) | Rooms keyed by server id; caps; copies frames; `/health` |
| Billing server | `POST /relay/credential` | Trades a paid licence key for a 15-minute server credential |
| Daemon | `relay-client.ts`, `e2e.ts`, config `relay` | Dials out, reconnects with backoff, refreshes its credential, serves relayed phones through the same WebSocket handlers |
| App | `wsClient.ts`, `e2e.ts`, `aesGcm.ts` | A server entry "via relay" (relay URL + server id); envelopes |
| CLI | `vigyl relay status / enable / disable` | Edits `relay.*`, shows the connection state and server id |

## Authentication, step by step

1. **Daemon to billing server.** `POST /relay/credential` with
   `{ key, serverId, clientKey }` over TLS: the licence key (checked exactly as
   `/license/validate` checks it), the daemon's server id, and the public half
   of its Ed25519 room key (`.vigyl/relay-key.pem`, made on first use, 0600).
   The billing server derives the room id from the subscription and the server
   id (`HMAC(RELAY_SIGNING_KEY, subscription, serverId)`), so a licence can
   only ever open its own rooms, and answers with a credential:
   `base64url(claims) . base64url(HMAC-SHA256(RELAY_SIGNING_KEY, "vigyl-relay-server." + claims))`,
   claims `{ v: 1, room, role: "server", exp, ck }` where `ck` is the room key.
   Lifetime 15 minutes; rate limited 10 a minute per licence.
2. **Daemon to relay.** `wss://<relay>/connect` with
   `Authorization: Bearer <server credential>`. The relay verifies the HMAC and
   expiry, makes the daemon the room's server (a second one for the same room
   replaces the first) and answers `{ t: "ready", room }`. The daemon refreshes
   the credential over the open connection at two thirds of its life
   (`{ t: "refresh" }`); if it lapses, the relay closes the connection.
3. **Phone gets a client credential.** Over a connection that is already
   authenticated (on the LAN the first time), the app sends `/relay`. The
   daemon answers with `{ url, serverId, credential, expiresAt }`, where the
   credential is `{ v: 1, room, role: "client", sub: <deviceId>, exp }` signed
   with the room key (7 days). The app asks again on every connection, so the
   credential stays fresh. Only paired devices can get one.
4. **Phone to relay.** `wss://<relay>/connect` with
   `Authorization: Bearer <client credential>`. The relay checks the Ed25519
   signature against the `ck` of the server currently in that room, the room
   and the expiry. No server connected means no key, which means refused.
5. **Phone to daemon, through the relay.** The phone's first frame is
   `{ type: "auth", headers }`: the same four HMAC headers a direct connection
   sends (device id, timestamp, nonce, HMAC-SHA256 with the device secret).
   The daemon runs the same `authenticate` as for a direct connection (two-
   minute window, nonce cache, constant-time compare), and also requires the
   device to be the one the relay credential was issued to. A failure closes
   the phone with 4001.

## End-to-end encryption

After step 5 the daemon picks a random 32-byte **server nonce** and sends it
in the clear as `{ type: "e2e", v: 1, nonce }`. Both sides derive 64 bytes:

```
HKDF-SHA256(
  ikm  = device secret (UTF-8, the same bytes the HMAC uses as its key),
  salt = "vigyl-e2e-v1" LF clientNonce LF serverNonce,
  info = "vigyl-e2e-v1" LF deviceId LF timestamp)
```

The first 32 bytes are the app-to-daemon AES-256-GCM key, the last 32 the
daemon-to-app key. Every frame after that, both ways, is

```
{ "v": 1, "n": base64(12-byte nonce), "c": base64(ciphertext + 16-byte tag) }
```

with AAD `"vigyl-e2e-v1"`. The nonce is a direction byte (`C` or `S`), three
zero bytes and a 64-bit big-endian counter that starts at 0 for each
connection. The receiver refuses a counter it has accepted before, or one more
than 32 behind the highest it has accepted, and only moves its window after
the tag verifies. A frame that fails any check closes the channel (4002).

Why this is enough against the relay: it sees both nonces but not the device
secret, so it cannot derive either key. It cannot replay a frame (counters),
reflect one back (per-direction keys and the direction byte), or reuse a
captured handshake (the daemon's nonce cache refuses it, and a fresh server
nonce per connection gives fresh keys anyway).

**Direct LAN connections are unchanged** (no envelope), so older apps keep
working. The envelope is used only through the relay.

## What the relay can and cannot see

**Can:** room ids, the device id in each phone's credential, the handshake
(device id, timestamp, nonce, and an HMAC it cannot reuse), the server nonce,
connection times, frame sizes and timing, IP addresses.

**Cannot:** commands, output, approval ids or decisions, team or billing
replies, or any key that would open them. The tests check this directly: a
full run through the relay (a command and an approval) keeps every byte the
relay received and asserts that the command text, the output marker and the
frame types never appear in it.

## Limits

A phone's frame is passed on only when it is at least 1 KB under the frame cap,
so the relay's own wrapper can never take the daemon's copy over the cap (which
would close the whole room). A bigger frame closes only that phone, with 1009
and "Frame too large for the relay". Images through the relay are capped at
128 KB for this reason ([IMAGES.md](IMAGES.md)).

| Limit | Default | Setting |
|---|---|---|
| Frame size | 256 KB (closes with 1009) | code |
| Phones per room | 16 (429 at upgrade) | `MAX_CLIENTS_PER_ROOM` |
| Connections per IP | 32 (429 at upgrade) | `MAX_CONNECTIONS_PER_IP` |
| Idle phone | 10 minutes without a frame (4000) | `IDLE_TIMEOUT_SECONDS` |
| Ping | every 30 s; a connection that misses one is dropped | code |
| Rooms | 10,000 | code |

`GET /health` answers `{ "ok": true }` and nothing else: no counts, no room
ids. The relay logs connection events with a shortened room id and never a
frame, a credential or a URL.

## Running it

Environment only:

| Variable | |
|---|---|
| `RELAY_SIGNING_KEY` | Required, 32+ characters. The same value as the billing server's `RELAY_SIGNING_KEY` |
| `PORT` | Default 8080 |
| `HOST` | Default 0.0.0.0 |
| `TRUST_PROXY` | `1` behind Railway or Fly, so per-IP caps use the last `X-Forwarded-For` hop |
| `MAX_CLIENTS_PER_ROOM`, `MAX_CONNECTIONS_PER_IP`, `IDLE_TIMEOUT_SECONDS` | See the limits above |

The relay listens on plain HTTP and expects the host's proxy to terminate TLS:
the daemon refuses any relay URL that is not `wss://` (except
`ws://127.0.0.1`, for a relay on the same machine). Deploy files:
`packages/relay/railway.json` (Railway, the same pattern as the billing server)
and `packages/relay/Dockerfile`. Nothing is deployed yet.

Locally:

```
npm run build -w @vigylx/relay
RELAY_SIGNING_KEY=$(openssl rand -hex 32) PORT=9100 node packages/relay/dist/index.js
```

## Turning it on for a daemon

```
vigyl license activate <key>      # the relay needs a paid plan
vigyl relay enable                # wss://relay.vigyl.dev, or: vigyl relay enable wss://your-relay
vigyl stop && vigyl start
vigyl relay status                # connected, and this server's id on the relay
```

The LAN WebSocket (`ws.enabled`) can stay off; relayed phones are served by the
same handlers either way. In the app, add (or edit) the server with **RELAY**
set to the relay URL and **RELAY SERVER ID** to the id from `vigyl relay
status`. The first connection is made over the LAN address, where the daemon
hands the phone its relay credential; from then on the app connects through
the relay.
