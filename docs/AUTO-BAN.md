# Bans

When the login watcher ([LOGIN-WATCH.md](LOGIN-WATCH.md)) sees brute force,
it proposes blocking the address in this server's firewall. You can also
ask for one: `/ban <ip>` in a chat or the app. A ban can lock people out of
their own server, so it follows the rules for destructive actions:

- **It is approved in the Vigyl app**, by an admin or the owner. A chat can
  only deny it ([APPROVALS.md](APPROVALS.md)). The approval runs exactly the
  command it showed.
- **Every ban expires**, after `auto_ban.duration_hours` (24 by default).
- **The allow-list is never banned.** It is checked when the ban is proposed
  and again when it is applied.
- Automatic bans are **off by default** (see below).

## What can be banned

One IPv4 or IPv6 address, written as an address. Hostnames are refused (a
name could resolve to anything), and so are CIDR ranges (a ban is for one
host), zone ids, ports and addresses with leading zeros. Unspecified,
broadcast and multicast addresses are refused too. Only the address's
canonical form ever reaches a firewall command.

## The allow-list

These are never banned, whatever the count:

- every address or CIDR range in `auto_ban.allow`;
- the SSH client the daemon was started from (`SSH_CONNECTION`);
- the address each paired phone last connected from (kept for 30 days in
  `.vigyl/device-addresses.json`);
- private, loopback, link-local and CGNAT ranges (10/8, 172.16/12,
  192.168/16, 127/8, 169.254/16, 100.64/10, ::1, fc00::/7, fe80::/10),
  unless you set `auto_ban.ban_private` to `true`.

The check runs again when the ban is applied: if your phone connected from
the proposed address after the proposal was made, the approval is refused
and nothing runs.

## The firewall commands

Every command is an argument array run without a shell.

| Backend | Ban | Lift |
|---|---|---|
| `nftables` (Linux) | `nft add element inet vigyl banned { <ip> timeout 24h }` (`banned6` for IPv6) | the kernel removes it when the timeout ends |
| `ufw` (Linux, when `ufw status` says active) | `ufw insert 1 deny from <ip> comment vigyl-ban` | `ufw delete deny from <ip> comment vigyl-ban` |
| `pf` (macOS) | `pfctl -a vigyl -t banned -T add <ip>` | `pfctl -a vigyl -t banned -T delete <ip>` |
| `windows` | `New-NetFirewallRule -Name vigyl-ban-<ip> ... -Action Block -RemoteAddress <ip>` | `Remove-NetFirewallRule -Name vigyl-ban-<ip>` |

Before the first ban, Vigyl creates what the ban adds to: for nftables the
table `inet vigyl`, the sets `banned` and `banned6` with timeouts and one
`input` chain that drops them; for pf, the rules of the `vigyl` anchor
(`.vigyl/pf-vigyl.conf`, loaded with `pfctl -a vigyl -f`). For pf, the
anchor must be referenced from `/etc/pf.conf`, which Vigyl does not edit:

```
anchor "vigyl"
```

The daemon must run as root (or with `CAP_NET_ADMIN` for nft) to change the
firewall; without it the ban fails and says so.

## The ban list

Bans are listed in `.vigyl/bans.json` (mode 0600). On the server:

```
vigyl bans list
vigyl bans remove 203.0.113.9
```

or `/bans` in a chat. The daemon lifts expired ufw, pf and Windows bans every
five minutes; a failed lift is tried again next time.

## Automatic bans (off by default)

```json
"auto_ban": { "enabled": true, "threshold": { "failures": 30, "window_minutes": 10 } }
```

With `auto_ban.enabled`, Vigyl bans **without asking** only for brute force
at or above `auto_ban.threshold` (30 failures in 10 minutes by default; the
lowest it accepts is 10). Below that, it proposes as usual. An automatic ban
still expires, is still refused for the allow-list, is listed by `vigyl bans
list` with `by auto`, and is written to the audit log (`ip_ban`, `by: auto`).
You are told each time ("Banned 203.0.113.9 automatically").

Leave it off unless you have checked the allow-list covers every address you
log in from.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `auto_ban.enabled` | `false` | automatic bans, only above the threshold |
| `auto_ban.threshold.failures` | `30` | 10 to 10000 |
| `auto_ban.threshold.window_minutes` | `10` | |
| `auto_ban.duration_hours` | `24` | 1 to 720; every ban expires |
| `auto_ban.allow` | `[]` | addresses or CIDR ranges; an entry that is neither is ignored with a warning |
| `auto_ban.ban_private` | `false` | |
| `auto_ban.backend` | `auto` | `nftables`, `ufw`, `pf` or `windows` |

Every proposal, ban, refusal, removal and expiry is in the audit log as
`ip_ban` (`detail.step`).
