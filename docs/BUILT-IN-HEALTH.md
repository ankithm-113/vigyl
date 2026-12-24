# Built-in server health

Vigyl watches the server it runs on with what the operating system already
has: no Datadog, no agent, no new package. A new install gets value on day
one.

| Feature | Chat | CLI | Dashboard |
|---|---|---|---|
| [Health snapshot](#health-snapshot) | `/health` | `vigyl health` | `/health` |
| [Uptime pings](#uptime-pings) | `/uptime` | `vigyl uptime` | `/health` |
| [Log search](#natural-language-log-search) | `/logs search <question>` | `vigyl logs search "<question>"` | |
| [Ports](#process-and-port-explorer) | `/ports`, `/ports stop <pid>` | `vigyl ports`, `vigyl ports baseline` | |
| [Service map](#service-map) | `/servicemap` | `vigyl service-map` | `/health` (SVG), `/health/map.json` |
| [Forecasts](#capacity-forecasts) | `/forecast` | `vigyl forecast` | `/health` |

Everything here only reads, except `/ports stop`, which only *asks*: it files
`kill <pid>` for approval and never runs it on its own. Every outside program
is started with an argument list, never through a shell. Where an OS has no
way to read something, the reply says "not available on this OS" instead of
showing a zero that looks like a reading.

The chat commands work from Telegram, Slack, the app, the dashboard terminal
and the other chat channels; the app shows each answer as a tool result.
Every CLI command takes `--json`. The CLI reads this machine directly and the
history files the daemon writes; it does not need the daemon running.

## Health snapshot

`/health` and `vigyl health` show, in one view:

- CPU busy % across all cores, and the core count
- memory in use
- disk use per mount
- the 1, 5 and 15 minute load average
- network in/out rate (two readings one second apart, loopback left out)
- the top 5 processes by CPU and by memory

| | Linux | macOS | Windows |
|---|---|---|---|
| Disk | `df -kP` | `df -kP` | `Win32_LogicalDisk` (PowerShell) |
| Load | `os.loadavg()` | `os.loadavg()` | not available on this OS |
| Network | `/proc/net/dev` | `netstat -ib` | `Get-NetAdapterStatistics` |
| Processes | `ps -A -o pid=,pcpu=,pmem=,rss=,comm=` | the same | `Get-Process` |

Memory and kernel filesystems (`tmpfs`, `devtmpfs`, `overlay`, snap loop
mounts) and macOS's system volumes other than `/System/Volumes/Data` are
left out of the disk list. On Windows `Get-Process` gives total CPU seconds,
not a percentage, so the CPU column shows seconds there.

## Uptime pings

The health monitor already probes each `monitor.services` entry every
`monitor.interval_seconds` and alerts, throttled, when one stops answering
(see [CONFIGURATION.md](CONFIGURATION.md#service-liveness-alerts)). Vigyl now
also keeps what those probes saw, in `.vigyl/uptime.json` (0600):

- the last 288 samples per service (a day at the default 5-minute interval):
  when, up or down, and the response time;
- one bucket per hour for the last 7 days: checks, how many were up, and that
  hour's p50 and p95.

`/uptime` and `vigyl uptime` show, per service, whether the last check was up,
the 24-hour p50/p95 and up % (from the samples), and the 7-day up % with an
approximate p50/p95 (from the hourly values). For an `https` url the
certificate is read on the spot, with the same TLS check
[cert-watch](CERT-WATCH.md) uses: days left, and whether it is trusted and
matches the name. `vigyl uptime` exits 1 when a service's last check was down.

## Natural-language log search

```
/logs search 500 errors from checkout in the last hour
vigyl logs search "nginx timeouts today"
```

The model never writes a command. It is shown your question and the list of
log sources the config already names, and answers with a structured query:

```json
{ "source": "watch:checkout", "since_minutes": 60, "level": "error", "contains": ["500"] }
```

Vigyl then checks every field and refuses the whole query when one is off:
a source not on the list, a window outside 1 minute to 7 days, more than 5
terms, or a term with anything but letters, digits, spaces and
`. _ - : / @ = # % + , ( ) [ ]`. A model that answers `; rm -rf /` gets the
search refused; nothing is read, and the command is not charged.

The sources are:

- each file in `analyze.paths`, and each `*.log` file directly inside a
  directory in `analyze.paths` (up to 20 per directory);
- each `analyze.watch.files` entry, by its name (`watch:<name>`);
- each journald unit in `builtin_health.log_search.units`.

Files are read with the same rules as `/analyze`: the real path (symlinks
resolved) must be inside the workspace, `analyze.paths` or a watch file, the
newest 5,000 lines and at most 4 MB are read, and a symlink is not followed
when the file is opened. journald is read with `journalctl -u <unit>
--no-pager -n 500 --since=-<N>min`, built by the same read-only command
builder `/investigate` uses.

The answer is the matching lines (newest 50 shown) with two lines of context
around each, terminal escapes stripped and secrets redacted, capped at 8,000
characters, between two marker lines that a log line cannot forge. Lines with
no timestamp (a stack trace) belong with the line before them; a file with no
timestamps at all is searched whole, and the answer says so. A log search
calls the model, so it counts as one command on the free plan.

## Process and port explorer

`/ports` and `vigyl ports` list every TCP listener with its process name and
pid:

| | Command |
|---|---|
| macOS | `lsof -iTCP -sTCP:LISTEN -nP` |
| Linux | `ss -ltnp` |
| Windows | `Get-NetTCPConnection -State Listen` with `Get-Process` for names |

Without root, `lsof` and `ss` show other users' listeners without a process;
those show `?`.

**Unexpected listeners.** On the server, run:

```
vigyl ports baseline
```

It approves what listens now and writes `.vigyl/ports-baseline.json` (0600).
From then on a listener whose port and process are not in the baseline is
marked `UNEXPECTED`, and `vigyl ports` exits 1 (so a cron job can alert on
it). A port taken by a process the baseline could not see accepts any process.
The baseline can only be approved on the server: `/ports baseline` from a
chat is refused, because a chat that could approve its own listener would make
the flag mean nothing. Run `vigyl ports baseline` again to approve a new
listener.

**Stopping a process.** `/ports stop <pid>` proposes `kill <pid>`
(`taskkill /PID <pid>` on Windows). It is refused outright unless the pid is
a plain number that is listening on a port right now, and never for pid 1 or
the daemon itself. Otherwise it is filed as a **destructive** command in the
normal approval store: the policy file can refuse it or add approvers;
Discord, Teams, Slack and WhatsApp show it with Deny only and the Vigyl app
approves it (unless `channels.chat_destructive_approval` is on), while
Telegram shows its usual Approve and Deny buttons; only the
person who asked (or a delegate) can approve; scheduled jobs and workflows can
never send it. Nothing is stopped until it is approved.

## Service map

`/servicemap` and `vigyl service-map` discover what runs here and link it:

- **systemd services**: `systemctl list-units --type=service --state=running
  --no-pager --plain`, and the same with `--state=failed` (Linux only);
- **containers**: one `GET /containers/json` to the Docker Engine over its
  local socket (`DOCKER_HOST=unix://...`, `/var/run/docker.sock`,
  `~/.docker/run/docker.sock`, or the Windows named pipe). A `tcp://`
  DOCKER_HOST is a remote engine and is not mapped;
- **listening ports**, as `/ports` finds them;
- **the catalog** (`.vigyl/catalog.json`, see [CATALOG.md](CATALOG.md)).

Links: a container's published port to the listener on it; a unit to the
listener whose process has its name (`ssh.service` and `sshd`,
`postgresql@16-main.service` and `postgres`); a catalog service to the unit or
container of the same name, and to each service in its `depends_on`.

A node is **unhealthy** when systemd says the unit failed, Docker says the
container is not running or `(unhealthy)`, or the health monitor's last probe
of a service with that name was down. The CLI and chats get an ASCII map; the
dashboard's `/health` page draws the same graph as an SVG (unhealthy nodes in
red) and serves it as JSON at `/health/map.json`. `vigyl service-map` exits 1
when something is unhealthy.

## Capacity forecasts

```
Disk / will be full in about 6 days (R² 0.93, 14 days of data).
```

While the daemon runs, it keeps one reading every 30 minutes for 30 days in
`.vigyl/health-history.json` (0600): disk % per mount (from `df`), memory %,
and on Linux the number of established TCP connections (from
`/proc/net/tcp`; no probe gives a connection count elsewhere, so other systems
forecast disk and memory only).

For each resource Vigyl fits a straight line (least squares) through the last
14 days. A forecast is only given when **R² is at least 0.7 and the readings
span at least 3 days**; anything else says "not enough data", never a guess.
Days to full is where the line reaches 100 % (disk, memory) or
`builtin_health.forecast.connections_limit` (connections; without a limit the
trend is shown with no date). A flat or falling line is "not growing".

The suggested fix is a runbook whose trigger matches ("disk full", "out of
memory", "connection leak" and similar; see [RUNBOOKS.md](RUNBOOKS.md)), or
else a plain hint. Nothing is run.

When a resource will be full within `alert_within_days` (14 by default), an
alert goes to the app and to chats with `/monitor on`, at most once per
resource per UTC day; `.vigyl/forecast-alerts.json` (0600) remembers it across
restarts.

## Configuration

```jsonc
"builtin_health": {
  "enabled": true,
  "log_search": { "units": ["nginx", "checkout"] },
  "forecast": { "alerts": true, "alert_within_days": 14, "connections_limit": 4000 }
}
```

The block is optional. See [CONFIGURATION.md](CONFIGURATION.md#built-in-server-health).
