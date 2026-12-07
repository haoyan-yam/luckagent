import * as path from 'node:path';
import { resolveWithinRoot } from './managed-path.js';

/** Max bytes for the whole saved file name (APFS/ext4 limit is 255). */
const MAX_NAME_BYTES = 240;

/** Trim a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  for (const ch of s) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
}

/**
 * Make a sender-supplied file name safe to use as ONE path segment. The name
 * comes straight from the message (anyone who can post in the chat, or call
 * the OpenAPI as a member, controls it), so `../../.zshrc` or `a/b` must never
 * become directory traversal: only the last component is kept, separators and
 * control characters are replaced, and `.`/`..`/empty fall back to `fallback`.
 */
export function sanitizeFileName(name: string | undefined, fallback = 'file.bin'): string {
  const last = (name ?? '').split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = last.replace(/[\u0000-\u001f\u007f]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

/** Feishu resource keys are `[A-Za-z0-9_-]`; anything else is replaced, never trusted. */
function sanitizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]/g, '_') || 'key';
}

/**
 * Where a downloaded chat attachment is saved: `<dir>/<key>.png` for images,
 * `<dir>/<key>_<fileName>` for files. Always a direct child of `dir`.
 */
export function attachmentSavePath(
  dir: string,
  kind: 'image' | 'file',
  key: string,
  fileName?: string,
  fallbackName = 'file.bin',
): string {
  const safeKey = sanitizeKey(key);
  let base: string;
  if (kind === 'image') {
    base = `${safeKey}.png`;
  } else {
    const name = sanitizeFileName(fileName, fallbackName);
    const prefix = `${safeKey}_`;
    const budget = MAX_NAME_BYTES - Buffer.byteLength(prefix, 'utf8');
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    const fitted = Buffer.byteLength(name, 'utf8') <= budget
      ? name
      : truncateBytes(stem, Math.max(1, budget - Buffer.byteLength(ext, 'utf8'))) + truncateBytes(ext, 32);
    base = prefix + fitted;
  }
  const resolved = resolveWithinRoot(dir, base);
  // Unreachable after sanitising — kept so a future change can't regress silently.
  if (!resolved || path.dirname(resolved) !== path.resolve(dir)) {
    throw new Error(`attachment path escapes download dir: ${JSON.stringify(base)}`);
  }
  return resolved;
}
