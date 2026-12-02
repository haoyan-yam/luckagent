import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FALLBACK_TIMEZONE, isValidTimezone, normalizeTimezone, resolveAppTimezone, utcOffsetLabel } from '../src/utils/timezone.js';
import { localDay } from '../src/utils/local-day.js';

describe('resolveAppTimezone', () => {
  it('prefers LUCKAGENT_TIMEZONE over legacy SCHEDULE_TIMEZONE', () => {
    expect(resolveAppTimezone({ LUCKAGENT_TIMEZONE: 'Asia/Tokyo', SCHEDULE_TIMEZONE: 'UTC' })).toEqual({
      timezone: 'Asia/Tokyo',
      source: 'LUCKAGENT_TIMEZONE',
    });
    expect(resolveAppTimezone({ SCHEDULE_TIMEZONE: 'UTC' })).toEqual({ timezone: 'UTC', source: 'SCHEDULE_TIMEZONE' });
  });

  it('defaults to Asia/Shanghai', () => {
    expect(resolveAppTimezone({})).toEqual({ timezone: FALLBACK_TIMEZONE, source: 'default' });
    expect(FALLBACK_TIMEZONE).toBe('Asia/Shanghai');
  });

  it('falls back on an invalid name and reports it', () => {
    const r = resolveAppTimezone({ LUCKAGENT_TIMEZONE: 'GMT+8x' });
    expect(r.timezone).toBe('Asia/Shanghai');
    expect(r.invalid).toBe('LUCKAGENT_TIMEZONE=GMT+8x');
    expect(isValidTimezone('Not/AZone')).toBe(false);
  });
});

describe('utcOffsetLabel', () => {
  it('formats offsets, including US DST', () => {
    expect(utcOffsetLabel('Asia/Shanghai')).toBe('+08:00');
    expect(utcOffsetLabel('UTC')).toBe('+00:00');
    expect(utcOffsetLabel('America/New_York', new Date('2026-01-15T12:00:00Z'))).toBe('-05:00');
    expect(utcOffsetLabel('America/New_York', new Date('2026-07-15T12:00:00Z'))).toBe('-04:00');
  });
});

describe('day boundaries follow the app timezone (TZ pinned to Asia/Shanghai)', () => {
  it('localDay rolls over at Beijing midnight, not host midnight', () => {
    // 2026-11-21 23:30 in New York = 2026-11-22 12:30 in Beijing
    expect(localDay(Date.parse('2026-11-22T04:30:00Z'))).toBe('2026-11-22');
    // 16:00Z = Beijing midnight
    expect(localDay(Date.parse('2026-11-21T15:59:59Z'))).toBe('2026-11-21');
    expect(localDay(Date.parse('2026-11-21T16:00:00Z'))).toBe('2026-11-22');
  });
});

describe('admin-ui renders times via lib/time only', () => {
  it('no page imports dayjs directly', () => {
    const root = path.resolve(__dirname, '../packages/admin-ui/src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(tsx?|jsx?)$/.test(e.name) && !p.endsWith(path.join('lib', 'time.ts'))) {
          if (/from ['"]dayjs(\/[^'"]*)?['"]|new Date\([^)]*\)\.toLocale(Date|Time)?String/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(root, p));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

// Values that Intl (Node 22+) or cron-parser accept but that, as process.env.TZ,
// are POSIX strings with the sign inverted ("+08:00" / "GMT+8" → UTC-8).
const OFFSET_TRAPS = ['+08:00', '-05:00', '+0800', '-0500', '+08', 'GMT+8', 'UTC+8', 'gmt-5', 'Z'];

// packages/server/src/timezone.ts mirrors this; its copy is tested in packages/server/tests/timezone.test.ts.
describe('normalizeTimezone', () => {
  const normalize = normalizeTimezone;
  it.each(OFFSET_TRAPS)('rejects offset-style %s', (tz) => {
    expect(normalize(tz)).toBeNull();
  });

  it('rejects empty, junk and non-strings', () => {
    for (const v of ['', '   ', 'Not/AZone', 'Asia/Shang hai', undefined, null, 8, {}]) {
      expect(normalize(v)).toBeNull();
    }
  });

  it('accepts IANA names, canonicalising case and trimming', () => {
    expect(normalize('Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(normalize('asia/shanghai')).toBe('Asia/Shanghai');
    expect(normalize('  Asia/Tokyo  ')).toBe('Asia/Tokyo');
    expect(normalize('UTC')).toBe('UTC');
    // Etc/GMT-8 is a real IANA zone (= UTC+8); allowed, kept as typed.
    expect(normalize('Etc/GMT-8')).toBe('Etc/GMT-8');
    // Aliases are kept as typed rather than swapped for their canonical zone.
    expect(normalize('US/Eastern')).toBe('US/Eastern');
  });
});

describe('resolveAppTimezone rejects offsets', () => {
  it('falls back to Asia/Shanghai for +08:00 and does not fall through to SCHEDULE_TIMEZONE', () => {
    expect(resolveAppTimezone({ LUCKAGENT_TIMEZONE: '+08:00', SCHEDULE_TIMEZONE: 'UTC' })).toEqual({
      timezone: 'Asia/Shanghai',
      source: 'default',
      invalid: 'LUCKAGENT_TIMEZONE=+08:00',
    });
    expect(isValidTimezone('+08:00')).toBe(false);
  });

  it('returns the canonical name', () => {
    expect(resolveAppTimezone({ LUCKAGENT_TIMEZONE: 'asia/tokyo' }).timezone).toBe('Asia/Tokyo');
  });
});

// End-to-end: what a real process (and its children) sees as local time.
const ROOT = path.resolve(__dirname, '..');
const childEnv = (extra: Record<string, string>) => {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...extra };
  delete env.TZ;
  return env;
};

describe('process local time after applyAppTimezone (child process)', () => {
  const probe = [
    "const m = await import('./src/utils/timezone.ts');",
    'm.applyAppTimezone();',
    "const { execFileSync } = await import('node:child_process');",
    "const child = execFileSync('date', ['-u', '+%H'], { encoding: 'utf8' }).trim();",
    "const childLocal = execFileSync('date', ['+%z'], { encoding: 'utf8' }).trim();",
    'console.log(JSON.stringify({ tz: process.env.TZ, h: new Date(0).getHours(), childLocal, child }));',
  ].join('\n');
  const run = (env: Record<string, string>) =>
    JSON.parse(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
        cwd: ROOT, env: childEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );

  it.each(['+08:00', 'GMT+8', 'UTC+8'])('LUCKAGENT_TIMEZONE=%s ends up at real UTC+8, not UTC-8', (tz) => {
    const r = run({ LUCKAGENT_TIMEZONE: tz });
    expect(r.tz).toBe('Asia/Shanghai');
    expect(r.h).toBe(8); // epoch 0 is 08:00 in Shanghai; 16 would mean the inverted sign
    expect(r.childLocal).toBe('+0800');
  });

  it('honours a valid zone', () => {
    const r = run({ LUCKAGENT_TIMEZONE: 'asia/tokyo' });
    expect(r.tz).toBe('Asia/Tokyo');
    expect(r.h).toBe(9);
    expect(r.childLocal).toBe('+0900');
  });
});

describe('ecosystem.config.cjs pins a validated TZ for pm2 apps', () => {
  const load = (env: Record<string, string>) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['-e', "const c = require('./ecosystem.config.cjs'); console.log(JSON.stringify(c.apps.map(a => [a.env.TZ, a.env.LUCKAGENT_TIMEZONE])))"],
        { cwd: ROOT, env: childEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    ) as [string, string][];

  it.each([
    ['+08:00', 'Asia/Shanghai'],
    ['GMT+8', 'Asia/Shanghai'],
    ['Not/AZone', 'Asia/Shanghai'],
    ['asia/tokyo', 'Asia/Tokyo'],
    ['America/New_York', 'America/New_York'],
  ])('LUCKAGENT_TIMEZONE=%s → %s', (input, expected) => {
    const apps = load({ LUCKAGENT_TIMEZONE: input });
    expect(apps.length).toBeGreaterThan(0);
    for (const [tz, appTz] of apps) {
      expect(tz).toBe(expected);
      expect(appTz).toBe(expected);
    }
  });
});

describe('bin/luckagent TZ prelude', () => {
  // Run the CLI's real prelude (the _env_val helper + the timezone block) in isolation.
  const src = fs.readFileSync(path.join(ROOT, 'bin/luckagent'), 'utf8');
  const envVal = src.match(/^_env_val\(\) \{[\s\S]*?^\}\n/m)?.[0];
  const tzBlock = src.match(/^# --- App timezone[\s\S]*?^unset _app_tz _app_tz_key _canon\n/m)?.[0];

  const run = (env: Record<string, string>, dotenv = '') => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'la-tz-'));
    fs.writeFileSync(path.join(home, '.env'), dotenv);
    const script = `set -euo pipefail\n${envVal}\n${tzBlock}\necho "$TZ|$(date -r 0 +%H 2>/dev/null || date -d @0 +%H)"`;
    const out = execFileSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH ?? '', LUCKAGENT_HOME: home, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    fs.rmSync(home, { recursive: true, force: true });
    const [tz, hour] = out.split('|');
    return { tz, hour };
  };

  it('extracted the prelude', () => {
    expect(envVal).toBeTruthy();
    expect(tzBlock).toBeTruthy();
  });

  it.each(['+08:00', 'GMT+8', 'UTC+8', '-0500', 'Not/AZone', '../etc/passwd', 'zone.tab'])(
    'LUCKAGENT_TIMEZONE=%s falls back to Asia/Shanghai (real UTC+8)',
    (tz) => {
      expect(run({ LUCKAGENT_TIMEZONE: tz })).toEqual({ tz: 'Asia/Shanghai', hour: '08' });
    },
  );

  it('accepts valid zones, from env or .env, and SCHEDULE_TIMEZONE as legacy fallback', () => {
    expect(run({ LUCKAGENT_TIMEZONE: 'Asia/Tokyo' })).toEqual({ tz: 'Asia/Tokyo', hour: '09' });
    expect(run({}, 'LUCKAGENT_TIMEZONE="America/New_York"  # comment\n')).toEqual({ tz: 'America/New_York', hour: '19' });
    expect(run({}, 'SCHEDULE_TIMEZONE=Etc/GMT-8\n')).toEqual({ tz: 'Etc/GMT-8', hour: '08' });
    expect(run({}, '')).toEqual({ tz: 'Asia/Shanghai', hour: '08' });
  });

  it('canonicalises case so it also works on case-sensitive filesystems', () => {
    const r = run({ LUCKAGENT_TIMEZONE: 'asia/tokyo' });
    expect(r.hour).toBe('09');
    expect(r.tz.toLowerCase()).toBe('asia/tokyo');
  });
});
