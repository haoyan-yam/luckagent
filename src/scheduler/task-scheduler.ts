import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from '../utils/logger.js';
import type { BotRegistry, RegisteredBot } from '../api/bot-registry.js';
import type { ScheduledRunResult } from '../bridge/message-bridge.js';
import { isValidCron, nextCronOccurrence, getDefaultTimezone } from './cron-utils.js';
import { normalizeTimezone } from '../utils/timezone.js';

/** Canonical IANA zone or throw — cron-parser alone accepts names the rest of the app can't use (e.g. "UTC+8"). */
function requireTimezone(tz: unknown): string {
  const n = normalizeTimezone(tz);
  if (!n) throw new Error(`Invalid timezone: ${String(tz)} (use an IANA name such as Asia/Shanghai, not GMT+8 / +08:00)`);
  return n;
}

// --- One-time task types (unchanged) ---

export interface ScheduledTask {
  id: string;
  botName: string;
  chatId: string;
  prompt: string;
  executeAt: number;       // Unix ms
  sendCards: boolean;
  label?: string;
  /**
   * pending   — timer not fired yet
   * waiting   — fired, sitting in the bridge's chat queue until the chat is idle
   * executing — admitted and running (never auto-rerun after a crash: it may
   *             already have sent messages)
   */
  status: 'pending' | 'waiting' | 'executing' | 'completed' | 'failed' | 'cancelled';
  createdAt: number;
  /** @deprecated Legacy busy-poll counter; kept only so old persisted data loads. */
  retryCount?: number;
  /** When the task first entered the wait queue. The wait budget counts from
   *  here and keeps counting across restarts (not reset on re-enqueue). */
  waitingSince?: number;
  parentRecurringId?: string;  // set if spawned by a recurring task
}

export interface ScheduleInput {
  botName: string;
  chatId: string;
  prompt: string;
  delaySeconds: number;
  sendCards?: boolean;
  label?: string;
}

export interface ScheduleUpdateInput {
  prompt?: string;
  delaySeconds?: number;
  label?: string;
  sendCards?: boolean;
}

// --- Recurring task types ---

export interface RecurringTask {
  id: string;
  botName: string;
  chatId: string;
  prompt: string;
  cronExpr: string;           // 5-field cron: "minute hour dom month dow"
  timezone: string;           // IANA timezone, e.g. "Asia/Shanghai"
  sendCards: boolean;
  label?: string;
  status: 'active' | 'paused' | 'cancelled';
  createdAt: number;          // Unix ms
  nextExecuteAt: number;      // Unix ms — precomputed next fire time
  lastExecutedAt?: number;    // Unix ms
  currentChildId?: string;    // ID of the currently pending/executing child task
}

export interface RecurringScheduleInput {
  botName: string;
  chatId: string;
  prompt: string;
  cronExpr: string;
  timezone?: string;
  sendCards?: boolean;
  label?: string;
}

export interface RecurringUpdateInput {
  prompt?: string;
  cronExpr?: string;
  timezone?: string;
  label?: string;
  sendCards?: boolean;
}

// --- Persistence format ---

interface PersistedData {
  tasks: ScheduledTask[];
  recurringTasks: RecurringTask[];
}

// --- Constants ---

/** How long a fired task may wait in the chat queue before it is given up. */
const DEFAULT_MAX_WAIT_MS = 30 * 60_000;
function scheduleMaxWaitMs(): number {
  const v = Number(process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_WAIT_MS;
}
const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_SETTIMEOUT_MS = 2_147_483_647; // 2^31 - 1 (~24.8 days)
// Honor SESSION_STORE_DIR so a secondary luckagent instance (same working tree,
// different PM2 app) can isolate its scheduled-tasks.json instead of racing the
// production instance over the same plain-JSON file (no WAL → full rewrites).
const PERSIST_DIR = process.env.SESSION_STORE_DIR || path.join(os.homedir(), '.luckagent');
const PERSIST_FILE = path.join(PERSIST_DIR, 'scheduled-tasks.json');

/**
 * Manages scheduled tasks (one-time and recurring) with persistence and timers.
 * Tasks fire via setTimeout and call bridge.executeApiTask().
 */
export class TaskScheduler {
  private tasks = new Map<string, ScheduledTask>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private recurringTasks = new Map<string, RecurringTask>();
  private recurringTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Deferred post-restore work (re-enqueue 'waiting', notify interrupted). */
  private restoreTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  constructor(
    private registry: BotRegistry,
    private logger: Logger,
  ) {
    this.loadFromDisk();
  }

  /** Set WebSocket handle for streaming task updates to connected clients. */
  // ===== One-time task methods (unchanged) =====

  scheduleTask(input: ScheduleInput): ScheduledTask {
    const now = Date.now();
    const task: ScheduledTask = {
      id: crypto.randomUUID(),
      botName: input.botName,
      chatId: input.chatId,
      prompt: input.prompt,
      executeAt: now + input.delaySeconds * 1000,
      sendCards: input.sendCards ?? true,
      label: input.label,
      status: 'pending',
      createdAt: now,
    };

    this.tasks.set(task.id, task);
    this.setTimer(task);
    this.saveToDisk();

    this.logger.info({ taskId: task.id, botName: task.botName, chatId: task.chatId, delaySeconds: input.delaySeconds, label: task.label }, 'Scheduled task created');
    return task;
  }

  updateTask(id: string, input: ScheduleUpdateInput): ScheduledTask | null {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'pending') return null;

    if (input.prompt !== undefined) task.prompt = input.prompt;
    if (input.label !== undefined) task.label = input.label;
    if (input.sendCards !== undefined) task.sendCards = input.sendCards;

    if (input.delaySeconds !== undefined) {
      task.executeAt = Date.now() + input.delaySeconds * 1000;
      // Reset timer
      const timer = this.timers.get(id);
      if (timer) clearTimeout(timer);
      this.setTimer(task);
    }

    this.saveToDisk();
    this.logger.info({ taskId: id, updates: input }, 'Scheduled task updated');
    return task;
  }

  cancelTask(id: string): boolean {
    const task = this.tasks.get(id);
    // 'executing' stays non-cancellable (as before): the turn is already running.
    if (!task || (task.status !== 'pending' && task.status !== 'waiting')) return false;

    const wasWaiting = task.status === 'waiting';
    task.status = 'cancelled';
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    if (wasWaiting) {
      // Pull it out of the chat queue; fireTask's await then settles as 'cancelled'.
      this.registry.get(task.botName)?.bridge.cancelScheduledTask(task.chatId, id);
    }
    this.saveToDisk();

    this.logger.info({ taskId: id }, 'Scheduled task cancelled');
    return true;
  }

  listTasks(): ScheduledTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === 'pending' || t.status === 'waiting');
  }

  taskCount(): number {
    return this.listTasks().length;
  }

  // ===== Recurring task methods =====

  scheduleRecurring(input: RecurringScheduleInput): RecurringTask {
    if (!isValidCron(input.cronExpr)) {
      throw new Error(`Invalid cron expression: ${input.cronExpr}`);
    }

    const tz = input.timezone ? requireTimezone(input.timezone) : getDefaultTimezone();
    const now = Date.now();
    const nextMs = nextCronOccurrence(input.cronExpr, tz);

    const recurring: RecurringTask = {
      id: crypto.randomUUID(),
      botName: input.botName,
      chatId: input.chatId,
      prompt: input.prompt,
      cronExpr: input.cronExpr,
      timezone: tz,
      sendCards: input.sendCards ?? true,
      label: input.label,
      status: 'active',
      createdAt: now,
      nextExecuteAt: nextMs,
    };

    this.recurringTasks.set(recurring.id, recurring);
    this.setRecurringTimer(recurring);
    this.saveToDisk();

    this.logger.info(
      { taskId: recurring.id, botName: recurring.botName, chatId: recurring.chatId, cronExpr: recurring.cronExpr, timezone: tz, nextExecuteAt: new Date(nextMs).toISOString(), label: recurring.label },
      'Recurring task created',
    );
    return recurring;
  }

  updateRecurring(id: string, input: RecurringUpdateInput): RecurringTask | null {
    // Blank timezone = "leave as is" (same as omitting it), not "make it invalid".
    const wantTz = input.timezone == null || input.timezone === '' ? undefined : input.timezone;
    // Validate the CANDIDATE cron/timezone BEFORE touching timers or state —
    // a bad timezone must fail the request, not strand the task timer-less.
    {
      const t0 = this.recurringTasks.get(id);
      if (t0) {
        const candCron = input.cronExpr ?? t0.cronExpr;
        const candTz = wantTz !== undefined ? requireTimezone(wantTz) : t0.timezone;
        nextCronOccurrence(candCron, candTz); // throws on invalid input
      }
    }
    const recurring = this.recurringTasks.get(id);
    if (!recurring || recurring.status === 'cancelled') return null;

    if (input.prompt !== undefined) recurring.prompt = input.prompt;
    if (input.label !== undefined) recurring.label = input.label;
    if (input.sendCards !== undefined) recurring.sendCards = input.sendCards;

    let recomputeNext = false;
    if (input.cronExpr !== undefined) {
      if (!isValidCron(input.cronExpr)) {
        throw new Error(`Invalid cron expression: ${input.cronExpr}`);
      }
      recurring.cronExpr = input.cronExpr;
      recomputeNext = true;
    }
    if (wantTz !== undefined) {
      recurring.timezone = requireTimezone(wantTz);
      recomputeNext = true;
    }

    if (recomputeNext && recurring.status === 'active') {
      const timer = this.recurringTimers.get(id);
      if (timer) clearTimeout(timer);
      recurring.nextExecuteAt = nextCronOccurrence(recurring.cronExpr, recurring.timezone);
      this.setRecurringTimer(recurring);
    }

    this.saveToDisk();
    this.logger.info({ taskId: id, updates: input }, 'Recurring task updated');
    return recurring;
  }

  pauseRecurring(id: string): boolean {
    const recurring = this.recurringTasks.get(id);
    if (!recurring || recurring.status !== 'active') return false;

    recurring.status = 'paused';
    const timer = this.recurringTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.recurringTimers.delete(id);
    }
    this.saveToDisk();

    this.logger.info({ taskId: id }, 'Recurring task paused');
    return true;
  }

  resumeRecurring(id: string): boolean {
    const recurring = this.recurringTasks.get(id);
    if (!recurring || recurring.status !== 'paused') return false;

    recurring.status = 'active';
    recurring.nextExecuteAt = nextCronOccurrence(recurring.cronExpr, recurring.timezone);
    this.setRecurringTimer(recurring);
    this.saveToDisk();

    this.logger.info({ taskId: id, nextExecuteAt: new Date(recurring.nextExecuteAt).toISOString() }, 'Recurring task resumed');
    return true;
  }

  cancelRecurring(id: string): boolean {
    const recurring = this.recurringTasks.get(id);
    if (!recurring || recurring.status === 'cancelled') return false;

    recurring.status = 'cancelled';
    const timer = this.recurringTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.recurringTimers.delete(id);
    }

    // Also cancel any pending child task
    if (recurring.currentChildId) {
      this.cancelTask(recurring.currentChildId);
      recurring.currentChildId = undefined;
    }

    this.saveToDisk();
    this.logger.info({ taskId: id }, 'Recurring task cancelled');
    return true;
  }

  listRecurringTasks(): RecurringTask[] {
    return Array.from(this.recurringTasks.values()).filter((t) => t.status !== 'cancelled');
  }

  getRecurringTask(id: string): RecurringTask | undefined {
    return this.recurringTasks.get(id);
  }

  recurringTaskCount(): number {
    return this.listRecurringTasks().length;
  }

  // ===== Lifecycle =====

  destroy(): void {
    this.destroyed = true;
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    // Waiting tasks stay 'waiting' on disk and are re-enqueued after restart.
    // Pull them out of the bridge queue now so none starts during shutdown
    // (it would then be marked interrupted on the next boot).
    for (const task of this.tasks.values()) {
      if (task.status === 'waiting') this.registry.get(task.botName)?.bridge.cancelScheduledTask(task.chatId, task.id);
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const timer of this.recurringTimers.values()) {
      clearTimeout(timer);
    }
    this.recurringTimers.clear();
    this.saveToDisk();
  }

  // ===== One-time timer internals =====

  private setTimer(task: ScheduledTask): void {
    const delay = Math.max(0, task.executeAt - Date.now());

    // Same ~24.8-day setTimeout cap as setRecurringTimer: Node clamps any
    // larger delay to 1 ms, which would fire a "30 days from now" task at once.
    if (delay > MAX_SETTIMEOUT_MS) {
      const timer = setTimeout(() => {
        this.timers.delete(task.id);
        if (this.tasks.get(task.id)?.status === 'pending') this.setTimer(task);
      }, MAX_SETTIMEOUT_MS);
      this.timers.set(task.id, timer);
      return;
    }

    const timer = setTimeout(() => this.fireTask(task.id), delay);
    this.timers.set(task.id, timer);
  }

  /**
   * [design-note W] Fire a task: hand it to the bridge's chat queue and wait until it has run
   * (or given up). `resume` re-enqueues a task restored as 'waiting' after a
   * restart; a normal timer fire only accepts 'pending' so a stray second
   * fire can never enqueue the same task twice.
   */
  private async fireTask(id: string, resume = false): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || task.status !== (resume ? 'waiting' : 'pending')) return;

    this.timers.delete(id);

    const bot = this.registry.get(task.botName);
    if (!bot) {
      this.logger.error({ taskId: id, botName: task.botName }, 'Scheduled task: bot not found');
      task.status = 'failed';
      this.saveToDisk();
      return;
    }

    const now = Date.now();
    task.waitingSince ??= now;
    task.status = 'waiting';
    this.saveToDisk();

    const maxWait = scheduleMaxWaitMs();
    const remaining = task.waitingSince + maxWait - now;
    if (remaining <= 0) {
      // Only reachable on resume: the wait budget ran out while we were down.
      this.logger.warn({ taskId: id, waitedMs: now - task.waitingSince }, 'Scheduled task wait budget exhausted across restart');
      task.status = 'failed';
      this.saveToDisk();
      await this.notifyFailure(bot, task, `等待超过 ${Math.round(maxWait / 60_000)} 分钟仍没轮到（期间服务重启过）。`);
      return;
    }

    let result: ScheduledRunResult;
    try {
      result = await bot.bridge.enqueueScheduledTask(
        { prompt: task.prompt, chatId: task.chatId, userId: 'scheduler', sendCards: task.sendCards },
        {
          taskId: id,
          maxWaitMs: remaining,
          onStart: () => {
            if (this.destroyed) return;
            task.status = 'executing';
            this.saveToDisk();
            const waitedMs = Date.now() - (task.waitingSince ?? Date.now());
            this.logger.info(
              { event: 'scheduled_task_waited', taskId: id, botName: task.botName, chatId: task.chatId, waitedMs },
              'Firing scheduled task',
            );
          },
        },
      );
    } catch (err: any) {
      this.logger.error({ err, taskId: id }, 'Scheduled task execution error');
      result = { success: false, responseText: '', error: String(err?.message || err) };
    }

    // Shutting down: leave the persisted state alone ('waiting' resumes on boot).
    if (this.destroyed) return;
    // cancelTask may have flipped the status while we awaited (TS can't see that).
    if ((task.status as ScheduledTask['status']) === 'cancelled' || result.waitError === 'cancelled') {
      task.status = 'cancelled';
      this.saveToDisk();
      return;
    }

    if (result.waitError === 'wait_timeout') {
      task.status = 'failed';
      this.saveToDisk();
      const waitedMin = Math.round((Date.now() - task.waitingSince) / 60_000);
      const ahead = result.aheadCount ? `，前面还有 ${result.aheadCount} 个任务` : '';
      this.logger.warn({ taskId: id, waitedMs: Date.now() - task.waitingSince, aheadCount: result.aheadCount }, 'Scheduled task failed: wait timeout');
      await this.notifyFailure(bot, task, `已等待 ${waitedMin} 分钟，bot 一直在处理其他任务${ahead}。`);
      return;
    }
    if (result.waitError === 'queue_full') {
      task.status = 'failed';
      this.saveToDisk();
      this.logger.warn({ taskId: id }, 'Scheduled task failed: chat queue full');
      await this.notifyFailure(bot, task, '同一时间排队的定时任务太多，超出了上限。');
      return;
    }

    task.status = result.success ? 'completed' : 'failed';
    this.saveToDisk();
    if (!result.success) {
      this.logger.warn({ taskId: id, error: result.error }, 'Scheduled task completed with error');
      // With sendCards the error card itself already told the chat; without
      // cards (silent tasks) a failure used to vanish into the log.
      if (!task.sendCards) {
        await this.notifyFailure(bot, task, `执行出错：${redactIds(result.error || '未知错误').slice(0, 120)}`);
      }
    }
  }

  /** Human-readable (Chinese) failure notice in the task's chat. */
  private async notifyFailure(bot: RegisteredBot, task: ScheduledTask, reason: string): Promise<void> {
    const body = [
      `**任务：**${taskDisplayName(task)}`,
      `**原定：**${formatScheduleTime(task.executeAt)}`,
      `**原因：**${reason}`,
      '',
      '需要的话直接在群里 @我 补跑一次。',
    ].join('\n');
    try {
      await bot.sender.sendTextNotice(task.chatId, '⏰ 定时任务没能执行', body, 'orange');
    } catch (err) {
      this.logger.error({ err, taskId: task.id }, 'Failed to send task failure notification');
    }
  }

  // ===== Recurring timer internals =====

  private setRecurringTimer(recurring: RecurringTask): void {
    const delay = Math.max(0, recurring.nextExecuteAt - Date.now());

    // setTimeout has a max delay of ~24.8 days (2^31 - 1 ms).
    // For longer delays, set a re-check timer that recomputes when it fires.
    if (delay > MAX_SETTIMEOUT_MS) {
      const timer = setTimeout(() => {
        this.recurringTimers.delete(recurring.id);
        // Recompute — if still in the future, set another timer; if now, fire.
        this.setRecurringTimer(recurring);
      }, MAX_SETTIMEOUT_MS);
      this.recurringTimers.set(recurring.id, timer);
      return;
    }

    const timer = setTimeout(() => this.fireRecurringInstance(recurring.id), delay);
    this.recurringTimers.set(recurring.id, timer);
  }

  private async fireRecurringInstance(recurringId: string): Promise<void> {
    const recurring = this.recurringTasks.get(recurringId);
    if (!recurring || recurring.status !== 'active') return;

    this.recurringTimers.delete(recurringId);
    const firedFor = recurring.nextExecuteAt;

    // A predecessor still queued (never started) is superseded: only the
    // newest occurrence runs, so a long-busy chat never piles up copies.
    // One that is already executing is left alone; the new one queues behind.
    if (recurring.currentChildId) {
      const prev = this.tasks.get(recurring.currentChildId);
      if (prev && (prev.status === 'waiting' || prev.status === 'pending')) {
        this.cancelTask(prev.id);
        this.logger.info({ recurringId, childId: prev.id }, 'Recurring task: superseded a still-waiting instance');
      }
    }

    // Create a one-time child task for this occurrence
    const child: ScheduledTask = {
      id: crypto.randomUUID(),
      botName: recurring.botName,
      chatId: recurring.chatId,
      prompt: recurring.prompt,
      executeAt: Date.now(),
      sendCards: recurring.sendCards,
      label: recurring.label ? `${recurring.label} (recurring)` : undefined,
      status: 'pending',
      createdAt: Date.now(),
      parentRecurringId: recurring.id,
    };

    this.tasks.set(child.id, child);
    recurring.currentChildId = child.id;

    // Schedule the next occurrence NOW, not after this instance finishes: a
    // child may wait up to MAX_WAIT in the queue, which would otherwise push
    // the whole cycle back. Compute from just past the occurrence being fired
    // so a timer that fires a hair early can't re-select the same minute.
    recurring.nextExecuteAt = nextCronOccurrence(
      recurring.cronExpr,
      recurring.timezone,
      new Date(Math.max(Date.now(), firedFor) + 1000),
    );
    this.setRecurringTimer(recurring);
    this.saveToDisk();

    this.logger.info(
      { recurringId, childId: child.id, botName: recurring.botName, chatId: recurring.chatId, nextExecuteAt: new Date(recurring.nextExecuteAt).toISOString() },
      'Firing recurring task instance',
    );

    await this.fireTask(child.id);
    if (this.destroyed) return;

    // A superseded (cancelled) instance never ran — don't count it as executed.
    if (child.status !== 'cancelled') recurring.lastExecutedAt = Date.now();
    // Only clear if a newer occurrence hasn't already taken the slot.
    if (recurring.currentChildId === child.id) recurring.currentChildId = undefined;
    this.saveToDisk();
  }

  // ===== Persistence =====

  private saveToDisk(): void {
    try {
      fs.mkdirSync(PERSIST_DIR, { recursive: true });
      // Prune old completed/failed child tasks to prevent unbounded growth
      const tasks = Array.from(this.tasks.values()).filter((t) => {
        // 'cancelled' included: superseded instances would otherwise pile up forever.
        if (t.parentRecurringId && (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')) {
          const age = Date.now() - t.createdAt;
          return age < 7 * 24 * 60 * 60 * 1000; // keep for 7 days
        }
        return true;
      });
      const data: PersistedData = {
        tasks,
        recurringTasks: Array.from(this.recurringTasks.values()),
      };
      const tmp = `${PERSIST_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, PERSIST_FILE);
    } catch (err) {
      this.logger.error({ err }, 'Failed to save scheduled tasks to disk');
    }
  }

  /**
   * Keep a copy of a task file we could not read. Whatever we restore (maybe
   * nothing) is written back over PERSIST_FILE at the next save, so without
   * this copy one bad hand-edit would silently wipe every scheduled task.
   */
  private backupUnreadableTaskFile(err: unknown): void {
    const backup = `${PERSIST_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.copyFileSync(PERSIST_FILE, backup);
      this.logger.error({ err, backup }, 'Scheduled tasks file is unreadable — kept a copy; tasks in it are NOT running until restored from the copy');
    } catch (copyErr) {
      this.logger.error({ err, copyErr }, 'Scheduled tasks file is unreadable and could not be backed up');
    }
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(PERSIST_FILE)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf-8'));
    } catch (err) {
      this.backupUnreadableTaskFile(err);
      return;
    }
    try {
      const now = Date.now();

      // Backward compatibility: old format is a plain array of ScheduledTask
      let taskList: ScheduledTask[];
      let recurringList: RecurringTask[];
      if (Array.isArray(parsed)) {
        taskList = parsed;
        recurringList = [];
      } else {
        taskList = (parsed as PersistedData).tasks || [];
        recurringList = (parsed as PersistedData).recurringTasks || [];
      }

      const toResume: ScheduledTask[] = [];
      const interrupted: ScheduledTask[] = [];
      /** Recurring occurrences that were queued (never started) at shutdown. */
      const queuedChildren: ScheduledTask[] = [];

      // Restore one-time tasks
      for (const task of taskList) {
        if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
          this.logger.warn({ task }, 'Skipping malformed scheduled task entry');
          continue;
        }
        // Recurring children: one that was mid-run is reported like any
        // interrupted task (not re-run). One still queued behind a busy chat
        // never started — it is resumed below if its recurring task is still
        // active, otherwise e.g. a daily report queued at restart just vanished.
        if (task.parentRecurringId) {
          if (task.status === 'executing' && task.executeAt >= now - STALE_THRESHOLD_MS) {
            task.status = 'failed';
            interrupted.push(task);
          } else if ((task.status === 'waiting' || task.status === 'pending') && task.executeAt >= now - STALE_THRESHOLD_MS) {
            queuedChildren.push(task);
          }
          continue;
        }

        // Died mid-run: do NOT re-run (it may already have posted), report it.
        if (task.status === 'executing') {
          task.status = 'failed';
          if (task.executeAt >= now - STALE_THRESHOLD_MS) interrupted.push(task);
          continue;
        }

        // Skip completed/cancelled/failed tasks
        if (task.status !== 'pending' && task.status !== 'waiting') continue;

        // Skip tasks that are more than 24h overdue (stale)
        if (task.executeAt < now - STALE_THRESHOLD_MS) {
          this.logger.info({ taskId: task.id }, 'Skipping stale scheduled task (>24h overdue)');
          continue;
        }

        this.tasks.set(task.id, task);
        if (task.status === 'pending') this.setTimer(task);
        else toResume.push(task);
      }

      // Restore recurring tasks
      for (const recurring of recurringList) {
        if (!recurring || typeof recurring !== 'object' || typeof recurring.id !== 'string') {
          this.logger.warn({ recurring }, 'Skipping malformed recurring task entry');
          continue;
        }
        if (recurring.status === 'cancelled') continue;

        // Kept in the map (and so in the file) even if scheduling it fails
        // below — one bad cron/timezone must not drop it or the ones after it.
        this.recurringTasks.set(recurring.id, recurring);

        if (recurring.status === 'active') {
          // Any child from before the restart was handled above (dropped, or
          // reported if it was mid-run) — the slot is free.
          recurring.currentChildId = undefined;

          try {
            // Recompute next occurrence from now (no catch-up for missed occurrences)
            recurring.nextExecuteAt = nextCronOccurrence(recurring.cronExpr, recurring.timezone);
            this.setRecurringTimer(recurring);
          } catch (err) {
            this.logger.error({ err, recurringId: recurring.id, cronExpr: recurring.cronExpr, timezone: recurring.timezone }, 'Could not schedule recurring task after restart — kept, but it will not fire until fixed');
          }
        }
      }

      // Resume queued occurrences — at most the newest one per recurring task
      // (same rule as fireRecurringInstance: a newer occurrence supersedes).
      queuedChildren.sort((a, b) => b.executeAt - a.executeAt);
      for (const child of queuedChildren) {
        const parent = this.recurringTasks.get(child.parentRecurringId!);
        if (!parent || parent.status !== 'active' || parent.currentChildId) continue;
        child.status = 'waiting';
        child.waitingSince ??= child.executeAt;
        parent.currentChildId = child.id;
        this.tasks.set(child.id, child);
        toResume.push(child);
        this.logger.info({ recurringId: parent.id, childId: child.id }, 'Recurring task: resuming an occurrence that was queued at restart');
      }

      if (toResume.length > 0 || interrupted.length > 0) {
        // Defer past the constructor so callers finish wiring first; resume in
        // original arrival order so the queue keeps its FIFO meaning.
        toResume.sort((a, b) => (a.waitingSince ?? a.executeAt) - (b.waitingSince ?? b.executeAt));
        this.restoreTimer = setTimeout(() => {
          this.restoreTimer = undefined;
          for (const task of toResume) void this.fireTask(task.id, true);
          // Persist right away so the interrupted entries (not kept in memory)
          // leave the file — a second crash must not report them again.
          if (interrupted.length > 0) this.saveToDisk();
          for (const task of interrupted) {
            const bot = this.registry.get(task.botName);
            if (bot) void this.notifyFailure(bot, task, '执行到一半时服务重启，任务被中断。为避免重复发送，没有自动重跑。');
          }
        }, 0);
        if (interrupted.length > 0) {
          this.logger.warn({ taskIds: interrupted.map((t) => t.id) }, 'Scheduled tasks interrupted by restart (not re-run)');
        }
      }

      const restoredTasks = this.listTasks().length;
      const restoredRecurring = this.listRecurringTasks().length;
      if (restoredTasks > 0 || restoredRecurring > 0) {
        this.logger.info(
          { tasks: restoredTasks, recurring: restoredRecurring },
          'Restored scheduled tasks from disk',
        );
      }
    } catch (err) {
      // Restored only partly — keep the original before the next save rewrites it.
      this.backupUnreadableTaskFile(err);
    }
  }
}

// --- Notice helpers ---

/** Strip Feishu user/chat/union ids so notices never leak them. */
export function redactIds(text: string): string {
  return text
    .replace(/\b(?:ou|oc|on)_[0-9A-Za-z]+/g, '')
    .replace(/[(（]\s*[)）]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** label → first 【…】 heading in the prompt → truncated prompt; ids redacted. */
export function taskDisplayName(task: Pick<ScheduledTask, 'label' | 'prompt'>): string {
  const label = task.label?.replace(/\s*\(recurring\)$/, '').trim();
  if (label) return redactIds(label) || '未命名任务';
  const heading = task.prompt.match(/【([^】]{1,40})】/);
  if (heading) {
    const h = redactIds(heading[1]);
    if (h) return h;
  }
  const p = redactIds(task.prompt);
  if (!p) return '未命名任务';
  return p.length > 30 ? `${p.slice(0, 30)}…` : p;
}

/** "11-25 11:00" in the app timezone. */
export function formatScheduleTime(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: getDefaultTimezone(),
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
