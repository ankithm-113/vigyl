# Vigyl on Windows

Vigyl runs natively on Windows 10 (1809 or newer) and Windows 11, with no WSL.
Commands run through node-pty's ConPTY support, the terminal layer built into
Windows. node-pty ships a prebuilt binary for Windows x64, so nothing is
compiled during the install.

The "Platforms" workflow (`.github/workflows/platforms.yml`, job
`windows-x64`) installs the published packages the way a user does on a fresh
`windows-latest` machine and runs `vigyl doctor --pty`, which starts a real
command through ConPTY.

## Install

1. Install **Node 22 LTS** from https://nodejs.org (the Windows installer; keep
   "Add to PATH" ticked).
2. Optional but recommended: install **PowerShell 7** (`pwsh`), for example
   with `winget install Microsoft.PowerShell`.
3. Open a new PowerShell window and install Vigyl:

   ```powershell
   npm install -g @vigylx/cli
   ```

   Or use the install script, which checks your Node version and then runs the
   same npm command (read it first if you like:
   https://raw.githubusercontent.com/ankithm-113/vigyl/main/scripts/install.ps1):

   ```powershell
   irm https://raw.githubusercontent.com/ankithm-113/vigyl/main/scripts/install.ps1 | iex
   ```

4. Check that commands can run, then set Vigyl up:

   ```powershell
   vigyl doctor --pty
   vigyl init
   vigyl doctor
   vigyl start
   ```

## Shells

Vigyl prefers **pwsh** (PowerShell 7), then **cmd.exe**. It deliberately skips
Windows PowerShell 5.1: 5.1 has no `&&` or `||`, so ordinary commands such as
`npm ci && npm run build` would fail with a parser error. To use something else,
set `VIGYL_SHELL`.

## The desktop app

The desktop workflow builds an unsigned Windows installer (see
[DESKTOP.md](DESKTOP.md)). SmartScreen shows "Windows protected your PC" the
first time: click **More info**, then **Run anyway**.

## Known limits

- Vigyl runs in your user session (`vigyl start`); it is not a Windows service,
  so it stops when you sign out and does not start again after a reboot.
- The phone connection has no TLS, as on every platform: use a trusted network
  or a VPN.
- Windows on ARM is not covered by CI.
