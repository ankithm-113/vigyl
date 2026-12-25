# Shell integration

After a command fails, press **Alt-v** and Vigyl explains what went wrong. It
talks to the daemon on this machine; no phone needed. Nothing is ever sent
until you press the key.

zsh, bash and fish on macOS and Linux. Windows is not supported (the snippets
skip themselves in MSYS and Cygwin shells).

## Set up

1. Turn on the REST API: `"api": { "enabled": true }` in `vigyl.config.json`,
   then restart the daemon ([API.md](API.md)). It listens on 127.0.0.1:8475.
2. Make a read-only key for the shell:

   ```bash
   vigyl shell setup
   ```

   It creates an API key with **only** `commands:read` (it can explain; it
   cannot run anything) and saves it to `~/.vigyl/shell-key`, mode 0600. The key
   is never printed. Revoke it like any key: `vigyl api-key list`, `vigyl
   api-key revoke <id>`.
3. Add the snippet to your rc file (it is plain text; read it first):

   ```bash
   vigyl shell init zsh  >> ~/.zshrc
   vigyl shell init bash >> ~/.bashrc
   vigyl shell init fish >> ~/.config/fish/config.fish
   ```

   Another key: `vigyl shell init zsh --key k` binds Alt-k.
4. Open a new shell. Run something that fails, press Alt-v.

## What it sends

| | Sent |
|---|---|
| Always | The last command line and its exit code. |
| Only with capture on | The last ~50 lines printed since the previous prompt. |
| Never | Anything automatically; your environment; files; history beyond the last command. |

The request goes to `POST /v1/commands/explain` on 127.0.0.1 only:
`VIGYL_API_URL` can change the port, and anything that is not `http` on
127.0.0.1 or ::1 is refused. The daemon classifies the failure with its own
rules, rates the command's risk from code, and asks the model for an
explanation with everything fenced as data. **Nothing is run.** The answer is
printed as text; the snippet never evaluates anything.

## Output capture (opt-in)

Set `VIGYL_SHELL_CAPTURE=1` **before** the snippet runs (above it in your rc
file). The snippet then makes a private temp file (`mktemp`, `chmod 600`) and
copies the shell's output into it with `tee`, and Alt-v sends the part since the
previous prompt (cleaned of terminal codes, last 50 lines).

Know the cost: with capture on, the shell's output goes through a pipe, so
programs see a pipe instead of a terminal on stdout and stderr. Colours may
turn off and full-screen programs (vim, top, less) can misbehave. That is why
it is off by default. fish does not support capture: it sends only the command
and exit code.

## The key file

`vigyl shell explain` (what the binding runs) reads the key from
`~/.vigyl/shell-key` or `VIGYL_SHELL_KEY_FILE`, and refuses it unless it is a
regular file (not a symlink), owned by you, with no group or other permission
bits (`chmod 600`).

## Troubleshooting

| Message | Fix |
|---|---|
| `No key file at ...` | `vigyl shell setup` |
| `... can be read by others` | `chmod 600 ~/.vigyl/shell-key` |
| `Could not reach the daemon` | Is it running (`vigyl status`) with `api.enabled`? |
| `This key does not have the scope` | The key needs `commands:read`. |
| `the last command succeeded` | Alt-v only explains a non-zero exit. |
