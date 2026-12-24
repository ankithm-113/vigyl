# Discord

Run Vigyl from a Discord server or DM with a slash command, and approve or deny
with buttons. It is off until you turn it on.

The daemon connects **out** to Discord's Gateway over a WebSocket, and slash
commands and button presses arrive on that connection. Nothing on your server
has to accept inbound connections, so no public URL or open port is needed.

## What it does

| You send | What happens |
|---|---|
| `/vigyl run <request>` | The request goes through the same command path as Telegram and Slack: the command policy, the approval gate, self-heal, history and the free tier. The reply edits Discord's "thinking..." message. |
| `/vigyl status` | The daemon's version, whether it is busy and how many approvals are pending (only you see it). |
| **Approve** / **Deny** | Shown when a request needs approval. Only the person who asked can press them. |

Output is sanitized (colour codes and control bytes removed, secrets redacted),
truncated from the front to fit Discord's 2,000 characters, and shown in a code
block it cannot break out of. No message from Vigyl can ping `@everyone` or
anyone else.

## Who may use it

- Only the Discord user ids in `allowed_user_ids`. Anyone else gets a reply that
  only they can see ("You are not allowed to use Vigyl here.") and nothing runs.
  Enabling Discord with an empty list is a config error.
- With `allowed_channel_ids` set, only in those channels (DMs included only if
  their channel id is listed).
- Approvals belong to the person who asked, as `discord:<user id>`. A press by
  anyone else is refused, and the daemon's approval store checks the same owner
  again, along with the expiry and single use.
- **Destructive requests cannot be approved in Discord.** Discord has no
  biometric check, so it may approve only `write`-risk requests. For a
  destructive one Vigyl shows only **Deny** and the line "approve it in the
  Vigyl app"; a forged Approve press is refused the same way and the request
  stays pending, and it is sent to the owner's paired app devices, which may
  approve it. The risk is read from every kind of approval (runbook steps, CI
  heals, Kubernetes playbooks, grants, schedules and workflow steps included),
  so none of them is refused just for being unknown. An Enterprise can lift this with
  `channels.chat_destructive_approval: true` (see
  [CONFIGURATION.md](CONFIGURATION.md#chat-channels-discord-and-teams) and
  [APPROVALS.md](APPROVALS.md#approvals-by-channel)).
- Ten commands a minute per person.

## Setup

1. Open the [Discord Developer Portal](https://discord.com/developers/applications),
   choose **New Application**, and name it (for example "Vigyl").
2. On **General Information**, copy the **Application ID**.
3. On **Bot**, choose **Reset Token** and copy the token. Under **Privileged
   Gateway Intents** leave everything **off**: Vigyl identifies with no intents at
   all, because slash commands and buttons need none.
4. On **OAuth2 > URL Generator**, tick the scopes **`bot`** and
   **`applications.commands`**, and the bot permissions **Send Messages** and
   **Use Slash Commands**. Open the generated URL and add the bot to your server.
5. Find your own user id: in Discord, **User Settings > Advanced > Developer
   Mode** on, then right-click your name and **Copy User ID**. Do the same for a
   channel (**Copy Channel ID**) if you want to pin one, and for the server
   (**Copy Server ID**) if you want `/vigyl` to appear instantly in that server.
6. Put the token in `.env` (never in `vigyl.config.json`; a token there is
   refused):

   ```bash
   DISCORD_BOT_TOKEN=<the bot token>
   ```

7. Add to `vigyl.config.json`:

   ```json
   "discord": {
     "enabled": true,
     "application_id": "<application id>",
     "guild_id": "<server id, or empty for a global command>",
     "allowed_user_ids": ["<your user id>"],
     "allowed_channel_ids": []
   }
   ```

8. Restart the daemon (`vigyl stop`, `vigyl start`). The log says
   `Discord channel started`. If the token is wrong it says why, and Telegram and
   the rest keep running.

A global command (no `guild_id`) can take up to an hour to appear in Discord the
first time; a server command appears at once.

## How the connection behaves

- It sends heartbeats at the interval Discord asks for. A heartbeat that is not
  acknowledged means a dead connection: Vigyl closes it and resumes.
- After a drop it **resumes** the session (so events are not lost), with an
  exponential backoff from 1 second up to 60 seconds. When Discord says the
  session cannot be resumed, it identifies again.
- A bad token or invalid intents (close codes 4004, 4010 to 4014) stop the
  channel with an error in the log instead of retrying forever.
- A reply edits the interaction's message for up to 15 minutes (Discord's limit
  on an interaction token). A command that runs longer is posted in the channel
  instead, which needs the bot's **Send Messages** permission there.

## Troubleshooting

| Symptom | Check |
|---|---|
| `could not register the /vigyl command` | `DISCORD_BOT_TOKEN` and `application_id` belong to the same application. |
| `closed the connection with code 4004` | The token was reset or mistyped. Reset it and update `.env`. |
| `/vigyl` does not appear | Without `guild_id` it can take an hour. Was the bot invited with `applications.commands`? |
| "You are not allowed to use Vigyl here." | Your user id is not in `allowed_user_ids`. |
| "Vigyl does not take commands in this channel." | The channel is not in `allowed_channel_ids`. |
| Approve is missing | The request is destructive: approve it in the Vigyl app, or deny it here. |
