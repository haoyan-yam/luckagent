import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Logger } from '../utils/logger.js';
import { nextCronOccurrence } from '../scheduler/cron-utils.js';
import { housekeepingDir, readConfig, rootProblem, writeConfig, type AlertConfig, type AlertRecipient, type HousekeepingConfig, type HousekeepingRule } from './config.js';
import { SeenLedger, type BulkChange } from './ledger.js';
import { archiveFile, archiveTargetStatus, diskUsage, folderSize, listTrashBatches, purgeTrashBatch, restoreFile, trashBatchDir, trashFile, type ActionResult } from './actions.js';
import { buildProtection, protectedReason } from './protect.js';
import { checkExtractedZip, isCodexExecSession, listMatches, ProjectFileIndex, ruleRoot, type Candidate } from './scan.js';

/**
 * deferred = would qualify, but a pressure rule's disk isn't full enough to need it (yet).
 * purged = was trashed, then deleted for good when its recycle-bin batch passed trash.keepDays.
 */
export type EntryStatus = 'pending' | 'archived' | 'trashed' | 'skipped' | 'error' | 'protected' | 'restored' | 'deferred' | 'purged';

export interface RunEntry {
  ruleId: string;
  path: string;
  size: number;
  mtimeMs: number;
  /** max(mtime, first seen on this machine) at scan time — what "age" is measured from. */
  touchedMs?: number;
  status: EntryStatus;
  dest?: string;
  sha1?: string;
  note?: string;
}

export interface RuleSummary {
  id: string;
  name: string;
  action: HousekeepingRule['action'];
  trigger?: HousekeepingRule['trigger'];
  matched: number;
  matchedBytes: number;
  done: number;
  doneBytes: number;
  skipped: number;
  errors: number;
  /** Matched but kept: referenced by memory / skills / active scripts, or newest of a series. */
  protected?: number;
  protectedBytes?: number;
  /** Pressure rules: qualified but not needed this time (disk not full enough). Real runs only count these. */
  deferred?: number;
  deferredBytes?: number;
  /** Why the whole rule didn't run (e.g. drive not connected). */
  skippedReason?: string;
}

/** One disk that pressure rules live on, as seen by a run. Bytes, not percent, so nothing is rounded twice. */
export interface PressureStat {
  /** Root of the first pressure rule on this disk (a readable name for it). */
  root: string;
  ruleIds: string[];
  totalBytes: number;
  usedBefore: number;
  usedAfter?: number;
  startUsedPct: number;
  stopUsedPct: number;
  triggered: boolean;
  /** How much must go to get back down to stopUsedPct (0 when not triggered). */
  needBytes: number;
  candidates: number;
  candidateBytes: number;
  /** Archived (real run) or planned (preview). */
  doneBytes: number;
}

export type RunTrigger = 'manual' | 'schedule' | 'pressure';

/** One recycle-bin batch folder that a run deleted for good (or, in a preview, would). */
export interface TrashBatchStat {
  dir: string;
  /** When it went into the recycle bin. */
  at: number;
  files: number;
  bytes: number;
  status: 'pending' | 'purged' | 'error';
  note?: string;
}

/** Emptying old recycle-bin batches, as done (or planned) by a full run. */
export interface TrashPurgeStat {
  keepDays: number;
  /** Batches that went in before this are due. */
  cutoff: number;
  batches: TrashBatchStat[];
  files: number;
  bytes: number;
  /** The recycle bin couldn't be read at all. */
  error?: string;
}

/** A batch still in the recycle bin, and when a run will delete it (admin page). */
export interface TrashBatchInfo {
  dir: string;
  at: number;
  files: number;
  bytes: number;
  /** First day a full run deletes it; null = keepDays is 0. */
  purgeFrom: number | null;
}

interface PoolItem {
  c: Candidate & { note?: string };
  rule: HousekeepingRule;
  sum: RuleSummary;
}

export interface RunSummary {
  id: string;
  trigger: RunTrigger;
  dryRun: boolean;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  phase?: string;
  rules: RuleSummary[];
  totals: { matched: number; matchedBytes: number; done: number; doneBytes: number; skipped: number; errors: number; protected?: number; protectedBytes?: number; deferred?: number; deferredBytes?: number };
  pressure?: PressureStat[];
  trashPurge?: TrashPurgeStat;
  freeBefore?: number;
  freeAfter?: number;
  archiveRoot?: string;
  trashDir?: string;
  error?: string;
  /** Problems worth a human's attention (also sent as a Feishu notice when alerts are on). */
  warnings?: string[];
}

export interface RunRecord extends RunSummary {
  entries: RunEntry[];
}

/** Sends a Feishu notice as `bot` to one recipient (private message or chat). Injected by the bridge (needs the bot registry). */
export type Notifier = (bot: string, to: AlertRecipient, title: string, content: string) => Promise<void>;

export interface ServiceOptions {
  /** Clock override (tests). */
  now?: () => number;
  notify?: Notifier;
  /** Disk usage of the volume holding a path (tests). */
  diskUsage?: (p: string) => { totalBytes: number; freeBytes: number };
}

const KEEP_RUNS = 200;
const KEEP_PREVIEWS = 30;
const MAX_TIMEOUT = 2 ** 31 - 1;
const DISK_CHECK_MS = 60 * 60 * 1000;
const LOW_DISK_REPEAT_MS = 24 * 60 * 60 * 1000;
/** A disk that is still over the line after a pressure run gets another try at most this often. */
const PRESSURE_RETRY_MS = 6 * 60 * 60 * 1000;
/** A handful of failures is noise (a file in use); more than this is worth a ping. */
const ERROR_ALERT_THRESHOLD = 5;
const GB = 1024 ** 3;
/** The archive drive is big; warn while there is still room to plan a second drive. */
const ARCHIVE_MIN_FREE_GB = 50;

function runsDir(): string {
  return path.join(housekeepingDir(), 'runs');
}

/** Every archived file, across all runs and drives — survives run-log pruning and works without the drive. */
export function localArchiveIndexPath(): string {
  return path.join(housekeepingDir(), '归档总清单.tsv');
}

/** Series keys of everything ever archived (from the local cumulative index). */
function archivedSeriesKeys(): Set<string> {
  const out = new Set<string>();
  try {
    for (const line of fs.readFileSync(localArchiveIndexPath(), 'utf-8').split('\n')) {
      const orig = line.split('\t')[4];
      if (orig && orig.startsWith('/')) out.add(seriesKey(orig));
    }
  } catch {
    /* no history yet */
  }
  return out;
}

function summarize(r: RunRecord): RunSummary {
  const { entries: _e, ...rest } = r;
  return rest;
}

function recomputeTotals(r: RunSummary): void {
  const t = { matched: 0, matchedBytes: 0, done: 0, doneBytes: 0, skipped: 0, errors: 0, protected: 0, protectedBytes: 0, deferred: 0, deferredBytes: 0 };
  for (const s of r.rules) {
    t.matched += s.matched;
    t.matchedBytes += s.matchedBytes;
    t.done += s.done;
    t.doneBytes += s.doneBytes;
    t.skipped += s.skipped;
    t.errors += s.errors;
    t.protected += s.protected ?? 0;
    t.protectedBytes += s.protectedBytes ?? 0;
    t.deferred += s.deferred ?? 0;
    t.deferredBytes += s.deferredBytes ?? 0;
  }
  r.totals = t;
}

function safeId(id: string): boolean {
  return /^[\w-]{1,64}$/.test(id);
}

/** Folder + name with every digit run folded: `_arc_master_0831_1108.pkl` → `_arc_master_#_#.pkl`. */
export function seriesKey(abs: string): string {
  return path.join(path.dirname(abs), path.basename(abs).toLowerCase().replace(/\d+/g, '#'));
}

const fmtGB = (b?: number) => (b == null ? '—' : `${(b / GB).toFixed(1)}G`);
const pct = (used: number, total: number) => `${total > 0 ? Math.round((used / total) * 100) : 0}%`;
const TRIGGER_LABEL: Record<RunTrigger, string> = { manual: '手动', schedule: '定时', pressure: '磁盘紧张自动' };

export class HousekeepingService {
  private timer: NodeJS.Timeout | null = null;
  private diskTimer: NodeJS.Timeout | null = null;
  private nextRunAt: number | null = null;
  private current: RunRecord | null = null;
  private cancelRequested = false;
  private lastLowDiskAlertAt = 0;
  private lastLowArchiveAlertAt = 0;
  private lastPressureRunAt = 0;
  private seen: SeenLedger | null = null;
  /** undefined = not computed since the last run. */
  private bulkCache: BulkChange | null | undefined;
  private readonly now: () => number;

  constructor(
    private logger?: Logger,
    /** bots.json — used to find each bot's memory so files it references are never touched. */
    private botsConfigPath?: string,
    private opts: ServiceOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  // ---------------- config ----------------

  getConfig(): HousekeepingConfig {
    return readConfig();
  }

  saveConfig(cfg: HousekeepingConfig): void {
    writeConfig(cfg);
    this.reschedule();
  }

  // ---------------- scheduling ----------------

  start(): void {
    this.reschedule();
    this.diskTimer = setInterval(() => void this.checkDisk(), DISK_CHECK_MS);
    this.diskTimer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.diskTimer) clearInterval(this.diskTimer);
    this.timer = null;
    this.diskTimer = null;
    this.nextRunAt = null;
    this.cancelRequested = true;
  }

  getNextRunAt(): number | null {
    return this.nextRunAt;
  }

  reschedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
    const cfg = readConfig();
    if (!cfg.schedule.enabled) return;
    try {
      this.nextRunAt = nextCronOccurrence(cfg.schedule.cron);
    } catch {
      return;
    }
    this.arm();
  }

  private arm(): void {
    if (this.nextRunAt === null) return;
    const delay = Math.max(0, this.nextRunAt - Date.now());
    this.timer = setTimeout(() => {
      if (this.nextRunAt !== null && Date.now() < this.nextRunAt - 1000) {
        this.arm(); // long waits are chained through MAX_TIMEOUT
        return;
      }
      if (this.current) {
        this.logger?.warn('housekeeping: previous run still going, skipping scheduled run');
      } else {
        void this.run({ trigger: 'schedule', dryRun: false }).catch(() => undefined);
      }
      this.reschedule();
    }, Math.min(delay, MAX_TIMEOUT));
    this.timer.unref?.();
  }

  // ---------------- alerts ----------------

  /** Sends to every recipient; true if at least one got it. */
  private async notify(alert: AlertConfig, title: string, content: string): Promise<boolean> {
    if (!alert.enabled || !alert.bot || !alert.recipients.length || !this.opts.notify) return false;
    let any = false;
    for (const to of alert.recipients) {
      try {
        await this.opts.notify(alert.bot, to, title, content);
        any = true;
      } catch (e) {
        this.logger?.warn({ err: (e as Error).message, to: to.id }, 'housekeeping: alert failed');
      }
    }
    return any;
  }

  async testAlert(): Promise<boolean> {
    const { alert } = readConfig();
    let free = '—';
    try {
      free = fmtGB(diskUsage().freeBytes);
    } catch {
      /* ignore */
    }
    return this.notify(alert, '✅ 清理归档提醒测试', `以后出现执行失败、硬盘没接上、出错较多或可用空间低于 ${alert.minFreeGB}G 时，会发到这里。\n当前可用空间 ${free}。`);
  }

  /**
   * Hourly: start a pressure run if a disk is over its line (see checkPressure), and warn (each at most once a day) when the Mac's disk drops below the
   * alert threshold, or the archive drive below ARCHIVE_MIN_FREE_GB.
   */
  async checkDisk(): Promise<boolean> {
    void this.checkPressure().catch((e) => this.logger?.warn({ err: (e as Error).message }, 'housekeeping: pressure run failed'));
    const cfg = readConfig();
    const { alert } = cfg;
    if (!alert.enabled) return false;
    let sentAny = false;
    let free: number | null = null;
    try {
      free = diskUsage().freeBytes;
    } catch {
      /* ignore */
    }
    if (free != null && free < alert.minFreeGB * GB && this.now() - this.lastLowDiskAlertAt >= LOW_DISK_REPEAT_MS) {
      const sent = await this.notify(
        alert,
        '⚠️ 本机磁盘快满了',
        `可用空间只剩 ${fmtGB(free)}（提醒线 ${alert.minFreeGB}G）。\n可以到管理台「清理归档」先预览、再执行；归档规则需要接上 NAS 硬盘。`,
      );
      if (sent) this.lastLowDiskAlertAt = this.now();
      sentAny ||= sent;
    }
    const archive = cfg.archiveRoot ? archiveTargetStatus(cfg.archiveRoot) : null;
    if (archive?.ok && archive.freeBytes != null && archive.freeBytes < ARCHIVE_MIN_FREE_GB * GB && this.now() - this.lastLowArchiveAlertAt >= LOW_DISK_REPEAT_MS) {
      const sent = await this.notify(
        alert,
        '⚠️ NAS 归档硬盘快满了',
        `归档硬盘（${archive.root}）只剩 ${fmtGB(archive.freeBytes)}。\n满了以后归档会失败、本机空间就腾不出来，需要清理硬盘或换一块更大的。`,
      );
      if (sent) this.lastLowArchiveAlertAt = this.now();
      sentAny ||= sent;
    }
    return sentAny;
  }

  /** Work out what in a finished run needs a human, record it on the run, and notify. */
  private async reportRun(run: RunRecord, cfg: HousekeepingConfig): Promise<void> {
    if (run.dryRun) return;
    const w: string[] = [];
    if (run.status === 'failed') w.push(`执行失败：${run.error ?? '未知原因'}`);
    for (const r of run.rules) if (r.skippedReason) w.push(`「${r.name}」没有执行：${r.skippedReason}`);
    if (run.totals.errors >= ERROR_ALERT_THRESHOLD) w.push(`有 ${run.totals.errors} 个文件处理出错，详见执行记录`);
    const lowDisk = run.freeAfter != null && run.freeAfter < cfg.alert.minFreeGB * GB;
    if (lowDisk) w.push(`清理后可用空间只有 ${fmtGB(run.freeAfter)}，低于提醒线 ${cfg.alert.minFreeGB}G`);
    const tp = run.trashPurge;
    if (tp?.error) w.push(`没能清理回收站里的旧批次：${tp.error}`);
    for (const b of tp?.batches ?? []) if (b.status === 'error') w.push(`回收站批次 ${path.basename(b.dir)} 没删掉：${b.note ?? '未知原因'}`);
    for (const v of run.pressure ?? []) {
      const after = v.usedAfter ?? v.usedBefore - v.doneBytes;
      if (v.triggered && after > (v.totalBytes * v.startUsedPct) / 100) {
        w.push(`${v.root} 所在磁盘清理后用量仍有 ${pct(after, v.totalBytes)}，高于开始归档线 ${v.startUsedPct}%：能归档的旧文件不够，需要人工清理或调整规则`);
      }
    }
    if (!w.length) return;
    run.warnings = w;
    this.persist(run);
    const head = `${TRIGGER_LABEL[run.trigger]}清理 ${new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}`;
    const body = `${w.map((x) => `• ${x}`).join('\n')}\n\n已处理 ${run.totals.done} 个（${fmtGB(run.totals.doneBytes)}），可用空间 ${fmtGB(run.freeBefore)} → ${fmtGB(run.freeAfter)}`;
    const sent = await this.notify(cfg.alert, `⚠️ 清理归档需要处理：${head}`, body);
    if (sent && lowDisk) this.lastLowDiskAlertAt = this.now();
  }

  // ---------------- runs ----------------

  getCurrent(): RunSummary | null {
    return this.current ? summarize(this.current) : null;
  }

  cancel(): boolean {
    if (!this.current) return false;
    this.cancelRequested = true;
    return true;
  }

  /** Reads only the small `<id>.sum.json` files — full logs can be MBs each and the page polls this. */
  listRuns(limit = 50): RunSummary[] {
    let files: string[];
    try {
      files = fs.readdirSync(runsDir());
    } catch {
      return [];
    }
    const out: RunSummary[] = [];
    for (const f of files) {
      if (!f.endsWith('.sum.json')) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(runsDir(), f), 'utf-8')) as RunSummary);
      } catch {
        /* skip corrupt */
      }
    }
    if (this.current && !out.some((r) => r.id === this.current!.id)) out.push(summarize(this.current));
    return out.sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  }

  getRun(id: string): RunRecord | null {
    if (this.current?.id === id) return this.current;
    if (!safeId(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(runsDir(), `${id}.json`), 'utf-8')) as RunRecord;
    } catch {
      return null;
    }
  }

  private persist(r: RunRecord): void {
    try {
      fs.mkdirSync(runsDir(), { recursive: true });
      const file = path.join(runsDir(), `${r.id}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(r));
      fs.renameSync(`${file}.tmp`, file);
      const sum = path.join(runsDir(), `${r.id}.sum.json`);
      fs.writeFileSync(`${sum}.tmp`, JSON.stringify(summarize(r)));
      fs.renameSync(`${sum}.tmp`, sum);
    } catch (e) {
      this.logger?.warn({ err: (e as Error).message }, 'housekeeping: failed to write run log');
    }
  }

  /** Real runs and previews are kept separately, so a burst of previews never pushes real history out. */
  private prune(): void {
    try {
      const ids = fs
        .readdirSync(runsDir())
        .filter((f) => f.endsWith('.sum.json'))
        .map((f) => f.slice(0, -'.sum.json'.length))
        .map((id) => ({ id, t: fs.statSync(path.join(runsDir(), `${id}.sum.json`)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      const previews = ids.filter((x) => x.id.startsWith('p-'));
      const real = ids.filter((x) => !x.id.startsWith('p-'));
      for (const { id } of [...previews.slice(KEEP_PREVIEWS), ...real.slice(KEEP_RUNS)]) {
        for (const f of [`${id}.json`, `${id}.sum.json`]) fs.rmSync(path.join(runsDir(), f), { force: true });
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Start a run in the background and return its id. Throws if one is already running.
   * dryRun = scan only (预览): records what would be processed, touches nothing.
   */
  startRun(opts: { trigger: RunTrigger; dryRun: boolean; ruleIds?: string[] }): string {
    if (this.current) throw new Error('已有任务在执行');
    const id = this.newRun(opts);
    void this.execute(opts.ruleIds).catch(() => undefined);
    return id;
  }

  /** Run to completion (used by the scheduler and tests). */
  async run(opts: { trigger: RunTrigger; dryRun: boolean; ruleIds?: string[] }): Promise<RunRecord> {
    if (this.current) throw new Error('已有任务在执行');
    this.newRun(opts);
    return this.execute(opts.ruleIds);
  }

  private newRun(opts: { trigger: RunTrigger; dryRun: boolean }): string {
    const now = Date.now();
    const d = new Date(now);
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomUUID().slice(0, 4)}`;
    const id = opts.dryRun ? `p-${stamp}` : stamp;
    this.cancelRequested = false;
    this.current = {
      id,
      trigger: opts.trigger,
      dryRun: opts.dryRun,
      status: 'running',
      startedAt: now,
      phase: '准备中',
      rules: [],
      totals: { matched: 0, matchedBytes: 0, done: 0, doneBytes: 0, skipped: 0, errors: 0 },
      entries: [],
    };
    return id;
  }

  /**
   * Runs {@link executeRun}, guaranteeing the run lock is released. The setup
   * steps before executeRun's own try/finally (reading config, scanning what
   * memories protect, …) can throw — e.g. an unreadable memory dir — and
   * before this wrapper that left `current` set forever: every later manual,
   * scheduled and pressure run was refused as "already running", silently.
   */
  private async execute(ruleIds?: string[]): Promise<RunRecord> {
    const run = this.current!;
    try {
      return await this.executeRun(ruleIds);
    } catch (e) {
      if (this.current === run) {
        run.status = 'failed';
        run.error = `准备阶段出错，本次没有处理任何文件：${(e as Error).message}`;
        run.phase = undefined;
        run.finishedAt = Date.now();
        try {
          this.persist(run);
        } catch {
          /* best effort */
        }
        this.current = null;
      }
      this.logger?.error({ runId: run.id, err: (e as Error).message }, 'housekeeping: run failed');
      throw e;
    }
  }

  private async executeRun(ruleIds?: string[]): Promise<RunRecord> {
    const run = this.current!;
    const cfg = readConfig();
    const ruleIdsGiven = !!ruleIds?.length;
    const rules = cfg.rules.filter((r) => (ruleIdsGiven ? ruleIds!.includes(r.id) : r.enabled));
    try {
      run.freeBefore = diskUsage().freeBytes;
    } catch {
      /* ignore */
    }
    const archive = archiveTargetStatus(cfg.archiveRoot);
    if (archive.ok) run.archiveRoot = archive.root;
    const batchDir = trashBatchDir(run.startedAt);
    const zipIndex = new ProjectFileIndex();
    run.phase = '读取各 bot 的记忆、技能和脚本引用的文件';
    const protection = buildProtection(this.botsConfigPath, this.now());
    if (protection.bots === 0 && !run.dryRun) {
      // Without bots.json we can't tell which files memories rely on — don't guess.
      run.status = 'failed';
      run.error = '读不到 bots.json，无法确认哪些文件被记忆引用，本次没有处理任何文件';
      run.phase = undefined;
      run.finishedAt = Date.now();
      this.persist(run);
      this.current = null;
      await this.reportRun(run, cfg);
      return run;
    }
    const stop = () => this.cancelRequested;
    const ledger = this.ledger();
    const basis = (abs: string, st: fs.Stats) => ledger.observe(abs, st, this.now());
    // Disk state is read once up front: whether a pressure rule archives at all is decided before scanning.
    const volumes = this.pressureVolumes(cfg, rules);
    const pools = new Map<PressureStat, PoolItem[]>();
    run.pressure = [...volumes.values()];
    this.logger?.info({ runId: run.id, dryRun: run.dryRun, trigger: run.trigger, rules: rules.map((r) => r.id) }, 'housekeeping: run started');

    try {
      for (const rule of rules) {
        if (stop()) break;
        const sum: RuleSummary = { id: rule.id, name: rule.name, action: rule.action, trigger: rule.trigger, matched: 0, matchedBytes: 0, done: 0, doneBytes: 0, skipped: 0, errors: 0, protected: 0, protectedBytes: 0, deferred: 0, deferredBytes: 0 };
        run.rules.push(sum);
        const problem = rootProblem(rule.root, cfg.archiveRoot);
        if (problem) {
          sum.skippedReason = problem;
          continue;
        }
        if (!fs.existsSync(ruleRoot(rule))) {
          sum.skippedReason = `目录不存在：${rule.root}`;
          continue;
        }
        const vol = rule.trigger === 'pressure' ? volumes.get(this.volumeKey(ruleRoot(rule))) : undefined;
        // A pressure rule whose disk isn't tight archives nothing, so a missing drive doesn't matter —
        // it still scans, to keep first-seen times current.
        if (rule.action === 'archive' && !archive.ok && !(vol && !vol.triggered)) {
          // 预览照样列出命中文件，只提示执行时会跳过
          sum.skippedReason = run.dryRun ? `执行时会跳过：${archive.reason}` : `没有归档：${archive.reason}`;
          if (!run.dryRun) continue;
        }

        run.phase = `扫描「${rule.name}」`;
        const found = await this.filterByKind(rule, await listMatches(rule, this.now(), stop, basis), zipIndex, run, stop);
        const latest = rule.keepLatestPerSeries ? this.latestOfSeries(found, ledger) : new Set<string>();
        const matches: typeof found = [];
        for (const c of found) {
          const why = protectedReason(protection, c.abs) ?? (latest.has(c.abs) ? '同一系列里最新的一版（下次还要接着用）' : null);
          if (!why) {
            matches.push(c);
            continue;
          }
          sum.protected!++;
          sum.protectedBytes! += c.size;
          run.entries.push({ ruleId: rule.id, path: c.abs, size: c.size, mtimeMs: c.mtimeMs, touchedMs: c.touchedMs, status: 'protected', note: why });
        }
        if (vol) {
          // Archived later, together with every pressure rule on the same disk, oldest first.
          let pool = pools.get(vol);
          if (!pool) pools.set(vol, (pool = []));
          for (const c of matches) pool.push({ c, rule, sum });
          recomputeTotals(run);
          continue;
        }
        const ruleEntries: RunEntry[] = matches.map((c) => ({
          ruleId: rule.id,
          path: c.abs,
          size: c.size,
          mtimeMs: c.mtimeMs,
          touchedMs: c.touchedMs,
          status: 'pending',
          note: c.note,
        }));
        run.entries.push(...ruleEntries);
        sum.matched = matches.length;
        sum.matchedBytes = matches.reduce((n, c) => n + c.size, 0);
        recomputeTotals(run);
        if (run.dryRun) continue;

        let i = 0;
        for (const c of matches) {
          if (stop()) break;
          i++;
          run.phase = `${rule.action === 'archive' ? '归档' : '移到回收站'}「${rule.name}」 ${i}/${matches.length}`;
          const res: ActionResult = rule.action === 'archive' ? await archiveFile(c, cfg.archiveRoot) : await trashFile(c, batchDir);
          this.applyResult(run, sum, ruleEntries[i - 1], c, res, cfg, batchDir);
        }
        this.persist(run);
      }

      for (const vol of volumes.values()) {
        if (stop()) break;
        await this.drainPressure(run, vol, pools.get(vol) ?? [], cfg, archive.ok, stop);
      }
      if (!stop() && !ruleIdsGiven) {
        ledger.prune(this.now());
        await this.purgeTrash(run, cfg);
      }
      run.status = this.cancelRequested ? 'cancelled' : 'done';
    } catch (e) {
      run.status = 'failed';
      run.error = (e as Error).message;
    } finally {
      run.phase = undefined;
      run.finishedAt = Date.now();
      try {
        run.freeAfter = diskUsage().freeBytes;
      } catch {
        /* ignore */
      }
      for (const v of run.pressure ?? []) {
        try {
          const u = this.usage(v.root);
          v.usedAfter = u.totalBytes - u.freeBytes;
        } catch {
          /* ignore */
        }
      }
      try {
        ledger.save();
      } catch (e) {
        this.logger?.warn({ err: (e as Error).message }, 'housekeeping: failed to save first-seen ledger');
      }
      this.bulkCache = undefined;
      // A full real run already did what a pressure run would; don't start another right after it.
      if (!run.dryRun && !ruleIdsGiven) this.lastPressureRunAt = this.now();
      recomputeTotals(run);
      this.persist(run);
      this.prune();
      this.current = null;
      this.logger?.info(
        { runId: run.id, status: run.status, dryRun: run.dryRun, ...run.totals },
        'housekeeping: run finished',
      );
    }
    await this.reportRun(run, cfg);
    return run;
  }

  /**
   * For each candidate, is it the newest file of a real version series in its
   * folder? A series is real when it has ≥2 files now, or had earlier versions
   * archived (so a baseline that is alone after its predecessors left stays put).
   * A one-off file (a task folder's only `T.pkl`) is not a series and goes
   * normally — otherwise every task folder would pin its caches forever.
   * Newer siblings that didn't match (too young) count too.
   */
  private latestOfSeries(cands: Candidate[], ledger: SeenLedger): Set<string> {
    const archivedSeries = archivedSeriesKeys();
    const newestByKey = new Map<string, number>();
    const countByKey = new Map<string, number>();
    const seenDirs = new Set<string>();
    for (const c of cands) {
      const dir = path.dirname(c.abs);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        const p = path.join(dir, n);
        try {
          const st = fs.lstatSync(p);
          if (!st.isFile()) continue;
          const k = seriesKey(p);
          const t = ledger.peek(p, st);
          countByKey.set(k, (countByKey.get(k) ?? 0) + 1);
          if (t > (newestByKey.get(k) ?? -1)) newestByKey.set(k, t);
        } catch {
          /* vanished */
        }
      }
    }
    return new Set(
      cands
        .filter((c) => {
          const k = seriesKey(c.abs);
          const isSeries = (countByKey.get(k) ?? 0) >= 2 || archivedSeries.has(k);
          return isSeries && c.touchedMs >= (newestByKey.get(k) ?? Infinity);
        })
        .map((c) => c.abs),
    );
  }

  // ---------------- first-seen ledger ----------------

  private ledger(): SeenLedger {
    if (!this.seen) this.seen = SeenLedger.load();
    return this.seen;
  }

  /** A likely migration / restore the user hasn't ruled on yet (shown on the admin page). */
  getBulkChange(): BulkChange | null {
    if (this.bulkCache === undefined) this.bulkCache = this.ledger().detectBulk();
    return this.bulkCache;
  }

  /** The user confirmed [from, to] was a migration: age those files from their mtime. */
  rebaseBulk(from: number, to: number): number {
    if (this.current) throw new Error('有任务在执行，等它结束再操作');
    const ledger = this.ledger();
    const n = ledger.rebase(from, to);
    ledger.dismiss(from, to);
    ledger.save();
    this.bulkCache = undefined;
    this.logger?.info({ from, to, files: n }, 'housekeeping: ages rebased to mtime after bulk change');
    return n;
  }

  /** The user said those files really did arrive then: stop suggesting it. */
  dismissBulk(from: number, to: number): void {
    if (this.current) throw new Error('有任务在执行，等它结束再操作');
    const ledger = this.ledger();
    ledger.dismiss(from, to);
    ledger.save();
    this.bulkCache = undefined;
  }

  // ---------------- disk pressure ----------------

  private usage(p: string): { totalBytes: number; freeBytes: number } {
    return (this.opts.diskUsage ?? diskUsage)(p);
  }

  /** Same device = same disk, so its pressure rules share one budget. */
  private volumeKey(root: string): string {
    try {
      return String(fs.statSync(root).dev);
    } catch {
      return root;
    }
  }

  /** One entry per disk that an enabled-for-this-run pressure rule lives on, with its usage now. */
  private pressureVolumes(cfg: HousekeepingConfig, rules: HousekeepingRule[]): Map<string, PressureStat> {
    const out = new Map<string, PressureStat>();
    for (const rule of rules) {
      if (rule.trigger !== 'pressure') continue;
      const root = ruleRoot(rule);
      if (!fs.existsSync(root)) continue;
      const key = this.volumeKey(root);
      const have = out.get(key);
      if (have) {
        have.ruleIds.push(rule.id);
        continue;
      }
      let u: { totalBytes: number; freeBytes: number };
      try {
        u = this.usage(root);
      } catch {
        continue;
      }
      const used = u.totalBytes - u.freeBytes;
      const { startUsedPct, stopUsedPct } = cfg.pressure;
      const triggered = u.totalBytes > 0 && used >= (u.totalBytes * startUsedPct) / 100;
      out.set(key, {
        root: rule.root,
        ruleIds: [rule.id],
        totalBytes: u.totalBytes,
        usedBefore: used,
        startUsedPct,
        stopUsedPct,
        triggered,
        needBytes: triggered ? Math.max(0, used - (u.totalBytes * stopUsedPct) / 100) : 0,
        candidates: 0,
        candidateBytes: 0,
        doneBytes: 0,
      });
    }
    return out;
  }

  /** Current usage of every disk with an enabled pressure rule (for the admin page). */
  pressureStatus(): PressureStat[] {
    const cfg = readConfig();
    return [...this.pressureVolumes(cfg, cfg.rules.filter((r) => r.enabled)).values()];
  }

  /**
   * Archive a disk's pooled pressure candidates, oldest first, until enough is
   * freed to get back to stopUsedPct. The rest are "deferred": listed in
   * previews (in the order they would go), only counted in real runs — a full
   * list every night would bloat the run log.
   */
  private async drainPressure(
    run: RunRecord,
    vol: PressureStat,
    pool: PoolItem[],
    cfg: HousekeepingConfig,
    archiveOk: boolean,
    stop: () => boolean,
  ): Promise<void> {
    pool.sort((a, b) => a.c.touchedMs - b.c.touchedMs);
    vol.candidates = pool.length;
    vol.candidateBytes = pool.reduce((n, x) => n + x.c.size, 0);
    const idle = vol.triggered
      ? '已腾出足够空间，这次不用归档'
      : `磁盘用量 ${pct(vol.usedBefore, vol.totalBytes)}，未到 ${vol.startUsedPct}%，暂不归档`;
    const touched = new Set<RuleSummary>();
    let freed = 0;
    let i = 0;
    for (const { c, rule, sum } of pool) {
      touched.add(sum);
      const base = { ruleId: rule.id, path: c.abs, size: c.size, mtimeMs: c.mtimeMs, touchedMs: c.touchedMs };
      const go = vol.triggered && freed < vol.needBytes && (run.dryRun || archiveOk) && !stop();
      if (!go) {
        sum.deferred! += 1;
        sum.deferredBytes! += c.size;
        if (run.dryRun) run.entries.push({ ...base, status: 'deferred', note: idle });
        continue;
      }
      sum.matched++;
      sum.matchedBytes += c.size;
      const entry: RunEntry = { ...base, status: 'pending', note: c.note };
      run.entries.push(entry);
      if (run.dryRun) {
        freed += c.size;
        continue;
      }
      i++;
      run.phase = `磁盘用量超过 ${vol.startUsedPct}%，归档最旧的文件（已腾出 ${fmtGB(freed)} / 需要 ${fmtGB(vol.needBytes)}）`;
      const res = await archiveFile(c, cfg.archiveRoot);
      this.applyResult(run, sum, entry, c, res, cfg, '');
      if (res.status === 'archived') freed += c.size;
      if (i % 50 === 0) this.persist(run);
    }
    vol.doneBytes = freed;
    recomputeTotals(run);
    this.persist(run);
  }

  private applyResult(run: RunRecord, sum: RuleSummary, entry: RunEntry, c: Candidate, res: ActionResult, cfg: HousekeepingConfig, batchDir: string): void {
    entry.status = res.status;
    entry.note = res.note ?? entry.note;
    if (res.status === 'archived' || res.status === 'trashed') {
      entry.dest = res.dest;
      if (res.status === 'archived') {
        entry.sha1 = res.sha1;
        this.appendArchiveManifest(cfg.archiveRoot, run.id, entry);
      } else {
        run.trashDir = batchDir;
      }
      sum.done++;
      sum.doneBytes += c.size;
    } else if (res.status === 'skipped') {
      sum.skipped++;
    } else {
      sum.errors++;
    }
    recomputeTotals(run);
  }

  // ---------------- recycle bin retention ----------------

  /** Start of the day before which recycle-bin batches are due: today's run deletes day D − keepDays and earlier. */
  private trashCutoff(keepDays: number): number {
    const d = new Date(this.now());
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - keepDays + 1);
    return d.getTime();
  }

  /** First day a full run deletes a batch that went in at `at`. */
  private purgeDay(at: number, keepDays: number): number {
    const d = new Date(at);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + keepDays);
    return d.getTime();
  }

  /** Batches still in the recycle bin (admin page). Empty when it can't be read. */
  trashStatus(): TrashBatchInfo[] {
    const { keepDays } = readConfig().trash;
    try {
      return listTrashBatches().map((b) => ({ ...b, ...folderSize(b.dir), purgeFrom: keepDays > 0 ? this.purgeDay(b.at, keepDays) : null }));
    } catch {
      return [];
    }
  }

  /**
   * Delete recycle-bin batches older than trash.keepDays (a preview only lists
   * them). Only folders this feature created are touched; files can't be put
   * back afterwards, so their run-log entries are marked purged.
   */
  private async purgeTrash(run: RunRecord, cfg: HousekeepingConfig): Promise<void> {
    const { keepDays } = cfg.trash;
    if (keepDays <= 0) return;
    const cutoff = this.trashCutoff(keepDays);
    const stat: TrashPurgeStat = { keepDays, cutoff, batches: [], files: 0, bytes: 0 };
    run.trashPurge = stat;
    let due: ReturnType<typeof listTrashBatches>;
    try {
      // Never this run's own batch, whatever the clock says.
      const own = trashBatchDir(run.startedAt);
      due = listTrashBatches().filter((b) => b.at < cutoff && b.dir !== own);
    } catch (e) {
      stat.error = (e as Error).message;
      return;
    }
    for (const b of due) {
      const size = folderSize(b.dir);
      const item: TrashBatchStat = { dir: b.dir, at: b.at, ...size, status: 'pending' };
      stat.batches.push(item);
      stat.files += size.files;
      stat.bytes += size.bytes;
      if (run.dryRun) continue;
      run.phase = `彻底删除 ${keepDays} 天前移到回收站的文件（${path.basename(b.dir)}）`;
      const res = await purgeTrashBatch(b.dir);
      if (res.ok) {
        item.status = 'purged';
        this.markPurged(b.dir);
      } else {
        item.status = 'error';
        item.note = res.note;
      }
    }
    if (!run.dryRun && stat.batches.length) {
      const done = stat.batches.filter((b) => b.status === 'purged');
      this.logger?.info({ runId: run.id, batches: done.length, files: done.reduce((n, b) => n + b.files, 0) }, 'housekeeping: old recycle-bin batches deleted');
    }
  }

  /** Entries of every run that trashed into `dir` can no longer be restored. */
  private markPurged(dir: string): void {
    const key = dir.normalize('NFC');
    const inside = key + path.sep;
    const when = new Date(this.now()).toLocaleString('zh-CN', { hour12: false });
    for (const sum of this.listRuns(KEEP_RUNS + KEEP_PREVIEWS)) {
      if (sum.dryRun || sum.trashDir?.normalize('NFC') !== key || sum.id === this.current?.id) continue;
      const rec = this.getRun(sum.id);
      if (!rec) continue;
      let changed = false;
      for (const e of rec.entries) {
        if (e.status === 'trashed' && e.dest?.normalize('NFC').startsWith(inside)) {
          e.status = 'purged';
          e.note = `已从回收站彻底删除（${when}）`;
          changed = true;
        }
      }
      if (changed) this.persist(rec);
    }
  }

  /**
   * Called hourly: when automatic runs are on and a pressure rule's disk is over
   * its start line, run now instead of waiting for the nightly cron. Resolves
   * with the run, or null when nothing was started.
   */
  async checkPressure(): Promise<RunRecord | null> {
    const cfg = readConfig();
    if (!cfg.schedule.enabled || this.current) return null;
    if (this.now() - this.lastPressureRunAt < PRESSURE_RETRY_MS) return null;
    const vols = this.pressureVolumes(cfg, cfg.rules.filter((r) => r.enabled));
    if (![...vols.values()].some((v) => v.triggered)) return null;
    this.lastPressureRunAt = this.now();
    this.logger?.info('housekeeping: disk over pressure line, starting a run');
    return this.run({ trigger: 'pressure', dryRun: false });
  }

  private async filterByKind(
    rule: HousekeepingRule,
    list: Candidate[],
    zipIndex: ProjectFileIndex,
    run: RunRecord,
    stop: () => boolean,
  ): Promise<Array<Candidate & { note?: string }>> {
    if (rule.kind === 'files') return list;
    const out: Array<Candidate & { note?: string }> = [];
    let i = 0;
    for (const c of list) {
      if (stop()) break;
      i++;
      if (rule.kind === 'codex-exec-sessions') {
        if (await isCodexExecSession(c.abs)) out.push(c);
      } else {
        run.phase = `核对 zip 是否已解压「${rule.name}」 ${i}/${list.length}`;
        const chk = await checkExtractedZip(rule, c, zipIndex);
        if (chk.extracted) out.push({ ...c, note: `${chk.matched}/${chk.total} 个文件已解压` });
      }
    }
    return out;
  }

  /** Same line on the drive (findable without this machine) and locally (findable without the drive). */
  private appendArchiveManifest(archiveRoot: string, runId: string, e: RunEntry): void {
    const header = '归档时间\t批次\t大小\tsha1\t原路径\t硬盘位置\n';
    const line = [new Date().toISOString(), runId, e.size, e.sha1 ?? '', e.path, e.dest ?? ''].join('\t') + '\n';
    for (const file of [path.join(path.resolve(archiveRoot.replace(/^~(?=\/)/, os.homedir())), '归档清单.tsv'), localArchiveIndexPath()]) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!fs.existsSync(file)) fs.writeFileSync(file, header);
        fs.appendFileSync(file, line);
      } catch {
        /* best effort — the run log has the same data */
      }
    }
  }

  // ---------------- restore ----------------

  /** Put archived / trashed files from one run back in place. Paths empty = every restorable entry. */
  async restore(runId: string, paths?: string[]): Promise<Array<{ path: string; ok: boolean; note?: string }>> {
    if (this.current?.id === runId) throw new Error('这次任务还在执行，等它结束再恢复');
    const run = this.getRun(runId);
    if (!run) throw new Error('没有这条记录');
    const want = paths?.length ? new Set(paths) : null;
    const out: Array<{ path: string; ok: boolean; note?: string }> = [];
    for (const e of run.entries) {
      if (want && !want.has(e.path)) continue;
      if (e.status !== 'archived' && e.status !== 'trashed') {
        if (want) out.push({ path: e.path, ok: false, note: '这个文件没有被移走' });
        continue;
      }
      const res = await restoreFile(e);
      out.push({ path: e.path, ok: res.ok, note: res.note });
      if (res.ok) {
        // Key the ledger by what the next scan will actually stat. Setting the
        // mtime back goes through a float (Date → seconds → ns on Linux), so
        // the restored file can read back as e.g. …890.999 ms instead of …891:
        // with the recorded value the key would miss and the file just
        // restored would look old again and be archived on the next run.
        let size = e.size;
        let mtimeMs = e.mtimeMs;
        try {
          const st = fs.statSync(e.path);
          size = st.size;
          mtimeMs = st.mtimeMs;
        } catch {
          /* keep the recorded values */
        }
        this.ledger().markFresh(e.path, size, mtimeMs, this.now());
        e.status = 'restored';
        e.note = `${res.note ?? '已恢复'}（${new Date().toLocaleString('zh-CN', { hour12: false })}）`;
      }
    }
    this.persist(run);
    try {
      this.ledger().save();
    } catch {
      /* ignore */
    }
    this.logger?.info({ runId, restored: out.filter((r) => r.ok).length, failed: out.filter((r) => !r.ok).length }, 'housekeeping: restore');
    return out;
  }
}

let instance: HousekeepingService | null = null;

export function initHousekeeping(logger?: Logger, botsConfigPath?: string, opts: ServiceOptions = {}): HousekeepingService {
  if (!instance) instance = new HousekeepingService(logger, botsConfigPath, opts);
  return instance;
}

export function housekeepingService(): HousekeepingService {
  return instance ?? initHousekeeping();
}
