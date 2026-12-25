# SSH and login watch

Vigyl can read this server's authentication log and tell you about two
things: **brute force** (many failed logins from one address) and **odd
logins** (a user logging in from a network or at an hour they never have
before). It is off until you turn it on.

```json
"login_watch": { "enabled": true }
```

Restart the daemon after changing it. Alerts go to the app's Alerts screen,
and to the chats that sent `/monitor on`.

## Where it reads from

Each source is a plain file read or one fixed command, run without a shell.
The only variable in any command is a whole number of minutes.

| OS | Source |
|---|---|
| Linux | `/var/log/auth.log` or `/var/log/secure` (whichever exists, or `login_watch.files`), read from where the last check stopped. Without a readable file: `journalctl -u ssh` and `journalctl -u sshd` (`login_watch.journal_units`), built by the same code investigations use |
| macOS | `log show --style syslog --predicate 'process == "sshd"' --last <n>m` |
| Windows | `Get-WinEvent` on the Security log, events 4625 (failed logon) and 4624 (logon; network and remote desktop types only) |

Reading these usually needs root (or the `adm` group on Debian and Ubuntu,
or an administrator on Windows). Without access, the daemon logs a warning
and finds nothing; it does not fail.

A log file is read from its end the first time, so a restart does not alert
again about old attacks. A rotated file is read from its start.

## Brute force

`brute_force.failures` (5) failed logins from one address within
`brute_force.window_minutes` (10) is brute force. Each address is alerted
once per window, however long the attack lasts. A password attempt for a
user that does not exist logs two lines ("Invalid user" and "Failed
password for invalid user"); it counts once.

With the alert comes a **proposed ban** of that address ([AUTO-BAN.md](AUTO-BAN.md)),
which you approve or deny in the app. Set `login_watch.propose_ban` to
`false` for alerts only. An address on the ban allow-list (your own SSH
session, a paired phone, private ranges) is alerted with "No ban proposed"
and the reason.

## Odd logins

There is no GeoIP database. Instead, for each user, Vigyl remembers the
addresses and networks (the /24 for IPv4, the /64 for IPv6) they have
logged in from, and how many logins they made in each hour of the day
(UTC). Then:

- **A new network**: a successful login from a network this user has never
  logged in from. A new address inside a known network is recorded, not
  alerted (home and mobile addresses change inside their network all the
  time). Turn it off with `odd_login.new_network: false`.
- **An odd hour**: once a user has `odd_login.history_days` (14) days of
  history, a login at an hour with no logins in that hour or the hour either
  side of it.

A user's first login only records. History is kept in
`.vigyl/login-history.json` (mode 0600): at most 500 users and 50
addresses each.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `login_watch.enabled` | `false` | |
| `login_watch.interval_seconds` | `60` | 10 to 3600 |
| `login_watch.files` | `[]` | Linux only; absolute paths, up to 8 |
| `login_watch.journal_units` | `["ssh", "sshd"]` | Linux, when no file is readable |
| `login_watch.brute_force.failures` | `5` | 2 to 1000 |
| `login_watch.brute_force.window_minutes` | `10` | |
| `login_watch.odd_login.new_network` | `true` | |
| `login_watch.odd_login.history_days` | `14` | |
| `login_watch.propose_ban` | `true` | |

Every finding is written to the audit log as `login_alert`.
