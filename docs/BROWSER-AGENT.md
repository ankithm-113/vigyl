# Browser agent for SaaS dashboards (off by default)

For a web dashboard you cannot reach through an integration (a billing
portal, a vendor console), the browser agent drives a dedicated Chrome over
the Chrome DevTools Protocol. It uses the same controller as computer use
([COMPUTER-USE.md](COMPUTER-USE.md)): allow-listed, step-capped, recorded,
and it asks before anything that changes something.

```json
"browser_agent": {
  "enabled": false,
  "debug_url": "http://127.0.0.1:9222",
  "allow_urls": ["https://billing.example.com/"],
  "max_steps": 25,
  "approval_timeout_seconds": 300
}
```

## Start a locked-down Chrome

Use a profile folder that only Vigyl uses. Never use your everyday profile:
everything you are signed in to there would be in reach.

```sh
google-chrome --user-data-dir="$HOME/.vigyl-browser-profile" \
  --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  --no-first-run --disable-extensions
```

Sign in to the dashboards you list in `allow_urls` in that window, by hand.

## What holds

- **Loopback only.** `debug_url` must be on 127.0.0.1, localhost or ::1.
  The WebSocket address Chrome returns from `/json/version` must be
  loopback too (`checkDebugUrl`), and redirects are not followed. A
  DevTools port on the network gives control of every signed-in tab.
- **Its own tab.** The agent opens a new `about:blank` tab and drives only
  that one. Downloads are denied for the whole browser.
- **Allow-list.** `allow_urls` entries are an origin and a path prefix:
  `https://billing.example.com/app/` allows `/app` and everything under it.
  It does not allow `/admin`, http, or `billing.example.com.evil.net`. A
  navigation outside the list is refused before DevTools hears of it. A
  click whose link leaves the list is refused. If a step lands outside the
  list (a redirect), the session closes.
- **Reads run, everything else asks.** Navigating within the list, reading
  text, screenshots, scrolling, and clicking a plain link (not in a form) to
  an allowed address all run. Any other click asks first: form submits,
  buttons in forms, any button, anything the page cannot describe. So do
  typing and key presses.
- **Fixed page scripts.** The page is read and clicked with five short
  scripts (`PAGE_SCRIPTS`). The only variable is a CSS selector, passed as a
  JSON string. The agent never runs a script of its own.
- **Page text is untrusted.** `read_text` goes through the injection shield
  and comes back fenced, marked suspicious when it tries to steer the model.
- **Recorded**: screenshots before and after each step, and `steps.jsonl`,
  under `.vigyl/recordings/gui/<session>/`.

## Where it lives

- `packages/daemon/src/browser-agent.ts`: `CdpConnection` (the `ws`
  package) and `CdpBrowserDriver` (a `GuiDriver`).
- `packages/daemon/src/gui-session.ts`: the decisions.
- `packages/daemon/src/browser-agent.test.ts` runs against a fake DevTools
  server. A submit needs approval, and a denied submit is never clicked.
  Navigation off the list is refused. A non-loopback WebSocket address is
  refused. A redirect off the list ends the session. Typing asks first.
  Page text is fenced.

Not wired to a chat command in this release. A session is started from code,
with an approval gate whose owner is the person who asked.
