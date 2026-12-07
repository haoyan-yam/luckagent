import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { housekeepingDir } from './config.js';

/**
 * When each file first showed up on this machine, as seen by housekeeping.
 *
 * Age used to be max(mtime, ctime): ctime moves when a file arrives (unzip,
 * `cp -p`), which is what we want, but also on migration, restore-from-backup,
 * chmod and xattr changes — one migration made every file "new" again.
 *
 * Keyed by home-relative path + size + mtime, so a file that is moved, renamed
 * or edited counts as new, while copying the whole home (with ~/.luckagent) to
 * another Mac keeps every age. A key seen for the first time starts at
 * max(mtime, ctime) — exactly the old behaviour, so upgrading clears nothing extra.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Forget keys not seen for this long (file gone, archived, or no longer matched). */
const FORGET_AFTER_MS = 30 * DAY;
/** A bulk change: this many files whose arrival is ≥ 7 days after their mtime, all within BULK_WINDOW_H hours. */
const BULK_MIN_FILES = 200;
const BULK_MIN_SHARE = 0.2;
const BULK_WINDOW_H = 3;
const BULK_GAP_MS = 7 * DAY;

/** Many files whose "arrival" falls in one short window though their contents are much older: likely a migration or restore. */
export interface BulkChange {
  from: number;
  to: number;
  files: number;
  total: number;
}

interface LedgerData {
  version: 1;
  /** key → [firstSeenMs, lastSeenMs] */
  entries: Record<string, [number, number]>;
  /** Windows the user said were real arrivals, not a migration. */
  dismissed: Array<{ from: number; to: number }>;
}

export function ledgerPath(): string {
  return path.join(housekeepingDir(), 'first-seen.json');
}

function homeRel(abs: string): string {
  const home = os.homedir();
  const p = abs.normalize('NFC');
  return p.startsWith(home + path.sep) ? `~/${path.relative(home, p).split(path.sep).join('/')}` : p;
}

export function ledgerKey(abs: string, size: number, mtimeMs: number): string {
  return `${homeRel(abs)}\t${size}\t${Math.floor(mtimeMs)}`;
}

function keyMtime(key: string): number {
  return Number(key.slice(key.lastIndexOf('\t') + 1));
}

export class SeenLedger {
  private dirty = false;

  private constructor(private data: LedgerData) {}

  static load(): SeenLedger {
    try {
      const d = JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8')) as LedgerData;
      if (d && d.version === 1 && d.entries && typeof d.entries === 'object') {
        return new SeenLedger({ version: 1, entries: d.entries, dismissed: Array.isArray(d.dismissed) ? d.dismissed : [] });
      }
    } catch {
      /* missing or corrupt → start fresh (ages fall back to max(mtime, ctime)) */
    }
    return new SeenLedger({ version: 1, entries: {}, dismissed: [] });
  }

  get size(): number {
    return Object.keys(this.data.entries).length;
  }

  /** Age basis without recording: the ledger's first-seen, else max(mtime, ctime). */
  peek(abs: string, st: { size: number; mtimeMs: number; ctimeMs: number }): number {
    const e = this.data.entries[ledgerKey(abs, st.size, st.mtimeMs)];
    return e ? Math.max(st.mtimeMs, e[0]) : Math.max(st.mtimeMs, st.ctimeMs);
  }

  /** Age basis for a file the scan just saw; records it (first sight) and refreshes last-seen. */
  observe(abs: string, st: { size: number; mtimeMs: number; ctimeMs: number }, now: number): number {
    const key = ledgerKey(abs, st.size, st.mtimeMs);
    const e = this.data.entries[key];
    if (e) {
      if (now - e[1] > HOUR) {
        e[1] = now;
        this.dirty = true;
      }
      return Math.max(st.mtimeMs, e[0]);
    }
    const first = Math.min(now, Math.max(st.mtimeMs, st.ctimeMs));
    this.data.entries[key] = [first, now];
    this.dirty = true;
    return Math.max(st.mtimeMs, first);
  }

  /** A file put back from the archive / recycle bin counts as just arrived. */
  markFresh(abs: string, size: number, mtimeMs: number, now: number): void {
    this.data.entries[ledgerKey(abs, size, mtimeMs)] = [now, now];
    this.dirty = true;
  }

  prune(now: number): void {
    for (const [k, e] of Object.entries(this.data.entries)) {
      if (now - e[1] > FORGET_AFTER_MS) {
        delete this.data.entries[k];
        this.dirty = true;
      }
    }
  }

  /**
   * The densest BULK_WINDOW_H-hour window of "arrived long after last modified"
   * files, if it is big enough to look like a migration and wasn't dismissed.
   */
  detectBulk(opts: { minFiles?: number; minShare?: number } = {}): BulkChange | null {
    const minFiles = opts.minFiles ?? BULK_MIN_FILES;
    const minShare = opts.minShare ?? BULK_MIN_SHARE;
    const entries = Object.entries(this.data.entries);
    const byHour = new Map<number, number[]>();
    for (const [k, [first]] of entries) {
      if (first - keyMtime(k) < BULK_GAP_MS) continue;
      const h = Math.floor(first / HOUR);
      const list = byHour.get(h);
      if (list) list.push(first);
      else byHour.set(h, [first]);
    }
    let best: BulkChange | null = null;
    for (const h of byHour.keys()) {
      const times: number[] = [];
      for (let i = 0; i < BULK_WINDOW_H; i++) times.push(...(byHour.get(h + i) ?? []));
      if (!best || times.length > best.files) {
        let from = Infinity;
        let to = -Infinity;
        for (const t of times) {
          if (t < from) from = t;
          if (t > to) to = t;
        }
        best = { from, to, files: times.length, total: entries.length };
      }
    }
    if (!best || best.files < minFiles || best.files < entries.length * minShare) return null;
    if (this.data.dismissed.some((d) => d.from <= best!.to && best!.from <= d.to)) return null;
    return best;
  }

  /** Files that "arrived" inside [from, to] are aged from their mtime instead. Returns how many changed. */
  rebase(from: number, to: number): number {
    let n = 0;
    for (const [k, e] of Object.entries(this.data.entries)) {
      if (e[0] < from || e[0] > to) continue;
      const m = keyMtime(k);
      if (m < e[0]) {
        e[0] = m;
        n++;
      }
    }
    if (n) this.dirty = true;
    return n;
  }

  dismiss(from: number, to: number): void {
    this.data.dismissed.push({ from, to });
    this.dirty = true;
  }

  save(): void {
    if (!this.dirty) return;
    const file = ledgerPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, file);
    this.dirty = false;
  }
}
