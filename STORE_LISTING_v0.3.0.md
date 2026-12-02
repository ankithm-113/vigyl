# Vigyl v0.3.0 store listing

Paste the contents of each block, not its heading. The privacy summary is reference copy for privacy disclosures; the review notes are private submission copy, not part of the public description.

## App name (both stores; 30 characters max) - 5 characters

```
Vigyl
```

## Subtitle (App Store; 30 characters max) - 29 characters

```
Your servers, from your phone
```

## Short description (Google Play; 80 characters max) - 74 characters

```
Send commands to your own servers and follow their output from your phone.
```

## Long description (both stores; under 4,000 characters) - 2492 characters

```
Vigyl is a mobile companion to the Vigyl daemon running on your own machine. Type a command in plain English, such as "check disk usage" or "run the tests", and follow the output on your phone. Telegram still works alongside the app.

FOUR TABS
- CMD: type commands, watch live output and respond to approval requests.
- AGENTS: see what the Supervisor, Machine Peer, Monitor and MCP Guy are doing. The Digital Twin shows state from real daemon events.
- HISTORY: review past commands in six statuses, tap to expand their output or clear the history with confirmation.
- SERVERS: add more than one server, switch between them and delete a server with confirmation.

WHEN A BUILD FAILS
Vigyl classifies the failure, asks the model to write a patch and retries up to three times. A rule engine handles known errors first; the cloud model classifies only what the rules cannot. No local model is in the loop. A fix is not guaranteed.

CLOUD SERVICES
Query Firebase, GitHub and Postgres through the daemon's MCP integrations. These are read-only by default; actions require approval.

APPROVALS AND NOTIFICATIONS
Destructive commands pause for approval and show the exact command that will run. Approving uses Face ID or fingerprint, with the device passcode as fallback. A phone without a screen lock cannot approve until one is set; denying never prompts. If the approval expires while you confirm, it is not sent.

Local notifications tell you when approval is needed, a command fails or self-heal succeeds. Each is shown once, including across reconnects. They work while the app is open or in the background, not when fully closed. There is no remote push.

CONNECT YOUR OWN DAEMON
You need a running Vigyl daemon and your own OpenAI or Anthropic key. On the server, run vigyl device add "my phone". Enter the device ID and the one-time-displayed secret in the SERVERS tab. Each connection is signed with HMAC-SHA256 over the device ID, timestamp and nonce. The secret stays in the phone's secure keychain or keystore and is not sent over the connection.

The daemon listens on localhost by default and warns if it is bound elsewhere. Connections use plain WebSocket (ws://), not TLS. The app asks before connecting to a non-local host and remembers your choice per server and host. Use a trusted home network or a VPN such as Tailscale. Do not expose the daemon directly to the public internet.

Free, self-hosted and open source (AGPL-3.0). The daemon runs on your own machine, not a hosted Vigyl backend.
```

## Keywords (App Store; comma-separated; 100 characters max) - 96 characters

```
server,devops,selfhosted,terminal,monitoring,build,automation,github,firebase,postgres,websocket
```

## What's new (both stores; 500 characters max for Google Play, 4,000 for App Store) - 421 characters

```
v0.3.0 adds the iOS and Android app alongside Telegram: live command output, the Digital Twin agent view, command history and multiple servers. Approvals use Face ID, fingerprint or device passcode when configured. Local notifications cover approval requests, failed commands and successful self-heals. Notifications do not work when the app is fully closed. Connections use plain WebSocket; use a trusted network or VPN.
```

## Privacy summary (500-character editorial limit) - 461 characters

```
The app saves server names, addresses, device IDs, connection consent and secrets in the phone's secure keychain/keystore. Secrets are device-only. Command history and output are held in app memory. We collect nothing: no analytics, push tokens or hosted app backend. Commands and output travel between your phone and your daemon over unencrypted WebSocket. Your daemon may send data to your configured model provider or cloud services. Notifications are local.
```

## Support URL (255-character editorial limit) - 36 characters

```
https://github.com/ankithm-113/vigyl
```

## Review notes for Apple/Google (500-character editorial limit) - 370 characters

Before submitting, privately provide a reachable test daemon address and temporary pairing credentials to the reviewers.

```
A running Vigyl daemon reachable from the review device is required to see anything past SERVERS. On the server, vigyl device add "review phone" creates a device ID and secret. In SERVERS, add a server using the test daemon address, device ID and secret provided separately. The connection is plain WebSocket; use a trusted network or VPN. No hosted account is required.
```
