# Session recordings and replay

Vigyl can record what each command printed, and what each dashboard terminal
session showed, as [asciinema v2](https://docs.asciinema.org/manual/asciicast/v2/)
`.cast` files, and replay them in the terminal or on the local dashboard.

Recordings are **off by default**. A recording holds every byte of a command's
output, which is exactly where secrets turn up.

## Turn it on

In `vigyl.config.json`:

```jsonc
"recordings": {
  "enabled": true,
  "retention_days": 30,   // delete recordings last written longer ago than this
  "max_mb": 500,          // keep the folder under this; the oldest go first
  "terminal": true        // also record dashboard terminal sessions
}
```

Restart the daemon (`vigyl stop && vigyl start`).

## What is recorded

- **Every command run.** Each time the executor runs a command (each self-heal
  attempt is its own run), its PTY output is written to
  `<workspace>/.vigyl/recordings/<id>.cast` as it arrives. The recording is
  tagged with who asked (the same owner key as the history: a Telegram chat,
  a device, `dashboard:local`, `saml:<email>`, ...).
- **Dashboard terminal sessions** (`terminal: true`). One `.cast` per browser
  session of the dashboard terminal: each request (`> ...`), the progress
  lines, the output and the result, as the page showed them.

Each `.cast` has a `<id>.json` beside it with the exit code, the length and
the owner. Both files are `0600`; the folder is `0700`.

A command's result carries `recordingId` (the recording of its last run), on
the app's WebSocket result frames (`payload.data.recordingId`) and on the
dashboard terminal's result event, so a client can open it.

## Redaction happens before the disk

Every chunk goes through the same scrubber as the daemon log, **before** it is
written: the token patterns (Anthropic, OpenAI, Slack, Telegram bot tokens,
webhook secrets) and every value resolved from a vault at run time
([VAULTS.md](VAULTS.md)).

A secret can arrive split across two PTY chunks. The recorder holds back the
end of each chunk that could still be the start of a secret (an unfinished run
of token characters, and the last few characters when a vault value is
registered) and writes it with the next chunk, so the split secret is
redacted whole. The title (the command) is redacted too.

What redaction cannot know: a secret with no recognisable shape that did not
come from a vault. If a command prints one, it is in the recording. Keep
recordings off on machines where that matters, or keep `retention_days` short.

## Replay

```
vigyl recordings list                 # newest first
vigyl recordings show <id>            # details and the recorded text
vigyl recordings play <id> --speed 2  # replay at the recorded pace (pauses capped at 2 s)
vigyl recordings export <id> --out build.cast   # a copy (0600), never overwrites
```

`play` and `show` remove **every** escape sequence before writing to your
terminal: colours, cursor moves, title changes, and clipboard writes (OSC 52)
among them, so a hostile recording cannot reach your clipboard or retitle your
window. For colours, export the file and play it with `asciinema play`.

On the dashboard (`vigyl dashboard`), **Recordings** lists them and each one
opens a minimal player: Play/Pause, Restart, Show all and a speed choice. The
dashboard has no terminal emulator, so the player is plain text: the server
removes escape sequences and redacts once more before the page sees a byte,
and the page only adds text nodes. The player follows the rest of the
dashboard: 127.0.0.1 only, the Host check, the login cookie, and the events
API also needs the session's CSRF token. A SAML sign-in sees only its own
recordings.

## Rotation

- When a recording starts, files last written more than `retention_days` ago
  are deleted, then the oldest until the folder is under `max_mb`.
- A recording that is still being written is never deleted.
- One recording stops growing at a quarter of `max_mb` (at least 1 MB); its last
  event says `[recording stopped: size limit reached]`.

## Format

Plain asciinema v2: a header line

```json
{"version":2,"width":120,"height":40,"timestamp":1766224800,"title":"npm test","env":{"TERM":"dumb","SHELL":"vigyl"}}
```

then one `[seconds, "o", text]` line per output chunk. Any asciinema player can
read an exported file.
