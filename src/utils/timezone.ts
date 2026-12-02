import * as fs from 'node:fs';

/**
 * [design-note V] App-wide timezone. The host machine may sit in a different zone (e.g. a US
 * server) than the people using the bots (GMT+8), so every process pins
 * `process.env.TZ` to one configured IANA zone at startup. Child processes
 * (bot engine sessions, python scripts, `date`) inherit it.
 *
 * Source: LUCKAGENT_TIMEZONE > SCHEDULE_TIMEZONE (legacy) > Asia/Shanghai.
 * Use IANA names — NOT "GMT+8" (POSIX TZ strings invert the sign) and
 * NOT "Etc/GMT-8" unless you really mean it.
 */
export const FALLBACK_TIMEZONE = 'Asia/Shanghai';

/**
 * Canonical IANA name for `tz`, or null if it can't be used as the process TZ.
 *
 * Intl alone is not enough: Node 22+ also accepts UTC offsets ("+08:00",
 * "-0500"), which cron-parser honours correctly but which, written into
 * process.env.TZ, are read as POSIX TZ strings with the sign inverted —
 * "+08:00" makes local time UTC-8 while cron fires at UTC+8. So offsets are
 * rejected outright. Case is canonicalised ("asia/shanghai" → "Asia/Shanghai")
 * because Linux zoneinfo lookups are case-sensitive; aliases are kept as typed.
 */
export function normalizeTimezone(tz: unknown): string | null {
  if (typeof tz !== 'string') return null;
  const raw = tz.trim();
  if (!raw || /^[+-]/.test(raw)) return null;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (/^[+-]/.test(resolved)) return null;
  return resolved.toLowerCase() === raw.toLowerCase() ? resolved : raw;
}

export function isValidTimezone(tz: unknown): boolean {
  return normalizeTimezone(tz) !== null;
}

export interface ResolvedTimezone {
  timezone: string;
  /** Where the value came from. */
  source: 'LUCKAGENT_TIMEZONE' | 'SCHEDULE_TIMEZONE' | 'default';
  /** Set when a configured value was rejected and we fell back. */
  invalid?: string;
}

export function resolveAppTimezone(env: NodeJS.ProcessEnv = process.env): ResolvedTimezone {
  for (const key of ['LUCKAGENT_TIMEZONE', 'SCHEDULE_TIMEZONE'] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const tz = normalizeTimezone(raw);
    if (tz) return { timezone: tz, source: key };
    return { timezone: FALLBACK_TIMEZONE, source: 'default', invalid: `${key}=${raw}` };
  }
  return { timezone: FALLBACK_TIMEZONE, source: 'default' };
}

let applied: ResolvedTimezone | null = null;

/** Pin process.env.TZ to the app timezone. Idempotent; call right after env files load. */
export function applyAppTimezone(env: NodeJS.ProcessEnv = process.env): ResolvedTimezone {
  const r = resolveAppTimezone(env);
  if (r.invalid) {
    console.warn(`[luckagent] invalid timezone ${r.invalid}, falling back to ${r.timezone}`);
  }
  process.env.TZ = r.timezone;
  applied = r;
  return r;
}

/** The effective app timezone (resolves lazily if applyAppTimezone hasn't run). */
export function appTimezone(): string {
  return (applied ?? resolveAppTimezone()).timezone;
}

/** "+08:00"-style UTC offset of `tz` at `at`. */
export function utcOffsetLabel(tz: string, at: Date = new Date()): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  // "GMT+08:00" / "GMT" (for UTC)
  const m = part?.match(/GMT([+-]\d{2}:\d{2})?/);
  return m?.[1] ?? '+00:00';
}

/**
 * Host machine's system zone (for diagnostics). Read from the OS, not from
 * Intl: pm2 already launches us with TZ=<app zone>, so Intl would just echo
 * the app timezone back.
 */
export const HOST_TIMEZONE: string = (() => {
  try {
    const link = fs.readlinkSync('/etc/localtime'); // macOS / most Linux
    const i = link.indexOf('zoneinfo/');
    if (i >= 0) return link.slice(i + 'zoneinfo/'.length);
  } catch { /* not a symlink / no such file */ }
  try {
    const name = fs.readFileSync('/etc/timezone', 'utf8').trim(); // Debian
    if (name) return name;
  } catch { /* absent */ }
  if (!process.env.TZ) {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown'; // Windows etc.
    } catch { /* fallthrough */ }
  }
  return 'unknown';
})();
