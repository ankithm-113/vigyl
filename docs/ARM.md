# Vigyl on ARM64 Linux

Two quickstarts: a **Raspberry Pi 4 or 5** on 64-bit Raspberry Pi OS, and an
**Oracle Cloud Always Free Ampere A1** instance. Vigyl is the same npm package
on every platform; what differs on ARM is one native module, node-pty, which
runs every command and has to be compiled on Linux.

## What is proven, and where

The `Platforms` workflow (`.github/workflows/platforms.yml`) runs on every
release tag, and by hand, on three machines:

| Job | Runner | What it checks |
|---|---|---|
| linux-x64 | `ubuntu-latest` | build, tests, global install, PTY self-test |
| linux-arm64 | `ubuntu-24.04-arm` (Ubuntu 24.04 on arm64) | the same |
| macos-arm64 | `macos-latest` | the same |

Each job installs the packed packages globally into an empty prefix, the way a
user does, and runs `vigyl --version` and `vigyl doctor --pty`, which spawns a
real command through node-pty. On Linux it also installs with install scripts
skipped, checks that doctor fails and prints the fix, and checks that the fix
works.

**Not tested on real hardware:** a Raspberry Pi and an Oracle A1 instance
have not been through these steps. The arm64 runner is the same CPU
architecture and the same kind of Debian-family system as Raspberry Pi OS, so
the steps below should carry over, but read them as unverified. Oracle Linux
(dnf) is not covered by CI at all; only Ubuntu is.

## Why node-pty needs care

- node-pty 1.1.0 ships prebuilt binaries for macOS and Windows only. On Linux,
  x64 or arm64, npm compiles it during the install with node-gyp, which needs
  **python3, make and a C++ compiler**. Install those first.
- It is an optional dependency, so if the compile fails npm removes it and
  the install still "succeeds". `vigyl doctor` then reports that node-pty is
  not installed.
- npm 11 (11.21.3 here) prints `install-scripts not yet covered by
  allowScripts` for node-pty during a global install. With that version the
  warning is only a warning: the script still runs and node-pty still
  compiles. On macOS this was checked locally by forcing the compile path; on
  Linux the workflow log records it. If your npm is set to skip scripts
  (`ignore-scripts`, or a newer npm that blocks them), node-pty is left
  uncompiled. The fix, verified locally and in the workflow:

  ```bash
  npm rebuild -g node-pty --allow-scripts=node-pty
  ```

`vigyl doctor --pty` runs just this check and needs no config. When it fails,
it prints the fix for your system.

## 1. Node 22

Use the official Node.js binaries from nodejs.org, installed under your home
directory so that `npm install -g` never needs sudo. On the Pi or the Oracle
instance:

```bash
cd /tmp
curl -fsSLO https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
FILE=$(grep -o 'node-v22[.0-9]*-linux-arm64.tar.xz' SHASUMS256.txt)
curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$FILE"
grep " $FILE\$" SHASUMS256.txt | sha256sum -c -
mkdir -p "$HOME/.local/node"
tar -xJf "$FILE" -C "$HOME/.local/node" --strip-components=1
echo 'export PATH="$HOME/.local/node/bin:$PATH"' >> "$HOME/.bashrc"
export PATH="$HOME/.local/node/bin:$PATH"
node --version
```

`sha256sum -c` must print `OK`; stop if it does not. `node --version` should
print `v22.` followed by the current patch release.

Node 22 comes with npm 10. To use the same npm as CI (optional):

```bash
npm install -g npm@^11.5.1
npm --version
```

## 2. Build tools

Raspberry Pi OS, Debian or Ubuntu:

```bash
sudo apt update
sudo apt install -y build-essential python3
```

Oracle Linux or Fedora:

```bash
sudo dnf install -y gcc-c++ make python3
```

## 3. Install Vigyl and check it

```bash
npm install -g @vigylx/cli
vigyl --version
vigyl doctor --pty
```

`vigyl doctor --pty` should end with `✓ PTY support  node-pty runs commands`.
If it fails, run the command it prints. If it says node-pty was never
compiled:

```bash
npm rebuild -g node-pty --allow-scripts=node-pty
vigyl doctor --pty
```

If it says node-pty is not installed (the compile failed and npm dropped it),
install the build tools from step 2 and reinstall:

```bash
npm install -g @vigylx/cli --allow-scripts=node-pty
```

## 4. Set up and start

```bash
cd ~/my-project
vigyl init
vigyl doctor
vigyl start
```

`vigyl init` asks for an API key and checks it live; `vigyl doctor` checks
everything else, including the credentials. See the main
[README](../README.md#set-up) for what each step asks.

Vigyl has no documented system service yet. `vigyl start` runs the daemon in
the background, and it does not come back by itself after a reboot: run
`vigyl start` again. `vigyl status` and `vigyl logs -f` show what it is doing.

## Raspberry Pi notes

- 64-bit Raspberry Pi OS only (`uname -m` prints `aarch64`). The steps use the
  `linux-arm64` Node build, which does not run on the 32-bit OS.
- Compiling node-pty takes a while on a Pi; let `npm install -g` finish.
- Vigyl itself is light. The memory goes to the commands it runs (your builds
  and tests), so leave room for those.

## Oracle Cloud Ampere A1 notes

- Pick an Ampere A1 (arm64) shape. Oracle Linux images use the dnf line in
  step 2; Ubuntu images use the apt line.
- Telegram and the cloud model need outbound access only. Opening port 8472
  for the phone app is a separate decision; read
  [docs/SECURITY.md](SECURITY.md) first.
- The local dashboard listens on 127.0.0.1 only. Reach it over an SSH tunnel.

## Memory and the local model

The local classifier (`@vigylx/slm`, `vigyl slm download`) is optional and off
unless you set it up; nothing in the normal command path needs it. It is
heavy: Phi-3 mini is a 2.2 GB download and needs about 2.4 GB of memory for
the weights alone, before any context, so plan on several GB free. On an
8 GB laptop it could not run at all (see
[SLM-BENCHMARK.md](SLM-BENCHMARK.md)). On a Pi, skip it. The cloud model
does the same job without using local memory.
