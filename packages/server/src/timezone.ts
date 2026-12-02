/**
 * Mirror of src/utils/timezone.ts normalizeTimezone (this package can't import
 * the bridge). Rejects UTC offsets like "+08:00": Intl accepts them, but as a
 * process TZ they are read as POSIX strings with the sign inverted (→ UTC-8).
 */
export const FALLBACK_TIMEZONE = 'Asia/Shanghai';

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

/** LUCKAGENT_TIMEZONE > SCHEDULE_TIMEZONE > Asia/Shanghai; first non-empty value wins. */
export function resolveAppTimezone(env: NodeJS.ProcessEnv = process.env): { timezone: string; invalid?: string } {
  for (const key of ['LUCKAGENT_TIMEZONE', 'SCHEDULE_TIMEZONE'] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const tz = normalizeTimezone(raw);
    return tz ? { timezone: tz } : { timezone: FALLBACK_TIMEZONE, invalid: `${key}=${raw}` };
  }
  return { timezone: FALLBACK_TIMEZONE };
}
