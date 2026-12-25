# Launch — what to post, where, in what order

Everything below is final copy. Copy the block, paste it, post it. No editing
needed except where a line says `← CHOOSE`.

**The links to use everywhere:**

- repo: `https://github.com/ankithm-113/vigyl`
- npm: `https://www.npmjs.com/package/@vigylx/cli`
- release: `https://github.com/ankithm-113/vigyl/releases/tag/v0.1.0`

**Before posting:**

- [x] repo public, description + topics set, v0.1.0 released
- [x] npm 2FA back on, publish tokens deleted
- [x] demo GIF recorded and committed as `docs/demo.gif` (3.2 MB, 14s) — an `.mp4` of the same cut is better for X and Reddit
- [ ] `npm i -g @vigylx/cli` run once on a machine that has never seen Vigyl
- [x] GIF in the release body, release published as “Vigyl v0.1.0 — early beta”
- [x] X thread posted 2026-10-13 — next: HN a day later, Reddit a day after that

**Rule for every channel:** say it is an early beta tested by one person. The
honesty is the pitch. People can tell the difference between "I shipped a thing"
and "I shipped a thing and here is exactly where it breaks", and only one of
those gets a second look.

**Timing.** Post the X thread and Hacker News on a weekday morning US Eastern
(roughly 6:30–9:00pm IST). Be at your keyboard for the two hours after the HN
post — early comments decide whether it goes anywhere. Space Reddit a day later
so the threads do not compete.

---

## 1. X / Twitter — thread of 5

Post 1, attach the GIF:

```
I built a tool that lets me control my server from Telegram in plain English.

"run the tests" → runs them
"deploy to staging" → deploys
build fails? → it reads the error, patches the file, runs it again

No app. npm install + a Telegram bot.

npm i -g @vigylx/cli
```

Post 2:

```
The part I didn't expect: the first real run failed.

It was only shown the file at the top of the stack trace — the test file — so it
"fixed" the test instead of the bug. Confidently. With a pointless edit.
```

Post 3:

```
Four guards came out of that:

- follow imports from the failing file (3 hops)
- always send whole files, never an excerpt
- a patch may only touch a file the model saw in full
- reject a patch that changes nothing

Then it fixed a real typo in sindresorhus/ts-extras in 9 seconds.
```

Post 4:

```
Anything destructive stops and asks.

"deploy to production" → Approve / Deny buttons, every time.
Keyword rules are yours and apply regardless of what the model decided.
Patches are sandboxed to your workspace and backed up before any overwrite.
```

Post 5:

```
v0.1.0, early beta, AGPL-3.0. 424 tests.

Live testing so far is one laptop, one model (gpt-4o-mini), a handful of
scenarios. The README lists exactly what is unproven.

github.com/ankithm-113/vigyl
```

---

## 2. Hacker News — Show HN

Go to https://news.ycombinator.com/submit

**Title** (exactly this — "Show HN:" prefix matters):

```
Show HN: Vigyl – control your server from Telegram in plain English
```

**URL:**

```
https://github.com/ankithm-113/vigyl
```

**Then post this as the first comment on your own submission:**

```
Vigyl is a Node daemon that turns a Telegram message into one shell command,
runs it in a real PTY inside a sandboxed workspace, and streams the output back.
If the command fails it classifies the failure, shows the model the failing file
plus the local files it imports, and tries a patch — up to 3 retries, with a
backup before every overwrite. Anything destructive waits for an Approve/Deny
button press.

I built it over a month and the honest state is: 424 tests, and live testing on
one laptop against gpt-4o-mini. The first live self-heal run failed in a way I
found instructive — the model only ever saw the file at the top of the stack
trace, which for a failing assertion is the test file, so it edited the test
instead of the bug and reported success. Fixing that properly meant following
imports from the error location, always sending whole files rather than an
excerpt, and refusing any patch aimed at a file the model had not been shown in
full (otherwise "here is the complete corrected file" silently deletes whatever
it never saw).

The security boundary is deliberately not the LLM: path containment is enforced
at the executor with canonicalised paths, the approval keywords are the
operator's and apply regardless of what the model decided, and build output is
treated as untrusted input because any dependency's postinstall script can print
whatever it likes into the prompt.

npm i -g @vigylx/cli
AGPL-3.0, 424 tests.

Happy to be told where the design is wrong — particularly about handing an LLM
write access to a real repo at all.
```

### Answers to have ready (HN will ask these)

**"Why not just SSH?"**
```
Because this is for the phone. SSH on a phone is miserable, and the parts that
matter here — classify the failure, patch it, retry, ask before anything
destructive — are not things a shell does for you.
```

**"Isn't letting an LLM write files reckless?"**
```
Yes, which is why nothing the model returns is trusted. Paths are re-validated
at the executor against a canonicalised workspace root, files are backed up
before any overwrite, a patch may only target a file the model was shown in
full, and the loop is capped at 3 retries. I'll also say plainly: the command
blocklist is not a security boundary, it is a typo filter. What contains a
hostile command is the workspace confinement, running as non-root, and the
approval gate.
```

**"Why AGPL and not MIT?"**
```
Because I would rather someone's improvements come back than be absorbed into a
closed product. Use it, self-host it, modify it freely — the only obligation
kicks in if you run a modified version as a service for others. v0.1.0 went out
under MIT and stays MIT; AGPL starts at v0.1.1.
```

**"Why Telegram?"**
```
It is the interface I already have on my phone, with push notifications and
inline buttons for the approval gate, and nothing to install. A proper daemon
protocol and MCP are next.
```

---

## 3. Reddit

Two subreddits, same idea, different emphasis. Post a day apart.

### r/selfhosted — https://www.reddit.com/r/selfhosted/submit

**Title:**
```
I built a tool to run my server from Telegram in plain English — it also auto-fixes failed builds
```

**Body:**
```
No cloud service, no account, nothing phones home. It runs on your box with your
own API key.

npm i -g @vigylx/cli

- plain-English message → one shell command, run in a PTY, output streamed back
- build fails → it classifies the error, patches the file, retries (max 3)
- anything destructive → Approve/Deny buttons first
- confined to one workspace directory, every overwrite backed up
- health alerts for CPU, memory, disk and any HTTP/TCP service you list

Honest status: v0.1.0 early beta, live-tested by exactly one person (me) on
Windows against gpt-4o-mini. The README has a "what is not proven yet" section.

Would like feedback on whether the default approval keywords
(production/env/delete/migrate/push) match what you would actually gate.

https://github.com/ankithm-113/vigyl
```

### r/devops — https://www.reddit.com/r/devops/submit

**Title:**
```
Built a self-healing command runner you drive from Telegram — would like holes poked in the design
```

**Body:**
```
The loop: message → one shell command (schema-validated, not free text) → PTY
execution inside a sandboxed workspace → on failure, classify the error
(dependency missing / permission / network / build / test / syntax / config),
then show the model the failing file plus the files it imports and ask for a
patch. Max 3 retries, backup before every write, and a patch may only target a
file the model was shown in full.

Destructive commands hit a human-in-the-loop gate: inline Approve/Deny in
Telegram, with keyword rules owned by the operator rather than by the model.

npm i -g @vigylx/cli — v0.1.0, AGPL-3.0, early beta, 424 tests, live-tested
on one machine so far. Source: https://github.com/ankithm-113/vigyl

The design question I keep going back and forth on: should an agent be allowed
to edit more than one file per attempt? Right now it cannot, and the cases it
fails on are exactly the ones needing coordinated edits.
```

---

## 4. IndieHackers — https://www.indiehackers.com/new-post

```
Just shipped Vigyl v0.1.0 — 30 days from idea to a published npm package.

It lets you run your server from Telegram in plain English, and when a build
breaks it patches the file and retries. AGPL-3.0, free.

npm i -g @vigylx/cli
github.com/ankithm-113/vigyl

Three things I learned shipping it:

1. The first real run of the self-healing loop failed. Not crashed — it
   confidently "fixed" the wrong file, because it had only been shown the file
   at the top of the stack trace. Every guard in that loop now exists because a
   run went wrong, not because I designed it up front.

2. Testing inside the monorepo hid two bugs that a clean global install exposed
   in 30 seconds. Packaging is its own test surface.

3. Writing "what is not proven yet" in the README was uncomfortable, and is the
   part I would keep.
```

---

## 5. After posting (Days 27–28)

Answer every comment, issue and DM — GitHub issues is the channel the README
and these posts point at, so watch
<https://github.com/ankithm-113/vigyl/issues>. This is where v0.2.0 comes from.
Keep a running note in PROGRESS.md:

1. The 3 most common feature requests
2. The 3 most common setup problems
3. The one thing people say they love
4. What to cut for v0.2.0

Two answers to have ready:

- **"Does it work with Claude?"** Yes — set `ANTHROPIC_API_KEY` and leave
  `OPENAI_API_KEY` unset. Say plainly that the Anthropic path has not been run
  against a live key.
- **"Can I use it without Telegram?"** Not in v0.1.0. An MCP server so other
  agents can drive it is next — see `docs/MCP-ARCHITECTURE.md`.
- **"Can I contribute?"** Yes, issues and PRs. Be honest that it is one
  person's beta and the architecture may still move under them.

---
---

# v0.2.0 launch copy

Everything above is the v0.1.0 launch, some of which is still pending. This
section is for v0.2.0 and should only go out **after** it is published to npm.

**The one rule, unchanged:** it is an early beta tested by one person, and the
most interesting thing to say about this release is the feature that was
measured and then **not** shipped.

**Links:**

- repo: `https://github.com/ankithm-113/vigyl`
- release: `https://github.com/ankithm-113/vigyl/releases/tag/v0.2.0`
- benchmark: `https://github.com/ankithm-113/vigyl/blob/main/docs/SLM-BENCHMARK.md`

---

## 1. X / Twitter — thread of 5

Post 1 — attach a short clip of a service question being answered:

```
Vigyl v0.2.0 is out.

It already ran commands on your server from Telegram and fixed failed builds.
Now it answers questions about the services that server depends on.

"how many users signed up today?" — Firebase
"did CI pass on main?" — GitHub
"how many rows in users?" — Postgres

npm i -g @vigylx/cli
```

Post 2:

```
The part I cut is more interesting than the part I shipped.

The plan was a local Phi-3 classifying build failures on-device. 90% fewer API
calls, the roadmap said.

I built it, benchmarked it on real failures, and it was 36% accurate at 11
seconds a go.
```

Post 3:

```
Worse: every wrong answer came back at 0.8-0.9 confidence.

The design accepts a local answer above 0.7 and falls back to the cloud below
it. That gate would have accepted every single mistake.

A confidence score you cannot trust is not a safety mechanism.
```

Post 4:

```
So I deleted the premise and widened the regex rules instead.

They now answer the whole benchmark corpus correctly in 67 microseconds. No
model, no 2GB download, no GPU.

Sometimes the feature is the one you do not ship.
```

Post 5:

```
Also in v0.2.0: anything that writes goes through Approve/Deny first, and the
gate never asks the model whether its own request is safe — it reads the tool's
declared annotations and fails closed.

694 tests. AGPL-3.0. Still one person, one machine.

github.com/ankithm-113/vigyl
```

---

## 2. Hacker News — a follow-up, not another Show HN

A second Show HN for the same project within weeks reads badly. Post this as a
normal submission **only if the v0.1.0 Show HN got traction**; otherwise skip
HN for this release.

**Title:**

```
I benchmarked small local LLMs for build-error classification and shipped regex instead
```

**URL:**

```
https://github.com/ankithm-113/vigyl/blob/main/docs/SLM-BENCHMARK.md
```

**First comment:**

```
Context: Vigyl turns a Telegram message into a shell command and tries to fix
the build when it fails. Month 2 of the plan was to move failure classification
onto a local small model to cut API cost. This is what the measurements said.

The corpus splits into failures a regex rule set already names and failures it
cannot, and only the second half is benchmarked — measuring accuracy over
obvious "Cannot find module" errors would report a flattering number that means
nothing, since in production those never reach the model. A test enforces the
split and caught four mislabelled cases when I wrote it.

Llama 3.2 1B and Qwen2.5 1.5B both scored 36% on the 11 cases that mattered, at
11-16 seconds per answer on CPU. Phi-3 mini could not run at all on an 8 GB
machine: it refused a 4096 context, loaded at 2048, then spent 13 minutes
without finishing one classification while free memory fell to 0.2 GB.

The result that changed my mind was not the accuracy. Every one of the 14 wrong
answers came back at 0.8-0.9 confidence. The design gates on confidence >= 0.7
and falls back to the cloud below it, which only works if the model knows when
it is unsure. It does not, so the gate would have accepted every mistake.

Both models also defaulted to "build_error" while writing summaries that showed
they had understood the error correctly — one labelled a missing Postgres
database build_error and summarised it as "Database app_production does not
exist, causing an OperationalError". So I rewrote the prompt with explicit
label definitions. 36% before, 36% after, and slower.

I widened the rules instead. They answer the whole corpus correctly in 67
microseconds. Happy to be told what I measured wrong, particularly by anyone
who has made small models work for this on a GPU.
```

---

## 3. Reddit — r/LocalLLaMA

This release has a natural home that v0.1.0 did not. The benchmark is the post;
the tool is the footnote.

**Subreddit:** <https://www.reddit.com/r/LocalLLaMA/submit>

**Title:**

```
Benchmarked Llama 3.2 1B and Qwen2.5 1.5B on build-error classification: 36% accurate, and the confidence scores are unusable
```

**Body:**

```
I wanted local inference to replace a cloud API call for classifying build
failures in a devops tool I maintain. Here is what I measured on CPU, 8 GB RAM,
no GPU.

Corpus: 20 real build failures with known labels, split into the 9 a regex rule
set already names and the 11 it cannot. Only the second half is benchmarked —
in production the model never sees the first.

  regex rules      100% (9/9)     67 microseconds
  Llama 3.2 1B     36% (4/11)     11.6s median, 36.6s p90
  Qwen2.5 1.5B     36% (4/11)     16.0s median, 54.3s p90
  Phi-3 mini 4k    could not run

Phi-3 refused a 4096 context on this machine, loaded at 2048, then ran 13
minutes without finishing a single classification while free memory dropped to
0.2 GB.

The thing I did not expect: all 14 wrong answers across both models came back at
0.8-0.9 confidence. I was going to gate on confidence >= 0.7 and fall back to
the cloud below it. That gate would have accepted every mistake.

Both models defaulted to "build_error" for almost everything while writing
summaries that showed they understood the error. Adding explicit definitions of
each label to the prompt moved accuracy not at all: 36% before, 36% after.

Output was grammar-constrained the whole time (node-llama-cpp JSON schema
grammar), so this is not a parsing problem.

Full numbers and the corpus:
https://github.com/ankithm-113/vigyl/blob/main/docs/SLM-BENCHMARK.md

Genuine question for this sub: is 1-3B simply the wrong size for taxonomy
classification, or did I pick the wrong models? I would rerun this on a GPU if
someone thinks the result would change.
```

---

## 4. r/selfhosted and r/devops

**Still held for r/selfhosted** — their rules ask for production-ready, and this
is still an early beta tested by one person. That has not changed.

**r/devops** takes a short update comment in the weekly thread rather than a new
post:

```
Vigyl v0.2.0: it can now answer questions about Firebase, GitHub and Postgres
from the same Telegram chat, with anything that writes going through an
Approve/Deny gate first. The gate reads the tool's own declared annotations
rather than asking the model whether its request is safe, and fails closed.

Also shipped a benchmark explaining why the local-model feature was cut:
https://github.com/ankithm-113/vigyl/blob/main/docs/SLM-BENCHMARK.md

npm i -g @vigylx/cli — AGPL-3.0, still an early beta.
```

---

## 5. Answers to have ready

**"Why did you ship the benchmark for a feature you cut?"**
```
Because the measurement is more useful than the feature would have been. Plenty
of people are about to try the same thing, and the number that stopped me —
wrong answers at 0.9 confidence — is not in anybody's README.
```

**"Isn't an LLM choosing which tool to call just as risky as one writing files?"**
```
It would be if the model decided what is safe. It does not. The gate reads the
tool's own declared annotations and the operator's keyword rules, and fails
closed: a tool that does not declare itself read-only is gated, which caught a
real omission of mine the first time I ran it. A request that describes itself
as safe is exactly what an injected one would say, so nothing the model says
about its own request is consulted.
```

**"How is db_query read-only?"**
```
Not by reading the SQL. Every statement runs inside BEGIN TRANSACTION READ
ONLY, which Postgres enforces. There is a string check too, but it is
explicitly a typo filter — the guide I was following had only that, and against
a real database its version let a data-modifying CTE delete a row and
"SELECT 1; DROP TABLE users" drop a table.
```

**"Does it work without Telegram now?"**
```
Partly. There is a WebSocket interface on 8472 for the mobile app that is
coming, authenticated with HMAC over device id, timestamp and nonce. Telegram
is still the interface that exists today.
```

# v0.3.0 launch copy

**Post only once the builds in [docs/BUILDING-THE-APP.md](docs/BUILDING-THE-APP.md) exist; drop any store line whose link does not exist yet.**

This release adds a phone interface to the daemon, not a replacement for
Telegram. Keep the early-beta caveats. Start with the X thread, then Show HN
the next day, then Reddit a day later. Use the build guide for anyone who wants
to try it; replace link placeholders only with working links.

**Links:**

- repo: https://github.com/ankithm-113/vigyl
- build guide: https://github.com/ankithm-113/vigyl/blob/main/docs/BUILDING-THE-APP.md
- demo: [demo link]
- Android sideload: [APK link]
- iOS testing (if available): [TestFlight link]
- Google Play testing (if available): [Play Store link]

---

## 1. X / Twitter — thread of 5

Post 1 — attach a screen recording of the CMD and AGENTS tabs:

```
Vigyl v0.3.0 adds an iOS and Android app alongside Telegram.

Type "run the tests" from your phone and follow the output. The daemon still runs on your own machine, with your own model key.

Free, open source, AGPL-3.0.
```

Post 2:

```
Four tabs: CMD for commands and approvals, AGENTS for the four agents' actual state, HISTORY for past commands and SERVERS for switching between machines.

The agent view comes from actual daemon events.
```

Post 3:

```
Destructive commands stop and show the exact command before you approve.

Face ID or fingerprint, with passcode fallback. No screen lock, no approval. Deny never prompts.

The approval expires on the daemon's clock.
```

Post 4:

```
A limit worth being explicit about: the connection is plain WebSocket, not TLS. Use trusted Wi-Fi or a VPN.

Notifications for approvals, failures and successful heals are local. They work while the app is open or in the background, not fully closed.
```

Post 5:

```
Early beta. Build it yourself with EAS, or try the Android APK.

Android: [APK link]
iOS: [TestFlight link]
Google Play: [Play Store link]

The code and build guide:
https://github.com/ankithm-113/vigyl
```

---

## 2. Hacker News — Show HN

Submit the repo at <https://news.ycombinator.com/submit> once there is a
working build people can try.

**Title:**

```
Show HN: Vigyl, a self-hosted server companion for iOS and Android
```

**URL:**

```
https://github.com/ankithm-113/vigyl
```

**First comment:**

```
I started Vigyl as a way to run commands on my own machine from Telegram.
v0.3.0 adds a mobile app (Expo SDK 58 / React Native). Telegram still works.
The daemon runs on your machine with your OpenAI or Anthropic key.

A command's output streams into CMD. The AGENTS tab is the Digital Twin:
the Supervisor, Machine Peer, Monitor and MCP Guy each report their actual
state from daemon events. HISTORY shows past commands and SERVERS lets you
switch between machines.

The failed-build loop from v0.1.0 is still there. Classify the error, let
the model write a patch, retry up to three times. The classifier is a
regex rule engine with nine failure types; the cloud model only classifies
failures the rules cannot name. The rules answer all 20 cases in our
benchmark corpus correctly, in about 67 microseconds each. That is our
corpus, not every possible build failure.
There is no local model in the loop. Firebase, GitHub and Postgres are
available through MCP, read-only by default with approval for actions.

Destructive commands pause on an approval showing exactly what will run.
Approve asks for biometrics or the device passcode; a phone with no screen
lock cannot approve at all. Deny never prompts. An expired approval is not
sent.

The app signs its WebSocket connection using HMAC-SHA256. The pairing
secret stays in the phone's secure storage. This authenticates the client,
but the connection is not encrypted: use trusted Wi-Fi or a VPN. The daemon
binds localhost by default. Local notifications work while the app is open
or in the background, not once it is fully closed.

This is free, AGPL-3.0 and still an early beta. Build it with EAS:
Android can be sideloaded; iPhone device builds require a paid Apple
Developer account. Expo Go works for testing except Face ID.

Build guide:
https://github.com/ankithm-113/vigyl/blob/main/docs/BUILDING-THE-APP.md

Demo: [demo link]
Android APK: [APK link]
TestFlight: [TestFlight link]
Google Play: [Play Store link]

I'd like feedback on whether the agent view actually helps explain what
the daemon is doing, and what you tried that did not work.
```

---

## 3. Reddit — r/selfhosted

The self-hosted daemon is the story here, not the app's framework. As with
v0.2.0, hold this draft if the sub's current rules do not allow an early beta;
do not describe it as production-ready to get it posted.

**Title:**

```
Vigyl v0.3.0: a phone interface for a daemon running on your own server
```

**Body:**

```
I've been building Vigyl, a self-hosted daemon that takes commands in plain
English and streams their output. It used to have a Telegram interface only.
Now there is an iOS and Android app as well, and Telegram still works.

The four tabs cover commands and approvals, the live state of the daemon's
four agents, command history and switching between servers. Destructive
commands ask first and show the exact command; approval needs biometrics
or the passcode, and a phone with no screen lock cannot approve.

There is no hosted backend to sign up for. You run the daemon on your
machine with your own OpenAI or Anthropic key. Pairing uses a device ID and
secret stored in the phone's secure storage. The connection signs in with
HMAC, but it is plain WebSocket, not TLS. Use a trusted home network or VPN.

Notifications are generated on the phone, not pushed through a server.
They work while the app is open or in the background, not fully closed.

It's free, AGPL-3.0 and an early beta. Android APKs can be sideloaded;
you can also build it yourself with EAS.

Repo: https://github.com/ankithm-113/vigyl
Android: [APK link]
TestFlight: [TestFlight link]
Google Play: [Play Store link]

For those who manage a home server from a phone: what would you want to
see before trusting this on your own machine?
```

---

## 4. Reddit — r/reactnative

Choose r/reactnative rather than r/devops this time: the new work is the
Expo app and how it presents real daemon state. Check the current posting
rules before submitting.

**Title:**

```
An Expo SDK 58 app for a self-hosted daemon: live output, real agent state and local notifications
```

**Body:**

```
I've added a React Native / Expo SDK 58 app to Vigyl, a self-hosted daemon
that already had a Telegram interface.

The part I wanted to get right was the Digital Twin tab. Rather than
animate four agents on a timer, it shows the state the daemon actually
reports. CMD streams output and handles approvals, HISTORY lets you expand
past output, and SERVERS switches between machines.

For destructive commands, the phone shows the exact command and asks for
Face ID or fingerprint on approval, with passcode fallback. If the phone
has no screen lock, it cannot approve until one is set. Denying never prompts.
An approval can expire while the biometric prompt is open; the app does
not send the expired approval.

Notifications are local and deduplicated across reconnects. They work
while the app is open or in the background, not fully closed. There is no
push token. The device secret lives in SecureStore; the WebSocket connection
is signed with HMAC but not encrypted, so it is for trusted networks or VPNs.

The code is AGPL-3.0. This is an early beta. Expo Go works for testing
except Face ID; a native iPhone build requires a paid Apple Developer
account. Android can be built as an APK and sideloaded.

Repo: https://github.com/ankithm-113/vigyl
Demo: [demo link]

I'm interested in how others present live backend state on a phone,
especially when a connection will drop and reconnect.
```

---

## 5. Answers to have ready

**"Why no TLS?"**

```
TLS has not shipped; this release is intended for trusted networks or VPNs.
The connection is plain ws://. HMAC authenticates a device;
it does not encrypt the traffic. The daemon binds 127.0.0.1 by default and
warns when bound elsewhere. The app asks before connecting to a non-local
host, once per server and host. Use it on trusted home Wi-Fi or a VPN such
as Tailscale, not over the public internet. This is a real limitation,
not something authentication makes safe.
```

**"Why not Phi-3 or another small local model?"**

```
I tried that in v0.2.0. The small local models scored 36% on the cases
the rules could not yet answer and took 10-50 seconds per call; Phi-3 mini
could not run on the 8 GB test machine. The widened rules now answer all
20 cases in the benchmark corpus correctly, in about 67 microseconds. That is
a result on that corpus, not a promise of perfect accuracy. The cloud
model handles classification when the rules cannot. @vigylx/slm still
exists as an experiment, but no local model is in the loop.
```

**"Why local notifications only? Can I close the app?"**

```
The events already arrive from your own daemon. The app turns those into
local notifications without a push service or push token. You get an
alert once for an approval request, failed command or successful self-heal
while the app is open or in the background. If the app is fully closed,
you will not get an alert. Remote push is not in this release.
```

**"What if my phone has no screen lock?"**

```
Then it cannot approve destructive commands. The app says "Enable a
screen lock to approve this action." Without a lock there is nothing to
check, and an unlocked phone in someone else's hand should not be able to
run rm -rf on your server. Deny still works without any prompt. (The
v0.3.0 tag itself approved without a prompt; this changed right after.)
```

**"Is it on the stores?"**

```
Not yet. You can build the app yourself using docs/BUILDING-THE-APP.md.
Android APKs can be sideloaded. Native iPhone device builds need a paid
Apple Developer account; Expo Go works for testing except Face ID.
TestFlight and Google Play distribution are separate from building.
```

Update this last answer if distribution actually goes live; use the verified
link and say whether it is a testing track or a public store release.

# v0.4.0 launch copy

**Post only when all four v0.4.0 npm packages and the GitHub release are live, the billing server is deployed and checkout has passed test-mode and live checks, the Pro/Team prices and pricing page are live, and a tested Android build has a working download link.**

Keep the early-beta caveats. The four new integrations were tested against
the documented APIs offline; do not describe them as live-tested until the
real-token checks pass. Start with X, then the Hacker News follow-up, then
Reddit. Replace placeholders with working links; remove any unavailable store
line and identify a Play testing track as such. Keep the waitlist offer in
[docs/WAITLIST_CAMPAIGN.md](docs/WAITLIST_CAMPAIGN.md), with its separate
sending prerequisites and consent checks.

**Links:**

- repo: https://github.com/ankithm-113/vigyl
- release notes: [release URL]
- pricing: [pricing page URL]
- build guide: https://github.com/ankithm-113/vigyl/blob/main/docs/BUILDING-THE-APP.md
- demo: [demo link]
- Android sideload: [APK link]
- Google Play testing (if available): [Play Store link]

---

## 1. X / Twitter - thread of 5

Post 1 - attach a screen recording of the new features:

```
Vigyl v0.4.0: billing, four new cloud integrations and team invites.

Four months of building, four public npm packages, one self-hosted product.

Still early beta. AGPL-3.0.
```

Post 2:

```
Free: 100 commands/month by default, one device seat. The daemon enforces it.

Pro and Team unlock unlimited commands with a licence key. Default seats: Pro 1, Team 10.

Plans: [pricing page URL]
```

Post 3:

```
Seven MCP integrations now: Firebase, GitHub, Postgres, Vercel, Railway, Supabase and AWS CloudWatch.

Writes need approval. Supabase SQL and CloudWatch are read-only. The four new integrations were tested offline; live-token checks are pending.
```

Post 4:

```
Invite a teammate with a one-time token (24h expiry). Removing a device revokes its credentials. The app shows last seen, not live online status.

Device auth is signed with HMAC; the LAN connection is not TLS. Use trusted Wi-Fi or a VPN.
```

Post 5:

```
npm install -g @vigylx/cli
vigyl init
vigyl start

Try the Android app:
[APK link]
[Play Store link]

Code: https://github.com/ankithm-113/vigyl
```

---

## 2. Hacker News - follow-up

Default: post a follow-up in the original launch discussion rather than a
second Show HN. Only make another Show HN if Ankith decides otherwise.
Check the current submission rules before posting.

**Title (if a separate follow-up is appropriate):**

```
Vigyl v0.4.0: billing, seven MCP integrations and team invites
```

**Body / follow-up comment:**

```
Four months into building Vigyl, I've added the first billing limits and a
way for teammates to connect to the same self-hosted daemon.

The original idea is unchanged: a phone interface for commands in plain
English, with the daemon running on your own machine.

Free now has a monthly command limit (100 by default) and one device seat.
Pro and Team unlock unlimited commands with a validated licence key. There
is no server-count limit or paid-only MCP integration. The Android app has
a dismissible paywall when the free limit is reached.

Vercel, Railway, Supabase and AWS CloudWatch join Firebase, GitHub and
Postgres. The new four were tested against the documented APIs offline;
real-token checks are still pending. Writes need approval, environment
variable values are not returned by Vercel, and Supabase SQL and CloudWatch
are read-only.

Team invitations are one-time tokens that expire after 24 hours. The team
screen shows last seen rather than pretending to know who is online.
Removing a device revokes its credentials and disconnects it.

The daemon classifies failures with its own precise fast-path rules (nine
failure types plus unknown). The optional local model package is not the
default: our benchmark measured the small models at about 36% accuracy
and 10-50 seconds per call.

This is still an early beta: HMAC authenticates devices, but the app's LAN
connection is not encrypted. Use a trusted network or VPN.

Repo (AGPL-3.0): https://github.com/ankithm-113/vigyl
Release: [release URL]
Plans: [pricing page URL]
Android: [APK link]
Google Play testing: [Play Store link]

I'd like to hear whether the command and seat limits make sense for small
teams, and what you would want verified before using the new integrations.

- Ankith
```

---

## 3. Reddit - r/selfhosted

Check the current posting rules, including early-beta and self-promotion
rules. Hold the draft if it does not fit.

**Title:**

```
Vigyl v0.4.0: team invites and seven integrations for a self-hosted daemon
```

**Body:**

```
I've been building Vigyl, a self-hosted daemon for commands from a phone.
This release adds teams, four cloud integrations and the first paid plans.

The daemon enforces a free allowance of 100 commands a month by default,
with one device seat. Pro and Team unlock unlimited commands; other
features, including the integrations, are not gated by plan. The daemon
runs on your machine, and licence activation uses a separate billing
server over HTTPS.

Vercel can list deployments and environment variable names (not values),
Railway can show services and deployments, Supabase can run read-only SQL,
and CloudWatch can show alarms, metrics and logs. Firebase, GitHub and
Postgres were already there. Writes need approval. The four new servers
have offline tests against the documented APIs; live checks are pending.

For teams, a one-time invite expires after 24 hours. There are admin and
member roles. Removing a device revokes its credentials and ends its
connection. The team view shows last seen, not online status.

The code is AGPL-3.0. It's early beta, and the app-to-daemon connection
still uses plain WebSocket with HMAC device authentication. There is no
TLS yet, so it's for trusted networks or a VPN.

Repo: https://github.com/ankithm-113/vigyl
Release: [release URL]
Android APK: [APK link]
Google Play testing: [Play Store link]
Plans: [pricing page URL]

For those of you running services at home: what would you need to see
before letting a teammate connect to your daemon?
```

---

## 4. Answers to have ready

**"What exactly is limited on Free?"**

```
100 commands per month by default (configurable in billing.free_command_limit)
and one device seat. The allowance resets monthly; an approval for an
already-counted command and a busy refusal do not consume another command.
Pro/Team unlock unlimited commands. Pro defaults to one seat, Team to ten,
but the licence determines the number. Pending invites count against seats.
There is no server-count limit, MCP gating or plan-specific dashboard.
```

**"How do I pay or activate a licence?"**

```
See [pricing page URL] for current prices. The app has a dismissible plans
screen; Servers -> PLANS opens it even if you haven't hit the free limit.
Use vigyl license status and vigyl license activate <key>. The daemon
validates the key against the billing server over HTTPS only.
```

**"Are the new integrations live-tested?"**

```
They were tested against the documented APIs offline. Live checks with
real tokens are still pending. All tool results are fenced as untrusted
data. Vercel redeploy, Railway deploy, GitHub workflow triggers and issue
creation need approval. Supabase SQL and CloudWatch are read-only; the
CloudWatch least-privilege IAM policy is in docs/CONFIGURATION.md.
```

**"Is team access secure?"**

```
Invites are one-time, expire after 24 hours and are stored only as hashes.
Redeeming one issues HMAC device credentials. Members cannot invite or
remove other devices, the last admin cannot be removed, and removal revokes
the credentials and drops the connection. This is authentication, not
transport encryption. There is no TLS on the LAN connection; the app asks
for consent per host and before sending an invite over plain HTTP. Use a
trusted network or VPN, not the public internet.
```

**"Does a local model classify failures?"**

```
Not by default. Classification uses the daemon's fast-path rules matching
specific error strings: nine failure types plus unknown. Our benchmark
measured the small local models at about 36% accuracy, taking 10-50 seconds
per call. @vigylx/slm is optional. See docs/SLM-BENCHMARK.md.
```

**"Which package do I install, and where is the app?"**

```
Run npm install -g @vigylx/cli, then vigyl init and vigyl start.
@vigylx/daemon is a library; @vigylx/slm and @vigylx/mcp-servers are also
public npm packages. @vigylx/billing-server is private, not on npm.

Android is the store path: use [APK link] or [Play Store link] if available.
The Play link is for testing unless a public release has actually gone live.
iPhone testing is via Expo Go from source only. There is no native iPhone
distribution build.
```

Update download answers only after the build and its distribution link are
verified. The APK and Play internal testing are pending at drafting time.

---

# v0.5.0 launch copy

## 0. Before posting

- [ ] All four public v0.5.0 packages are on npm.
- [ ] The v0.5.0 GitHub release is out.

For anything that links to vigyl.dev or mentions buying a plan, both
of these must also be true.

- [ ] The website is deployed and working at vigyl.dev.
- [ ] The billing server is live and Stripe has passed an end-to-end test
  from checkout through licence delivery and activation.

Once npm and GitHub are live, the X thread and both Reddit posts can go
out with just the GitHub link. Product Hunt needs a working site, so it
waits until vigyl.dev is live.

---

## 1. X / Twitter - thread of 5

Counts include line breaks and the full URL as written.

Post 1 (224 characters)

```
I like starting a build from my phone. Reading 200 lines of compiler output on it is another story.

I just released Vigyl v0.5.0. You can run commands on your server from your phone and read the output later on your laptop.
```

Post 2 (217 characters)

```
Run vigyl dashboard on the machine running Vigyl. It prints a login link for 127.0.0.1:8473.

You can read past commands and their output, with secrets redacted. If the daemon is on another machine, use an SSH tunnel.
```

Post 3 (228 characters)

```
I added Slack commands too. They're off by default. You choose which Slack member IDs can run commands. If a command needs approval, only the person who asked can approve it.

I haven't tested this in a real Slack workspace yet.
```

Post 4 (215 characters)

```
I built Datadog and PagerDuty integrations, bringing the total to nine. Every write needs approval, even acknowledging an incident. A monitor mute has to expire.

I haven't tested either one with a real account yet.
```

Post 5 (215 characters)

```
Still early beta. The phone connection has no TLS yet. Use a trusted network or VPN.

Android from source, iPhone via Expo Go.

npm install -g @vigylx/cli
vigyl init
vigyl start

https://github.com/ankithm-113/vigyl
```

---

## 2. Hacker News - follow-up

Use the body as a follow-up in the original discussion. For a separate
follow-up, use the title below. Vigyl has already had its Show HN.

**Title**

```
Vigyl v0.5.0 adds a local dashboard and Slack commands
```

**Body**

```
When I first posted Vigyl here, it was a Telegram bot. The daemon still
runs on your machine. These days I can type "run the tests" on my phone
and watch the output there.

When a build fails, I want to see the command and the compiler output
side by side with my editor. That's harder to do on a phone.

In v0.5.0, run vigyl dashboard to get a login link. It opens a read-only
page on 127.0.0.1:8473 with past commands and their output. Vigyl redacts
secrets. If the daemon is on another machine, I use an SSH tunnel.

I also added Slack commands and two MCP servers, Datadog and PagerDuty.
Every write through either integration needs approval. That includes
acknowledging an incident. I've built all three, but I haven't tested
Slack in a real workspace or the other two with real accounts yet.

Still early beta. The daemon sends your request to OpenAI or Anthropic.
The phone connection has no TLS yet. Use a trusted network or a VPN.

https://github.com/ankithm-113/vigyl (AGPL-3.0)

If you let people run commands from chat, which actions do you require
a second person to sign off on?

- Ankith
```

### Answers to have ready

**Can anyone in the Slack channel run a command or approve mine?**

```
Slack is off by default. You have to put each member's Slack ID on the
allow-list. You can also pin the workspace and restrict commands to
specific channels. Socket Mode means there's no inbound port to open.

Only the person who asked can approve the action with the Slack buttons.
That's confirmation by the requester. It doesn't give you a second
reviewer.
```

**What does the model see?**

```
The daemon sends your request to OpenAI (gpt-4o-mini by default) or
Anthropic. For self-heal, it also sends the error output and the files
involved. For example, if a TypeScript build fails, the model can see
the failing file and the local files it imports. Vigyl can try a patch
and rerun the build up to three times.
```

**Why no TLS yet?**

```
I've kept the app connection scoped to a trusted network or VPN for this
beta. I haven't added TLS. HMAC authenticates the device, but anyone who
can read the traffic can see the commands and output. I wouldn't expose
the app port to the internet.
```

**Why a local dashboard instead of a hosted one?**

```
I wanted to read a long build log in a browser. The daemon already has
the history, so I can serve it on loopback without putting a copy on
another server. The page can't run commands. For remote access I can
reuse SSH.
```

**Have you used Slack, Datadog and PagerDuty with real accounts?**

```
No. All three are built. I still need to try the approval buttons in a
real Slack workspace and test Datadog and PagerDuty with real accounts.
One limit I already know about is that Datadog may reject event posts
for new organisations because its v1 events API is closed to them.
```

---

## 3. Reddit

### r/selfhosted

**Title**

```
I added a read-only dashboard on 127.0.0.1 to Vigyl, my self-hosted server tool
```

**Body**

```
I built Vigyl to run commands on my server from my phone. With v0.5.0
I can start the tests on my way out the door and read the full output
in a browser when I get back.

Run vigyl dashboard on the host to get a login link. You only need it
once per browser session. The page listens on 127.0.0.1:8473 only.
It shows past commands and their output with secrets redacted. You
can't run commands from it.

If your server is headless, open an SSH tunnel first and use the link
on your laptop. The dashboard is on by default. Set dashboard.enabled
to false to turn it off.

I also added Slack. You bring your own Slack app and keep the Slack
keys in your .env. Socket Mode means you don't have to forward a port.
Slack is off by default. You choose which member IDs can run commands.
I haven't tested this in a real Slack workspace yet.

One thing to know about self-hosting Vigyl is that the daemon calls
OpenAI or Anthropic with your request. If it tries to fix a code error,
the model also sees the error output and the files involved.

Early beta, AGPL-3.0. The phone connection has no TLS yet, so stick to
a trusted network or VPN.

https://github.com/ankithm-113/vigyl

If you run a headless box at home, how do you usually get to pages that
only listen on localhost?
```

### r/devops

**Title**

```
Would you require approval to acknowledge a PagerDuty incident from a phone?
```

**Body**

```
Say I'm away from my desk and a monitor keeps firing. I'd like to check
the metric, see who's on call and acknowledge the incident from my phone.
I want a chance to stop before that last step.

I'm building Vigyl, a daemon you run on your server and control from
your phone. It's in early beta. I built two MCP integrations for v0.5.0
and haven't tested either with a real account yet.

In Datadog you can read metrics, monitors and incidents. Posting an event
or muting a monitor always needs approval. A mute can last from one minute
to seven days. There's no way to leave it muted indefinitely.

In PagerDuty you can list services, check incidents and see who's on call
(names only). Acknowledging, resolving or creating an incident always
needs approval.

That's every write across both integrations. In the app you approve
with your fingerprint or Face ID. The app connection has no TLS yet,
so use a trusted network or VPN.

https://github.com/ankithm-113/vigyl

Would you put the same approval step on acknowledging an incident as
you would on resolving it? I'm curious how that works on your rotation.
```

---

## 4. Product Hunt - Post only after vigyl.dev is live

**Tagline (43 characters)**

```
Run commands on your server from your phone
```

**Description (224 characters)**

```
Ask Vigyl to run the tests. Watch the output on your phone and approve destructive commands with your fingerprint or Face ID. The daemon runs on your server. A new read-only dashboard lets you look up past runs in a browser.
```

**Maker's first comment**

```
Hey, I'm Ankith. My first version of Vigyl was a Telegram bot. I wanted
to type "run the tests" on my phone and see what happened on my server.

The phone is fine for a pass or fail. For a long stack trace I want
my laptop. So in v0.5.0 I added a local, read-only dashboard. Run
vigyl dashboard on the host and follow the login link to see past
commands and their output in a browser.

I also built Slack commands and integrations for Datadog and PagerDuty.
I haven't tested Slack in a real workspace or either integration with
a real account yet.

It's an early beta. The daemon calls OpenAI or Anthropic. The app
connection has no TLS yet, so use a trusted network or VPN. Build the
Android app from source or use Expo Go on iPhone.

The code is AGPL-3.0. The free tier includes 100 commands a month.

https://github.com/ankithm-113/vigyl

What's the first command you'd want to run from your phone?
```

**Topics**

Developer Tools, Open Source, Productivity

---

## 5. Waitlist email - launch announcement

Send only to people who opted in. Exclude unsubscribed addresses, verify
the sender and reply-to, and test the unsubscribe link before sending.

**Send day** — Day 0

**From and reply-to** — Ankith <[sender address]>

**Subject** — Vigyl v0.5.0 is out - read build output in your browser

**Body**

```
Hey,

You signed up for Vigyl a while back. I just released v0.5.0.

You can ask Vigyl to run the tests from your phone. Now, when you get
back to your desk, you can run vigyl dashboard and read the output in
your browser. The page is read-only and runs on your own machine.

I also built Slack commands and integrations for Datadog and PagerDuty.
I haven't tried Slack in a real workspace or tested Datadog and PagerDuty
with real accounts yet.

The free tier includes 100 commands a month.

To get started, run these in your project directory on the machine
where you want Vigyl to run.

npm install -g @vigylx/cli
vigyl init
vigyl start

The README walks you through connecting your phone.

https://github.com/ankithm-113/vigyl

Build the Android app from source or use Expo Go on iPhone. The app
connection has no TLS yet, so use a trusted network or VPN.

It's still an early beta. If you try it, reply and tell me the first
thing that didn't work the way you expected.

- Ankith

Unsubscribe — [unsubscribe link]
```

# v0.6.0 launch copy

## 0. Before posting

- Enterprise checkout only works once vigyl.dev, the billing server and the two
  Enterprise prices in Stripe are live. Until then, offer a call, not a link to buy.
- Do not promise an SLA or uptime: Vigyl runs on the customer's own servers.
- Send each message yourself, one person at a time. Only write to people who have
  already talked to you about Vigyl (replies, issues, waitlist sign-ups).

## 1. Enterprise outreach - direct message

Replace the parts in brackets. Keep it short; send it from your own account.

```
Hi [name], thanks for [trying Vigyl / your issue / joining the waitlist].

v0.6.0 is out, with an Enterprise plan for teams:
- unlimited seats and commands for your on-call team
- signed webhooks, so Zapier, n8n or Make can trigger Vigyl
- a local web terminal, with the same approval checks as the phone
- priority email support (I answer it myself)

Vigyl runs on your own servers; destructive commands still need an approval.
If your team handles incidents from Slack or a phone, would a 15-minute call be useful?

Ankith
```

Who to send it to: people who already use or asked about Vigyl and work in a team
of roughly 5 to 50 engineers. Not cold lists.

## 2. X / Twitter - one post

```
Vigyl v0.6.0 is out.

- a terminal in the local dashboard, same approvals as the phone
- signed webhooks: Zapier, n8n or Make can run Vigyl requests
- an Enterprise plan: unlimited seats, priority email support
- 24 pages of docs

npm install -g @vigylx/cli
https://github.com/ankithm-113/vigyl/releases/tag/v0.6.0
```

# v0.7.0 launch copy

## 0. Before posting

- Referral links and checkout work only once vigyl.dev, the billing server and the STRIPE_REFERRAL_COUPON coupon are
  live. Until then, post the release, not the referral offer.
- The referral link is in the customer portal (Sign in with GitHub), not in the app.
- Send emails and messages yourself, one at a time, only to people who already use Vigyl or have talked to you
  about it. No scraped lists. Every email needs a way to opt out.
- No SLA or uptime promise; Vigyl runs on the customer's own servers.

## 1. X / Twitter - one post

```
Vigyl v0.7.0 is out.

- vigyl analyze: point it at a log, get what broke and how to fix it
- on-call rotation: approvals go to whoever is on call
- PagerDuty incidents when self-heal gives up
- Datadog CPU/memory/load on your phone
- tested on ARM64 Linux (Raspberry Pi, Oracle Ampere)

npm install -g @vigylx/cli
https://github.com/ankithm-113/vigyl/releases/tag/v0.7.0
```

## 2. Referral email to paying customers (after the billing server is live)

Subject: Share Vigyl, get a month free

```
Hi [first name],

Vigyl now has a referral program.

When someone signs up through your link, they get 20% off for their first three
months. After their first payment, you get a credit worth one month of your plan
(up to 12 a year).

Your link is in the customer portal: [PUBLIC_URL]/portal (sign in with GitHub).

Thanks for being an early user.

Ankith

You are getting this because you have a Vigyl subscription. Reply "stop" and I
will not email you about this again.
```

## 3. Message to a team that already asked about Vigyl (Enterprise)

```
Hi [name], thanks for [your question about / trying] Vigyl.

v0.7.0 adds what on-call teams asked for:
- an on-call rotation: approvals go to whoever is on call
- a PagerDuty incident when Vigyl cannot fix something itself
- log analysis that says what broke and suggests a fix (it never runs it)

Enterprise is unlimited seats with priority email support (I answer it myself).
Vigyl runs on your own servers, and destructive commands still need an approval.

Would a 15-minute call be useful?

Ankith
```

# v2.0.0 launch copy

One set of posts for everything since v0.7.0 (v1.0.0 to v2.0.0). Posting each
version on its own would be noise; post this once.

## 0. Before posting

- Post the release, not prices or offers: checkout, referrals and the marketplace
  need vigyl.dev, the billing server and Stripe live first.
- Be exact about testing: every integration is built and tested against fakes of
  the real APIs; none has run against a real account yet. Do not write "works
  with" for anything you have not run yourself. After a live check, you can.
- No compliance claims: governance gives you records (who approved what, which
  model), not "EU AI Act compliant" or "SOC 2".
- No SLA or uptime promise; Vigyl runs on the user's own servers.
- Answer comments yourself. If someone finds a bug, say thanks and open an issue.

## 1. X / Twitter - one post

```
Vigyl v2.0.0 is out: an AI ops agent for your own servers, where a person
approves every change.

New since v0.7:
- Kubernetes, CI/CD, clouds, Datadog/Grafana/Prometheus
- incident investigation, runbooks, postmortems
- MCP + A2A: use it from Claude Desktop/Cursor, or from other agents
- autonomy levels you set per service (destructive always asks)
- local models (Ollama, llama.cpp, vLLM)

Open source, AGPL.
npm install -g @vigylx/cli
https://github.com/ankithm-113/vigyl/releases/tag/v2.0.0
```

## 2. Reddit (r/devops or r/selfhosted) - one post

Title: Vigyl 2.0: an open-source ops agent where a person approves every change

```
I build Vigyl, an open-source (AGPL) agent that runs on your own server. You
ask in plain English from a phone app, chat or the terminal; it proposes the
command, shows you exactly what will run, and waits for your approval.
Destructive actions can only be approved in the app, with your fingerprint.

2.0 is a big release. The parts I think matter most here:

- It reads freely and asks before every write. Autonomy is opt-in per service
  and action, starts at "suggest", only an admin can raise it, and one bad
  outcome lowers it. Destructive actions ask at every level.
- It attacks itself: a built-in red team runs prompt-injection and
  obfuscation scenarios against the approval gates. The first run found that
  `echo <base64> | base64 -d | sh` got through if the model was fooled. That
  is fixed and pinned in a test: hidden execution always asks now.
- Kubernetes, CI pipelines (GitHub Actions, GitLab, Jenkins and more), AWS/
  GCP/Azure, Datadog, Grafana, Prometheus, PagerDuty, about 60 MCP servers in all.
- It works with local models (Ollama, llama.cpp, vLLM, LM Studio) if you do not
  want anything to leave the box.
- MCP and A2A: drive it from Claude Desktop or Cursor, or let another agent
  send it tasks. A remote agent can never approve anything.

Honest status: every integration is tested against faithful fakes of the real
APIs; I have not run them all against real accounts yet. Bug reports welcome.

Repo: https://github.com/ankithm-113/vigyl
Install: npm install -g @vigylx/cli
```

## 3. Hacker News - follow-up comment on the original Show HN (not a new post)

```
Update, since a few people asked what happened next: Vigyl is at 2.0.

The design rule held: it reads on its own and asks a person before any change.
New is graduated autonomy (opt-in per service; destructive always asks), a red
team that runs attacks against the approval gates (it found a real bypass with
base64 piped into sh, now fixed), MCP/A2A support, local models, and an audit
trail that records which model proposed each action and who approved it.

Everything is tested against fakes of the real APIs; live checks are next.
Release notes: https://github.com/ankithm-113/vigyl/releases/tag/v2.0.0
```
