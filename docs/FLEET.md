# Fleets: Raspberry Pis and IoT devices

`vigyl fleet` looks after many small devices at once: health, last seen, OS
update checks and approved upgrades. It is built on [clusters](CLUSTER.md):
each device runs its own Vigyl with the REST API on, is a member of a
cluster, and is reached with **its own API key**. Nothing in `vigyl fleet`
can approve anything; every device keeps its own approval rules.

## Set up a device (Raspberry Pi or another ARM board)

1. Install Vigyl on the board as in [ARM.md](ARM.md) (Node 22, build tools,
   `npm install -g @vigylx/cli`), then `vigyl init` and `vigyl start`.
2. Turn the API on (`"api": { "enabled": true }`) and put it behind TLS: a
   small reverse proxy such as Caddy on the Pi, or a tunnel. See
   [API.md](API.md) and [CLUSTER.md](CLUSTER.md).
3. On the board, create a key with the scopes the fleet uses:

   ```
   vigyl api-key create fleet --scope status:read --scope commands:run --scope commands:read
   ```

   `status:read` is for `vigyl fleet status`; `commands:run` and
   `commands:read` are for the update check (without `commands:read` the
   device runs the check but its output is not returned).
4. On your own machine, add the board to a cluster and keep its key in an
   environment variable (never in a file in a repository):

   ```
   vigyl cluster create pis
   vigyl cluster add pis pi-garage https://pi-garage.lan.example --key-env PI_GARAGE_KEY
   ```

## Groups with tags

```
vigyl fleet tag pis pi-garage garage pi4
vigyl fleet untag pis pi-garage pi4
```

Every fleet command takes `--tag <tag>` to work on one group only.

## Health over flaky networks

```
vigyl fleet status pis --tag garage
```

Each device's `GET /v1/status` is asked with its own key. Small devices sit
on flaky Wi-Fi and cellular links, so a device that does not answer, answers
5xx or is rate limited is tried again with **exponential backoff** (1 s, 2 s,
4 s ... capped at 8 s, with jitter, honouring `Retry-After`) before it is
called **offline**; `--attempts` sets the tries (1-8, default 3). A refused
key (401/403) or a URL with no Vigyl API is an **error** at once, not
retried. The summary shows how many are online, offline and in error, which
versions run, and how many approvals are waiting across the fleet.

Results are kept **per device** in `.vigyl/fleet.json` next to the clusters
file (owner-only, replaced atomically, refused if anything in it looks like an
API key). An offline device keeps its **last-seen** time and last status, and
counts how many checks in a row it missed:

```
vigyl fleet show pis
```

shows what was last learned without asking anything.

## OS updates

```
vigyl fleet updates pis --tag garage
```

asks each device for `apt-get -s upgrade`, a dry run that changes nothing,
and records how many packages wait and which. Because it only reads, an
unreachable device is retried with the same backoff.

```
vigyl fleet upgrade pis --tag garage
```

sends the real upgrade (`apt-get -y upgrade`) **once** to each device; it is
never retried, so a request that did arrive is never sent twice. Each device
puts it through its own approval: the people on that device's phone or
Telegram decide. Set this on every device so the approval does not depend
on the model's judgement:

```json
{ "hitl": { "require_for": ["production", "env", "delete", "migrate", "push", "upgrade", "apt-get"] } }
```

Vigyl refuses `sudo`, and should not run as root, so on most devices the
upgrade will fail with a permission error even once approved. For security
patches on unattended boards, `unattended-upgrades` is the better tool; use
`vigyl fleet updates` to see that it is keeping up.

## Not proven yet

Tested against fake device APIs only, not on a real fleet of boards.
