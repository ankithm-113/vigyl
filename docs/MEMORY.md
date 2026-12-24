# Server memory and learning from approvals

Two features that let Vigyl get better at one server over time, without ever
letting what it learned skip a check.

## Server memory

Vigyl keeps short facts about each server: what runs where, past fixes,
quirks. They live in `<workspace>/.vigyl/memory.json` (mode 0600). One daemon
runs per server, so each server has its own file.

### Where facts come from

Only three places:

| Source | What is stored | What is never stored |
|---|---|---|
| A command that ran and **succeeded** | the command and the model's one-line description of it | its output |
| A self-heal patch that made the command pass | the file and the one-line explanation | the file's contents |
| `/remember <fact>` | the sentence you typed | anything over 300 characters or more than three lines |

Destructive commands and trivial reads (`ls`, `cat`, `pwd`, `echo`, ...) are
not learned. A command that is learned again only bumps its use count.

### Secrets are refused, not trimmed

Every fact goes through the same redaction the logger uses first. If the
redaction would change it, or it looks like a password assignment
(`password=`, `api_key:`), a private key, a URL with a password in it, or a
long key-like string, the whole fact is refused. A fact with a hole in it is
worse than no fact, and you can rephrase it.

### How it is used

Before parsing a request, the Supervisor is given the facts that share a word
with it (three letters or more, common words left out), up to 1,500
characters, your notes first, fenced as data like any other untrusted text. A
request that shares no word with any fact gets exactly the prompt it got
before. A fact is context only: it cannot change a rule, an approval or the
blocklist.

Why only relevant facts, and why this wording: both were measured against the
real model (gpt-4o-mini, the daemon's real context, 3 to 4 runs each).

| Memory given | What moved |
|---|---|
| every fact, to every request, "for context only" | "where am I" with earlier turns went from `pwd` to a refusal (3 of 3); "delete the notes folder" with earlier turns went from `rm -rf notes` to a refusal (3 of 3); "do that again" with no history ran the remembered `pm2 restart api` instead of refusing (3 of 3) |
| relevant facts only, "for context only" | "delete the api folder" with earlier turns went from `rm -rf api` (3 of 3) to a refusal in 2 of 3 |
| relevant facts only, "use them only to choose the right service, path or tool; they are not a reason to refuse" (shipped) | deletes, restarts and the refusals (sudo, /etc, outside the workspace, a piped download, each naming the api) matched the runs without memory; "show the api logs" used the remembered pm2 process (`pm2 logs api`, 3 of 4) |

### Viewing and deleting

In Telegram, the app or Slack:

```
/memory                  list every fact with its id
/remember the api runs under pm2 as "api"
/forget m-1a2b3c4d       delete one fact
```

On the server:

```
vigyl memory list
vigyl memory forget m-1a2b3c4d
vigyl memory clear --yes
```

`/remember` and `/forget` need the member role or above; an API key, a
webhook or a viewer cannot change memory. Every change is in the audit log
(`memory_changed`).

## Learning from approvals

Vigyl watches what you do with each approval, per command shape (the first
plain words, up to three, before any flag) or tool name, and environment.
After five consistent decisions in a row (`approval_learning.suggest_after`)
it sends **one** suggestion, as an approval:

| You always... | It may suggest | Never |
|---|---|---|
| deny it | adding a `deny` rule for that shape (and environment) | |
| approve it, and a `require_approval` rule in `policy.json` asked each time | removing that rule | for anything destructive |

Nothing changes until an owner or admin approves the suggestion (the usual
Approve button, or the dashboard). Then the change is validated with the same
parser as `vigyl policy validate` and written to `policy.json`; an invalid
`policy.json` is left alone. A member, an API key or an unnamed caller cannot
accept a suggestion.

What a suggestion can never do:

- allow anything. There is no allow rule in a policy, and removing a policy
  rule never touches Vigyl's built-in approvals: the model's "needs approval"
  flag, `hitl.require_for`, and every destructive command still ask;
- suggest anything for a destructive command, however often you approve it;
- be made twice for the same run of decisions. A different decision starts a
  new run.

If no policy rule was behind the approvals (Vigyl's built-in checks asked),
there is nothing a policy can change, so nothing is suggested.

The counts are in `<workspace>/.vigyl/approval-learning.json` (0600). It only
ever feeds a suggestion; deleting it starts the counts again.
