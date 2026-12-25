# Computer use (scaffold, off by default)

Some systems have no API: an old admin panel, a desktop tool, a cloud
console page with no endpoint behind it. The computer-use fallback is a
controlled GUI session that can click through those screens. It is the
**last resort**, after an API, an MCP server and the browser agent
([BROWSER-AGENT.md](BROWSER-AGENT.md)). It has the largest blast radius of
anything in Vigyl (board X-15).

This release is a **scaffold**. The controller, the recording, the
allow-list and the approval gate are built and tested with a fake driver.
**No desktop driver ships with Vigyl.** With none plugged in, nothing can
drive a screen.

```json
"computer_use": { "enabled": false, "allow_apps": ["Legacy Admin"], "max_steps": 25, "approval_timeout_seconds": 300 }
```

## What holds, whatever the driver

The controller is `GuiSession` in `packages/daemon/src/gui-session.ts`.

- **Allow-list.** A session drives only the apps in `computer_use.allow_apps`
  (exact names, case-insensitive). The app in front is checked before
  **and after** every step. If the session ends up anywhere else (a new
  window, a terminal), it closes. `focus_app` to an app that is not on the
  list is refused, without asking anyone.
- **Step cap.** Every attempted step counts, including refused and denied
  ones. At `max_steps` the session closes.
- **Every change asks first.** Only `observe`, `read_text`, `screenshot` and
  `scroll` (`READ_ACTIONS`) and switching to an allowed app are reads. Every
  click, every keystroke and all typing is a change. The step waits for a
  person's approval through `GuiApprovalGate`. The default gate,
  `GuiApprovalStoreGate`, is an `ApprovalStore`, so it is single use,
  expires, and only the session's owner may approve. Denied or expired means
  the step never runs.
- **Recorded.** Each step saves a screenshot before and after it into
  `.vigyl/recordings/gui/<session>/` (folders 0700, files 0600), plus one
  line in `steps.jsonl`. That line has the action, the target, the decision
  and where the session was. Typed text is never written down, only how
  long it was. Refused and denied steps are recorded too.

## The computer_use MCP server (design)

`GUI_TOOLS` lists the tools such a server would offer:

| Tool | Read-only | What it does |
|---|---|---|
| `gui_screenshot` | yes | screenshot of the session (recorded) |
| `gui_read_text` | yes | visible text of an element or the screen |
| `gui_navigate` | yes | browser only: an allow-listed address |
| `gui_click` | no (destructive) | asks first, unless it is a plain allow-listed link in the browser |
| `gui_type` | no (destructive) | always asks first |
| `gui_key` | no (destructive) | always asks first |

The annotations feed the ordinary tool gate. The controller asks again for
every change, whatever a server claims.

## Plugging in a driver

A driver implements `GuiDriver`:

```ts
interface GuiDriver {
  readonly kind: 'desktop' | 'browser';
  location(): Promise<{ app?: string; url?: string }>;
  screenshot(): Promise<Buffer>;              // PNG
  describe(target: string): Promise<GuiElementInfo | undefined>;
  perform(action: GuiAction): Promise<{ text?: string }>;
  close(): Promise<void>;
}
```

- `location()` must report the real foreground app. The allow-list depends
  on it, so a driver that cannot tell must report nothing. Nothing fails
  closed.
- `describe()` reports the element's role, whether it is in a form and
  whether a click would submit it. This only adds detail to the approval
  card. On the desktop every click asks first anyway.
- `perform()` is called only after the controller's checks and, for a
  change, after an approval.

A desktop automation library (an accessibility API binding, for example)
would sit behind this interface. Adding one is a separate change with its
own review. Its package must not have an install script, and it needs a live
test on a throwaway machine.

## Tests

`packages/daemon/src/gui-session.test.ts` checks:

- allow-list refusals (before a step, after a step, and on look-alike hosts);
- the step cap;
- the approval on submit (denied: never clicked; approved: clicked once;
  expired: nothing runs);
- the store gate's owner check;
- the recording (screenshots, `steps.jsonl`, no typed text, file modes).
