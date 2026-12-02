import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs the real pm2-daemon-timezone helpers from bin/luckagent in isolation,
// against a fake PM2_HOME, a real long-lived process standing in for the
// daemon, and a stub `pm2` that records its calls.
const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'bin/luckagent'), 'utf8');
const HELPERS = SRC.match(/^# --- pm2 daemon timezone[\s\S]*?(?=^cmd_start\(\))/m)?.[0] ?? '';
const LOGGERS = 'info() { echo "INFO $*"; }\nwarn() { echo "WARN $*"; }\n';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-pm2tz-'));
const pm2Home = path.join(tmp, 'pm2');
const binDir = path.join(tmp, 'bin');
const pm2Calls = path.join(tmp, 'pm2-calls.txt');
let daemon: ChildProcess;
let daemonStartUtc: Date;

/** "Wed Dec 02 2026 15:54:03 GMT+0800" — what pm2 writes via Date.toString() in its own zone. */
function dateToString(at: Date, offsetMin: number): string {
  const d = new Date(at.getTime() + offsetMin * 60_000);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n: number) => String(n).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const off = `${sign}${p(Math.floor(Math.abs(offsetMin) / 60))}${p(Math.abs(offsetMin) % 60)}`;
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT${off}`;
}

function writeDaemonLog(at: Date, offsetMin: number, older?: { at: Date; offsetMin: number }) {
  const block = (t: Date, o: number) => [
    'x: PM2 log: ===============================================================================',
    'x: PM2 log: --- New PM2 Daemon started ----------------------------------------------------',
    `x: PM2 log: Time                 : ${dateToString(t, o)} (Some Zone)`,
    'x: PM2 log: PM2 version          : 7.0.4',
  ].join('\n');
  const parts = [older ? block(older.at, older.offsetMin) : '', 'x: PM2 log: Exited peacefully', block(at, offsetMin)];
  fs.writeFileSync(path.join(pm2Home, 'pm2.log'), parts.filter(Boolean).join('\n') + '\n');
}

function sh(fn: string, appTz: string, extraEnv: Record<string, string> = {}): string {
  fs.writeFileSync(pm2Calls, '');
  return execFileSync('bash', ['-c', `set -euo pipefail\n${LOGGERS}${HELPERS}\n${fn}`], {
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: path.join(tmp, 'home'),
      PM2_HOME: pm2Home,
      TZ: appTz,
      ...extraEnv,
    },
    encoding: 'utf8',
  }).trim();
}
const calls = () => fs.readFileSync(pm2Calls, 'utf8').trim().split('\n').filter(Boolean);

beforeAll(() => {
  fs.mkdirSync(pm2Home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'home', 'Library', 'LaunchAgents'), { recursive: true });
  // Stub pm2: records calls; `jlist` prints $FAKE_PM2_JLIST (default: one app).
  fs.writeFileSync(
    path.join(binDir, 'pm2'),
    `#!/bin/bash\necho "$*" >> "${pm2Calls}"\n` +
      `if [[ "$1" == jlist ]]; then\n` +
      `  if [[ -n "\${FAKE_PM2_JLIST+set}" ]]; then printf '%s' "$FAKE_PM2_JLIST"; else printf '%s' '[{"name":"other-app"}]'; fi\n` +
      `fi\n`,
    { mode: 0o755 },
  );
  daemon = spawn('sleep', ['600'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), String(daemon.pid));
  const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(daemon.pid)], {
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8',
  }).trim();
  daemonStartUtc = new Date(`${lstart.replace(/\s+/g, ' ')} UTC`);
  expect(Number.isNaN(daemonStartUtc.getTime())).toBe(false);
});

afterAll(() => {
  daemon?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('_pm2_daemon_tz_state', () => {
  it('extracted the helpers from bin/luckagent', () => {
    expect(HELPERS).toContain('_pm2_daemon_tz_state()');
    expect(HELPERS).toContain('_ensure_pm2_daemon_tz()');
    expect(HELPERS).toContain('_sync_pm2_launchd_tz()');
  });

  it('ok when the daemon started on the app offset', () => {
    writeDaemonLog(daemonStartUtc, 480);
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai')).toBe('ok');
  });

  it('mismatch when the daemon came up on the host zone (e.g. launchd at boot)', () => {
    writeDaemonLog(daemonStartUtc, -480); // Los Angeles, PST
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai')).toBe('mismatch -0800 +0800');
  });

  it('compares offsets at the daemon start instant (DST-aware)', () => {
    const offset = -Math.round(
      (new Date(daemonStartUtc.toLocaleString('en-US', { timeZone: 'UTC' })).getTime() -
        new Date(daemonStartUtc.toLocaleString('en-US', { timeZone: 'America/New_York' })).getTime()) / 60_000,
    );
    writeDaemonLog(daemonStartUtc, offset);
    expect(sh('_pm2_daemon_tz_state', 'America/New_York')).toBe('ok');
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai')).toMatch(/^mismatch /);
  });

  it('only trusts the block that belongs to the running daemon', () => {
    // Latest block is an older daemon (started an hour before ours) → unknown, never a guess.
    writeDaemonLog(new Date(daemonStartUtc.getTime() - 3_600_000), -480);
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai')).toBe('unknown');
    // An older mismatching block followed by the current, correct one → ok.
    writeDaemonLog(daemonStartUtc, 480, { at: new Date(daemonStartUtc.getTime() - 86_400_000), offsetMin: -480 });
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai')).toBe('ok');
  });

  it('none without a live daemon; unknown without a usable log', () => {
    const otherHome = path.join(tmp, 'pm2-dead');
    fs.mkdirSync(otherHome, { recursive: true });
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai', { PM2_HOME: otherHome })).toBe('none');
    fs.writeFileSync(path.join(otherHome, 'pm2.pid'), '999999');
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai', { PM2_HOME: otherHome })).toBe('none');
    fs.writeFileSync(path.join(otherHome, 'pm2.pid'), String(daemon.pid));
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai', { PM2_HOME: otherHome })).toBe('unknown');
    fs.writeFileSync(path.join(otherHome, 'pm2.log'), 'garbage\n');
    expect(sh('_pm2_daemon_tz_state', 'Asia/Shanghai', { PM2_HOME: otherHome })).toBe('unknown');
  });
});

describe('_ensure_pm2_daemon_tz / _warn_pm2_daemon_tz', () => {
  it('respawns the daemon via save → kill → resurrect on mismatch', () => {
    writeDaemonLog(daemonStartUtc, -480);
    const out = sh('_ensure_pm2_daemon_tz', 'Asia/Shanghai');
    expect(out).toContain('WARN');
    expect(calls()).toEqual(['jlist', 'save --force', 'kill', 'resurrect']);
  });

  it('only kills an empty daemon — never overwrites dump.pm2 with an empty list', () => {
    writeDaemonLog(daemonStartUtc, -480);
    sh('_ensure_pm2_daemon_tz', 'Asia/Shanghai', { FAKE_PM2_JLIST: '[]' });
    expect(calls()).toEqual(['jlist', 'kill']);
  });

  it('does nothing destructive when the process list is unreadable', () => {
    writeDaemonLog(daemonStartUtc, -480);
    const out = sh('_ensure_pm2_daemon_tz', 'Asia/Shanghai', { FAKE_PM2_JLIST: 'not json' });
    expect(out).toContain('跳过');
    expect(calls()).toEqual(['jlist']);
  });

  it('leaves a correct daemon alone', () => {
    writeDaemonLog(daemonStartUtc, 480);
    expect(sh('_ensure_pm2_daemon_tz', 'Asia/Shanghai')).toBe('');
    expect(calls()).toEqual([]);
  });

  it('never kills on an unknown state', () => {
    writeDaemonLog(new Date(daemonStartUtc.getTime() - 3_600_000), -480);
    sh('_ensure_pm2_daemon_tz', 'Asia/Shanghai');
    expect(calls()).toEqual([]);
  });

  it('scoped restarts only warn', () => {
    writeDaemonLog(daemonStartUtc, -480);
    expect(sh('_warn_pm2_daemon_tz', 'Asia/Shanghai')).toContain('luckagent restart --all');
    expect(calls()).toEqual([]);
  });
});

describe.runIf(process.platform === 'darwin' && fs.existsSync('/usr/libexec/PlistBuddy'))('_sync_pm2_launchd_tz', () => {
  const agents = path.join(tmp, 'home', 'Library', 'LaunchAgents');
  const plist = (env: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0"><dict><key>Label</key><string>com.PM2</string>${env}</dict></plist>\n`;
  const readTz = (f: string) =>
    execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :EnvironmentVariables:TZ', f], { encoding: 'utf8' }).trim();
  const readPath = (f: string) =>
    execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :EnvironmentVariables:PATH', f], { encoding: 'utf8' }).trim();

  it('adds TZ next to existing env vars, updates it later, and is idempotent', () => {
    const f = path.join(agents, 'pm2.tester.plist');
    fs.writeFileSync(f, plist('<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin</string></dict>'));
    expect(sh('_sync_pm2_launchd_tz', 'Asia/Shanghai')).toContain('TZ=Asia/Shanghai');
    expect(readTz(f)).toBe('Asia/Shanghai');
    expect(readPath(f)).toBe('/usr/bin');
    expect(sh('_sync_pm2_launchd_tz', 'Asia/Shanghai')).toBe(''); // no-op when already in sync
    sh('_sync_pm2_launchd_tz', 'Asia/Tokyo');
    expect(readTz(f)).toBe('Asia/Tokyo');
    fs.rmSync(f);
  });

  it('creates EnvironmentVariables when the plist has none; ignores .disabled plists', () => {
    const f = path.join(agents, 'pm2.bare.plist');
    const disabled = path.join(agents, 'pm2.old.plist.disabled');
    fs.writeFileSync(f, plist(''));
    fs.writeFileSync(disabled, plist(''));
    sh('_sync_pm2_launchd_tz', 'Asia/Shanghai');
    expect(readTz(f)).toBe('Asia/Shanghai');
    expect(fs.readFileSync(disabled, 'utf8')).not.toContain('TZ');
    fs.rmSync(f);
    fs.rmSync(disabled);
  });

  it('warns with the sudo fix instead of failing when the plist is read-only', () => {
    const f = path.join(agents, 'pm2.root.plist');
    fs.writeFileSync(f, plist(''));
    fs.chmodSync(f, 0o444);
    const out = sh('_sync_pm2_launchd_tz', 'Asia/Shanghai');
    expect(out).toContain('WARN');
    expect(out).toContain('sudo /usr/libexec/PlistBuddy');
    fs.chmodSync(f, 0o644);
    fs.rmSync(f);
  });
});
