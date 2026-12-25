import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { VigylConfigSchema, type PtySelfTestResult } from '@vigylx/daemon';
import {
  APT_BUILD_TOOLS,
  DNF_BUILD_TOOLS,
  PTY_REBUILD,
  PTY_REINSTALL,
  chatsAuthorized,
  doctor,
  linuxFamily,
  ptyFix,
  securityChecks,
  telegramTokenOutcome,
} from './doctor';

const NL = String.fromCharCode(10);

// /etc/os-release as the real systems ship it (trimmed to the lines that matter).
const PI_OS_64 = ['PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"', 'ID=debian', 'VERSION_CODENAME=bookworm'].join(NL);
const PI_OS_32 = ['ID=raspbian', 'ID_LIKE=debian'].join(NL);
const UBUNTU = ['NAME="Ubuntu"', 'ID=ubuntu', 'ID_LIKE=debian'].join(NL);
const ORACLE = ['NAME="Oracle Linux Server"', 'ID="ol"', 'ID_LIKE="fedora"'].join(NL);
const FEDORA = ['NAME="Fedora Linux"', 'ID=fedora'].join(NL);
const ARCH = ['NAME="Arch Linux"', 'ID=arch'].join(NL);

const LOAD: PtySelfTestResult = { ok: false, stage: 'load', reason: 'Failed to load native module: pty.node' };
const SPAWN: PtySelfTestResult = { ok: false, stage: 'spawn', reason: 'posix_spawnp failed.' };
const TIMEOUT: PtySelfTestResult = { ok: false, stage: 'timeout', reason: 'bash did not finish' };

describe('linuxFamily', () => {
  it('reads Debian-family systems, Raspberry Pi OS included', () => {
    assert.equal(linuxFamily(PI_OS_64), 'debian');
    assert.equal(linuxFamily(PI_OS_32), 'debian');
    assert.equal(linuxFamily(UBUNTU), 'debian');
  });

  it('reads Oracle Linux and Fedora as dnf systems, quotes and all', () => {
    assert.equal(linuxFamily(ORACLE), 'rhel');
    assert.equal(linuxFamily(FEDORA), 'rhel');
  });

  it('admits when it does not know', () => {
    assert.equal(linuxFamily(ARCH), 'unknown');
    assert.equal(linuxFamily(undefined), 'unknown');
  });
});

describe('ptyFix', () => {
  it('has nothing to say when the self-test passed', () => {
    assert.deepEqual(ptyFix({ ok: true, shell: 'bash', durationMs: 5 }, { platform: 'linux' }), []);
  });

  it('Linux, node-pty never compiled: the distro build tools, then the rebuild', () => {
    const fix = ptyFix(LOAD, { platform: 'linux', osRelease: UBUNTU, packageDir: '/g/node-pty' });
    assert.ok(fix.includes(APT_BUILD_TOOLS));
    assert.ok(!fix.includes(DNF_BUILD_TOOLS));
    assert.equal(fix[fix.length - 1], PTY_REBUILD);

    const oracle = ptyFix(LOAD, { platform: 'linux', osRelease: ORACLE, packageDir: '/g/node-pty' });
    assert.ok(oracle.includes(DNF_BUILD_TOOLS));
    assert.ok(!oracle.includes(APT_BUILD_TOOLS));
  });

  it('Linux, unknown distro: both package managers, labelled', () => {
    const fix = ptyFix(LOAD, { platform: 'linux', osRelease: ARCH, packageDir: '/g/node-pty' });
    assert.ok(fix.some((entry) => entry.startsWith(APT_BUILD_TOOLS) && entry.includes('Raspberry Pi OS')));
    assert.ok(fix.some((entry) => entry.startsWith(DNF_BUILD_TOOLS) && entry.includes('Oracle Linux')));
  });

  it('Linux, node-pty missing altogether: build tools, then a reinstall (rebuild has nothing to rebuild)', () => {
    const fix = ptyFix(LOAD, { platform: 'linux', osRelease: PI_OS_64 });
    assert.ok(fix.includes(APT_BUILD_TOOLS));
    assert.equal(fix[fix.length - 1], PTY_REINSTALL);
    assert.ok(!fix.includes(PTY_REBUILD));
  });

  it('Linux, binary present but will not load: just the rebuild (a Node upgrade changes the ABI)', () => {
    const fix = ptyFix(LOAD, {
      platform: 'linux',
      osRelease: UBUNTU,
      packageDir: '/g/node-pty',
      nativeDir: '/g/node-pty/build/Release',
    });
    assert.ok(!fix.includes(APT_BUILD_TOOLS));
    assert.equal(fix[fix.length - 1], PTY_REBUILD);
  });

  it('macOS spawn failure: chmod the exact spawn-helper this install uses', () => {
    const helper = '/opt/homebrew/lib/node_modules/@vigylx/daemon/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper';
    const fix = ptyFix(SPAWN, { platform: 'darwin', packageDir: '/x', helperPath: helper });
    assert.equal(fix[fix.length - 1], `chmod +x ${helper}`);
  });

  it('never runs sudo itself, and only ever prints it for package installs', () => {
    const all = [
      ...ptyFix(LOAD, { platform: 'linux', osRelease: ARCH }),
      ...ptyFix(LOAD, { platform: 'linux', osRelease: UBUNTU, packageDir: '/p' }),
      ...ptyFix(SPAWN, { platform: 'darwin', helperPath: '/h' }),
      ...ptyFix(TIMEOUT, { platform: 'linux' }),
    ];
    for (const entry of all.filter((e) => e.startsWith('sudo '))) {
      assert.ok(entry.startsWith('sudo apt install') || entry.startsWith('sudo dnf install'), entry);
    }
  });

  it('the npm commands carry the allow-scripts flag, so they work under a blocking npm too', () => {
    assert.match(PTY_REBUILD, /--allow-scripts=node-pty$/);
    assert.match(PTY_REINSTALL, /--allow-scripts=node-pty$/);
  });

  it('timeout: points at the shell, not at node-pty', () => {
    const fix = ptyFix(TIMEOUT, { platform: 'linux' });
    assert.equal(fix.length, 1);
    assert.match(fix[0] ?? '', /VIGYL_SHELL/);
  });
});

describe('doctor --pty', () => {
  it('runs a real command through node-pty without any config and exits 0', async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]): void => {
      lines.push(args.map(String).join(' '));
    };
    let code: number;
    try {
      code = await doctor({ pty: true });
    } finally {
      console.log = original;
    }
    assert.equal(code, 0, lines.join(NL));
    assert.ok(lines.some((entry) => entry.includes('PTY support')));
    assert.ok(!lines.some((entry) => entry.includes('Config file')), 'must not load a config');
  });

  it('exits 1 when the PTY self-test fails, so the CI smoke test cannot pass on a broken install', async () => {
    const original = console.log;
    console.log = (): void => undefined;
    let code: number;
    try {
      const failing = async (): Promise<PtySelfTestResult> => ({ ok: false, stage: 'spawn', reason: 'posix_spawnp failed.' });
      code = await doctor({ pty: true }, { ptySelfTest: failing });
    } finally {
      console.log = original;
    }
    assert.equal(code, 1);
  });
});

describe('doctor security checks (read-only)', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-doctor-sec-'));
    const config = VigylConfigSchema.parse({
      workspace_root: root,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      ...overrides,
    });
    return { root, config, stateDir: path.join(root, '.vigyl') };
  }

  it('warns about group/world-readable secret files and leaves every mode as it was', { skip: process.platform === 'win32' }, () => {
    const { root, config, stateDir } = setup();
    try {
      fs.mkdirSync(stateDir, { mode: 0o755 });
      fs.chmodSync(stateDir, 0o755);
      const configPath = path.join(root, 'vigyl.config.json');
      const env = path.join(root, '.env');
      const devices = path.join(stateDir, 'authorized_devices.json');
      const key = path.join(stateDir, 'license.key');
      fs.writeFileSync(configPath, '{}', { mode: 0o644 });
      fs.writeFileSync(env, 'X=1', { mode: 0o640 });
      fs.writeFileSync(devices, '[]', { mode: 0o600 });
      fs.writeFileSync(key, 'k', { mode: 0o604 });
      for (const [file, mode] of [[configPath, 0o644], [env, 0o640], [key, 0o604]] as const) fs.chmodSync(file, mode);
      const modes = (): number[] => [configPath, env, devices, key, stateDir].map((file) => fs.statSync(file).mode & 0o777);
      const before = modes();

      const results = securityChecks(config, { cwd: root, configPath, platform: 'darwin' });

      assert.deepEqual(modes(), before, 'doctor must never chmod');
      const files = results.find((r) => r.name === 'Secret file modes')?.outcome;
      assert.equal(files?.status, 'warn');
      assert.match(files?.detail ?? '', /3 file/);
      assert.ok(files?.fix?.includes('chmod 600 ' + configPath));
      assert.ok(!(files?.fix ?? []).some((line) => line.includes('authorized_devices')));
      assert.equal(results.find((r) => r.name === 'State directory')?.outcome.status, 'warn');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes owner-only files and loopback listeners', { skip: process.platform === 'win32' }, () => {
    const { root, config } = setup({ ws: { enabled: true }, webhooks: { enabled: true } });
    try {
      const results = securityChecks(config, { cwd: root, configPath: path.join(root, 'none.json') });
      assert.ok(results.every((r) => r.outcome.status === 'pass'), JSON.stringify(results));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('warns when the WebSocket or webhook server listens beyond this machine', () => {
    const { root, config } = setup({ ws: { enabled: true, host: '0.0.0.0' }, webhooks: { enabled: true, host: '192.168.1.5' } });
    try {
      const results = securityChecks(config, { cwd: root, platform: 'win32' });
      assert.equal(results.find((r) => r.name === 'WebSocket (app)')?.outcome.status, 'warn');
      assert.equal(results.find((r) => r.name === 'Webhooks')?.outcome.status, 'warn');
      assert.match(results.find((r) => r.name === 'Dashboard')?.outcome.detail ?? '', /127[.]0[.]0[.]1/);
      assert.equal(results.find((r) => r.name === 'Secret file modes')?.outcome.status, 'pass');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('doctor with Telegram optional', () => {
  const withTelegram = (telegram: Record<string, unknown> | undefined) =>
    VigylConfigSchema.parse({
      workspace_root: os.tmpdir(),
      ...(telegram === undefined ? {} : { telegram }),
      openai: { api_key: 'sk-test' },
    });

  it('no token: "Telegram token" is a pass, off (no token), and nothing is called', async () => {
    let calls = 0;
    const outcome = await telegramTokenOutcome(withTelegram(undefined), async () => {
      calls += 1;
      return { ok: false, detail: 'should not run' };
    });
    assert.deepEqual(outcome, { status: 'pass', detail: 'off (no token)' });
    assert.equal(calls, 0);
    assert.equal(chatsAuthorized(withTelegram(undefined)).status, 'pass', 'no chats to authorize when there is no bot');
  });

  it('a token set is still checked live, and a bad one still fails', async () => {
    const config = withTelegram({ bot_token: '1:test', allowed_chat_ids: [1] });
    const seen: string[] = [];
    const bad = await telegramTokenOutcome(config, async (token) => {
      seen.push(token);
      return { ok: false, detail: 'Telegram rejected the token (401).' };
    });
    assert.equal(bad.status, 'fail');
    assert.deepEqual(seen, ['1:test']);
    const good = await telegramTokenOutcome(config, async () => ({ ok: true, detail: 'Bot @x' }));
    assert.equal(good.status, 'pass');
    assert.equal(chatsAuthorized(withTelegram({ bot_token: '1:test', allowed_chat_ids: [] })).status, 'fail', 'unchanged with a token');
  });

  it('enabled: false is reported as off', async () => {
    const outcome = await telegramTokenOutcome(withTelegram({ enabled: false, bot_token: '1:test' }), async () => ({ ok: false, detail: 'x' }));
    assert.deepEqual(outcome, { status: 'pass', detail: 'off (telegram.enabled is false)' });
  });
});
