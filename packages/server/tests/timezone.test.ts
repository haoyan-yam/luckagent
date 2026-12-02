import { describe, expect, it } from 'vitest';
import { normalizeTimezone, resolveAppTimezone } from '../src/timezone.js';

// Mirror of the bridge's src/utils/timezone.ts rules (see tests/timezone.test.ts at the repo root).
describe('normalizeTimezone', () => {
  // Intl (Node 22+) accepts offsets, but as process.env.TZ they are POSIX strings with the sign inverted.
  it.each(['+08:00', '-05:00', '+0800', '-0500', '+08', 'GMT+8', 'UTC+8', 'gmt-5', 'Z'])('rejects offset-style %s', (tz) => {
    expect(normalizeTimezone(tz)).toBeNull();
  });

  it('rejects empty, junk and non-strings', () => {
    for (const v of ['', '   ', 'Not/AZone', undefined, null, 8, {}]) expect(normalizeTimezone(v)).toBeNull();
  });

  it('accepts IANA names, canonicalising case and trimming', () => {
    expect(normalizeTimezone('asia/shanghai')).toBe('Asia/Shanghai');
    expect(normalizeTimezone('  Asia/Tokyo  ')).toBe('Asia/Tokyo');
    expect(normalizeTimezone('Etc/GMT-8')).toBe('Etc/GMT-8');
    expect(normalizeTimezone('US/Eastern')).toBe('US/Eastern');
  });
});

describe('resolveAppTimezone', () => {
  it('LUCKAGENT_TIMEZONE > SCHEDULE_TIMEZONE > Asia/Shanghai, canonicalised', () => {
    expect(resolveAppTimezone({ LUCKAGENT_TIMEZONE: 'asia/tokyo', SCHEDULE_TIMEZONE: 'UTC' })).toEqual({ timezone: 'Asia/Tokyo' });
    expect(resolveAppTimezone({ SCHEDULE_TIMEZONE: 'europe/paris' })).toEqual({ timezone: 'Europe/Paris' });
    expect(resolveAppTimezone({})).toEqual({ timezone: 'Asia/Shanghai' });
  });

  it('falls back on an offset without falling through to SCHEDULE_TIMEZONE', () => {
    expect(resolveAppTimezone({ LUCKAGENT_TIMEZONE: 'GMT+8', SCHEDULE_TIMEZONE: 'UTC' })).toEqual({
      timezone: 'Asia/Shanghai',
      invalid: 'LUCKAGENT_TIMEZONE=GMT+8',
    });
  });
});
