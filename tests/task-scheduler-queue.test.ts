/**
 * TaskScheduler × chat queue (2026-11-25 rewrite: busy-poll ×5 → wait in the
 * bridge's FIFO until idle, give up after LUCKAGENT_SCHEDULE_MAX_WAIT_MS).
 *
 * The bridge is replaced by a small fake with the same contract as
 * MessageBridge.enqueueScheduledTask / cancelScheduledTask (that contract is
 * covered for real in message-bridge-scheduled-queue.test.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.SESSION_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'task-scheduler-queue-'));

vi.mock('../src/scheduler/cron-utils.js', () => ({
  isValidCron: () => true,
  nextCronOccurrence: vi.fn(() => Date.now() + 60_000),
  getDefaultTimezone: () => 'Asia/Shanghai',
}));

const { TaskScheduler, taskDisplayName, redactIds, formatScheduleTime } = await import('../src/scheduler/task-scheduler.js');
const { nextCronOccurrence } = await import('../src/scheduler/cron-utils.js');
import type { BotRegistry } from '../src/api/bot-registry.js';
import type { Logger } from '../src/utils/logger.js';

const mockNextCron = vi.mocked(nextCronOccurrence);
const PERSIST_FILE = path.join(process.env.SESSION_STORE_DIR!, 'scheduled-tasks.json');
const MIN = 60_000;

function logger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() } as unknown as Logger;
}

interface Item {
  taskId: string;
  opts: { prompt: string; chatId: string; sendCards?: boolean };
  q: { taskId: string; maxWaitMs: number; onStart?: () => void };
  resolve: (r: any) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Fake chat queue. `busy` simulates some other turn occupying the chat. A
 * started scheduled task completes on the next microtask with `outcome`,
 * unless `holdRuns` is on — then it stays running until finishRun().
 */
function makeBridge() {
  const queue: Item[] = [];
  const ran: string[] = [];
  let running: Item | null = null;
  const state = {
    busy: false,
    holdRuns: false,
    queueCap: Infinity,
    outcome: (_i: Item): any => ({ success: true, responseText: '' }),
  };
  const isBusy = () => state.busy || running !== null;
  const complete = (item: Item) => {
    running = null;
    item.resolve(state.outcome(item));
    drain();
  };
  const drain = () => {
    if (isBusy() || queue.length === 0) return;
    const item = queue.shift()!;
    if (item.timer) clearTimeout(item.timer);
    running = item;
    item.q.onStart?.();
    ran.push(item.taskId);
    if (!state.holdRuns) queueMicrotask(() => complete(item));
  };
  const bridge = {
    enqueueScheduledTask: vi.fn((opts: Item['opts'], q: Item['q']) => new Promise((resolve) => {
      if (queue.length >= state.queueCap) {
        resolve({ success: false, responseText: '', waitError: 'queue_full' });
        return;
      }
      const item: Item = { taskId: q.taskId, opts, q, resolve };
      item.timer = setTimeout(() => {
        const idx = queue.indexOf(item);
        if (idx < 0) return;
        queue.splice(idx, 1);
        resolve({ success: false, responseText: '', waitError: 'wait_timeout', aheadCount: idx + (isBusy() ? 1 : 0) });
      }, q.maxWaitMs);
      queue.push(item);
      drain();
    })),
    cancelScheduledTask: vi.fn((_chatId: string, taskId: string) => {
      const idx = queue.findIndex((i) => i.taskId === taskId);
      if (idx < 0) return false;
      const [item] = queue.splice(idx, 1);
      if (item.timer) clearTimeout(item.timer);
      item.resolve({ success: false, responseText: '', waitError: 'cancelled' });
      return true;
    }),
  };
  return {
    bridge,
    queue,
    ran,
    state,
    setBusy(b: boolean) {
      state.busy = b;
      drain();
    },
    finishRun() {
      if (running) complete(running);
    },
  };
}

function setup(opts: { botExists?: boolean } = {}) {
  const fake = makeBridge();
  const sender = { sendTextNotice: vi.fn().mockResolvedValue(undefined) };
  const bot = { bridge: fake.bridge, sender, config: {} };
  const registry = {
    get: vi.fn().mockReturnValue(opts.botExists === false ? undefined : bot),
    list: vi.fn().mockReturnValue([]),
  } as unknown as BotRegistry;
  const log = logger();
  return { fake, sender, registry, log, make: () => new TaskScheduler(registry, log) };
}

const persisted = () => JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf-8'));
const writePersist = (data: unknown) => fs.writeFileSync(PERSIST_FILE, JSON.stringify(data));

const INCIDENT_PROMPT = '【定时提醒·沃尔玛深度商品视频报价】KK(林金转 ou_5a7c3e9b1f2d4a6c8e0b) 请今天把报价发群里';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-25T03:00:00Z')); // 11:00 Asia/Shanghai
  try { fs.unlinkSync(PERSIST_FILE); } catch { /* ignore */ }
  delete process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS;
  mockNextCron.mockImplementation(() => Date.now() + 60_000);
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS;
});

// =====================================================================

describe('waiting for a busy chat', () => {
  it('waits (status waiting) and runs the moment the chat frees up — incident replay', async () => {
    const { fake, sender, make } = setup();
    fake.setBusy(true); // 11:00 daily report holds the chat
    const s = make();
    const t = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: INCIDENT_PROMPT, delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.listTasks().map((x) => x.status)).toEqual(['waiting']);
    expect(persisted().tasks[0]).toMatchObject({ status: 'waiting', waitingSince: expect.any(Number) });

    // The old code gave up at 2.5 min; the report actually took 334 s.
    await vi.advanceTimersByTimeAsync(334_000);
    expect(fake.ran).toEqual([]);
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(fake.ran).toEqual([t.id]);
    expect(persisted().tasks[0].status).toBe('completed');
    expect(sender.sendTextNotice).not.toHaveBeenCalled();
    s.destroy();
  });

  it('marks executing at start, logs scheduled_task_waited with the wait time', async () => {
    const { fake, log, make } = setup();
    fake.setBusy(true);
    fake.state.holdRuns = true;
    const s = make();
    const t = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    fake.setBusy(false);
    expect(persisted().tasks.find((x: any) => x.id === t.id).status).toBe('executing');
    const waited = (log.info as any).mock.calls.find((c: any[]) => c[0]?.event === 'scheduled_task_waited');
    expect(waited[0].waitedMs).toBe(5 * MIN);
    fake.finishRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('completed');
    s.destroy();
  });

  it('passes prompt/chat/sendCards through and the full wait budget', async () => {
    const { fake, make } = setup();
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'chat9', prompt: 'hello', delaySeconds: 0, sendCards: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.bridge.enqueueScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'hello', chatId: 'chat9', userId: 'scheduler', sendCards: false }),
      expect.objectContaining({ maxWaitMs: 30 * MIN }),
    );
    s.destroy();
  });
});

describe('giving up (must still fail — guards against over-loosening)', () => {
  it('busy longer than 30 min → failed + exactly one Chinese notice without open_ids', async () => {
    const { fake, sender, make } = setup();
    fake.setBusy(true);
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: INCIDENT_PROMPT, delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(sender.sendTextNotice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MIN);

    expect(persisted().tasks[0].status).toBe('failed');
    expect(s.listTasks()).toHaveLength(0);
    expect(sender.sendTextNotice).toHaveBeenCalledTimes(1);
    const [chatId, title, body] = sender.sendTextNotice.mock.calls[0];
    expect(chatId).toBe('c');
    expect(title).toBe('⏰ 定时任务没能执行');
    expect(body).toContain('定时提醒·沃尔玛深度商品视频报价');
    expect(body).toContain('11-25 11:00');
    expect(body).toContain('已等待 30 分钟');
    expect(body).toContain('前面还有 1 个任务');
    expect(body).toContain('@我 补跑');
    expect(body).not.toMatch(/ou_/);

    // Freed later — it must NOT run after having been reported failed.
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.ran).toEqual([]);
    s.destroy();
  });

  it('LUCKAGENT_SCHEDULE_MAX_WAIT_MS overrides the 30-minute default', async () => {
    process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS = String(2 * MIN);
    const { fake, sender, make } = setup();
    fake.setBusy(true);
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(2 * MIN + 10);
    expect(persisted().tasks[0].status).toBe('failed');
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('已等待 2 分钟');
    s.destroy();
  });

  it('ignores a garbage LUCKAGENT_SCHEDULE_MAX_WAIT_MS', async () => {
    process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS = 'abc';
    const { fake, make } = setup();
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.bridge.enqueueScheduledTask.mock.calls[0][1].maxWaitMs).toBe(30 * MIN);
    s.destroy();
  });

  it('queue full → failed + notice, nothing runs', async () => {
    const { fake, sender, make } = setup();
    fake.state.queueCap = 0;
    fake.setBusy(true);
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', label: '周报', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('failed');
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('超出了上限');
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('周报');
    s.destroy();
  });

  it('execution failure without cards → notice (was silently logged before)', async () => {
    const { fake, sender, make } = setup();
    fake.state.outcome = () => ({ success: false, responseText: '', error: 'boom for ou_abc123' });
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0, sendCards: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('failed');
    const body = sender.sendTextNotice.mock.calls[0][2];
    expect(body).toContain('执行出错：boom for');
    expect(body).not.toMatch(/ou_/);
    s.destroy();
  });

  it('execution failure with cards → no extra notice (the error card already shows it)', async () => {
    const { fake, sender, make } = setup();
    fake.state.outcome = () => ({ success: false, responseText: '', error: 'boom' });
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0, sendCards: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('failed');
    expect(sender.sendTextNotice).not.toHaveBeenCalled();
    s.destroy();
  });

  it('bridge throwing → failed, no crash', async () => {
    const { fake, make } = setup();
    fake.bridge.enqueueScheduledTask.mockRejectedValueOnce(new Error('kaboom'));
    const s = make();
    s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0, sendCards: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('failed');
    s.destroy();
  });
});

describe('cancel / update / list while waiting', () => {
  it('cancelling a waiting task pulls it from the queue; it never runs and no notice is sent', async () => {
    const { fake, sender, make } = setup();
    fake.setBusy(true);
    const s = make();
    const t = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.cancelTask(t.id)).toBe(true);
    expect(fake.bridge.cancelScheduledTask).toHaveBeenCalledWith('c', t.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('cancelled');
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(40 * MIN);
    expect(fake.ran).toEqual([]);
    expect(sender.sendTextNotice).not.toHaveBeenCalled();
    expect(s.cancelTask(t.id)).toBe(false);
    s.destroy();
  });

  it('an executing task is not cancellable; a waiting task is listed but not editable', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    fake.state.holdRuns = true;
    const s = make();
    const a = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'a', delaySeconds: 0 });
    const b = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'b', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.listTasks().map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(s.updateTask(b.id, { prompt: 'changed' })).toBeNull();

    fake.setBusy(false); // a starts, b keeps waiting
    expect(fake.ran).toEqual([a.id]);
    expect(s.cancelTask(a.id)).toBe(false);
    expect(s.listTasks().map((x) => x.id)).toEqual([b.id]);
    fake.finishRun();
    await vi.advanceTimersByTimeAsync(0);
    fake.finishRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.ran).toEqual([a.id, b.id]);
    s.destroy();
  });

  it('a stray second fire of an already-waiting task never enqueues it twice', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const t = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(10);
    await (s as any).fireTask(t.id); // e.g. a leftover timer
    void (s as any).fireTask(t.id);
    expect(fake.bridge.enqueueScheduledTask).toHaveBeenCalledTimes(1);
    expect(fake.queue).toHaveLength(1);
    s.destroy();
  });

  it('bot missing at fire time → failed, nothing enqueued', async () => {
    const { fake, make } = setup({ botExists: false });
    const s = make();
    s.scheduleTask({ botName: 'ghost', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0].status).toBe('failed');
    expect(fake.bridge.enqueueScheduledTask).not.toHaveBeenCalled();
    s.destroy();
  });
});

describe('restart', () => {
  const base = { botName: 'b', chatId: 'c', sendCards: true, createdAt: Date.parse('2026-11-25T02:00:00Z') };

  it('waiting → re-enqueued with the REMAINING budget (counted from waitingSince)', async () => {
    const { fake, make } = setup();
    writePersist({ tasks: [{ ...base, id: 'w1', prompt: 'p', executeAt: Date.now() - 12 * MIN, waitingSince: Date.now() - 10 * MIN, status: 'waiting' }], recurringTasks: [] });
    const s = make();
    expect(fake.bridge.enqueueScheduledTask).not.toHaveBeenCalled(); // deferred past constructor
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.bridge.enqueueScheduledTask).toHaveBeenCalledTimes(1);
    expect(fake.bridge.enqueueScheduledTask.mock.calls[0][1].maxWaitMs).toBe(20 * MIN);
    expect(fake.ran).toEqual(['w1']);
    s.destroy();
  });

  it('waiting whose budget ran out while down → failed + notice, not enqueued', async () => {
    const { fake, sender, make } = setup();
    writePersist({ tasks: [{ ...base, id: 'w2', prompt: '【早报】', executeAt: Date.now() - 45 * MIN, waitingSince: Date.now() - 40 * MIN, status: 'waiting' }], recurringTasks: [] });
    const s = make();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.bridge.enqueueScheduledTask).not.toHaveBeenCalled();
    expect(sender.sendTextNotice).toHaveBeenCalledTimes(1);
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('早报');
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('重启');
    expect(persisted().tasks[0].status).toBe('failed');
    s.destroy();
  });

  it('executing → NOT re-run, reported as interrupted once', async () => {
    const { fake, sender, make } = setup();
    writePersist({ tasks: [{ ...base, id: 'x1', prompt: '【报价提醒】', executeAt: Date.now() - 3 * MIN, waitingSince: Date.now() - 3 * MIN, status: 'executing' }], recurringTasks: [] });
    const s = make();
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.bridge.enqueueScheduledTask).not.toHaveBeenCalled();
    expect(sender.sendTextNotice).toHaveBeenCalledTimes(1);
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('报价提醒');
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('没有自动重跑');
    expect(s.listTasks()).toHaveLength(0);
    s.destroy();

    // Persisted immediately: a second boot does not report it again
    expect(persisted().tasks.some((t: any) => t.id === 'x1')).toBe(false);
    const again = setup();
    const s2 = again.make();
    await vi.advanceTimersByTimeAsync(10);
    expect(again.sender.sendTextNotice).not.toHaveBeenCalled();
    s2.destroy();
  });

  it('stale (>24h) executing entries are dropped silently', async () => {
    const { sender, make } = setup();
    writePersist({ tasks: [{ ...base, id: 'x2', prompt: 'p', executeAt: Date.now() - 25 * 60 * MIN, status: 'executing' }], recurringTasks: [] });
    const s = make();
    await vi.advanceTimersByTimeAsync(10);
    expect(sender.sendTextNotice).not.toHaveBeenCalled();
    s.destroy();
  });

  it('an overdue (<24h) pending task still runs with a FULL wait budget (not pre-expired)', async () => {
    const { fake, make } = setup();
    writePersist({ tasks: [{ ...base, id: 'p1', prompt: 'p', executeAt: Date.now() - 2 * 60 * MIN, status: 'pending', retryCount: 3 }], recurringTasks: [] });
    const s = make();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.bridge.enqueueScheduledTask.mock.calls[0][1].maxWaitMs).toBe(30 * MIN);
    expect(fake.ran).toEqual(['p1']);
    s.destroy();
  });

  it('several waiting tasks resume in their original arrival order', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    writePersist({
      tasks: [
        { ...base, id: 'late', prompt: 'p', executeAt: Date.now() - 2 * MIN, waitingSince: Date.now() - 2 * MIN, status: 'waiting' },
        { ...base, id: 'early', prompt: 'p', executeAt: Date.now() - 5 * MIN, waitingSince: Date.now() - 5 * MIN, status: 'waiting' },
      ],
      recurringTasks: [],
    });
    const s = make();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.queue.map((i) => i.taskId)).toEqual(['early', 'late']);
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.ran).toEqual(['early', 'late']);
    s.destroy();
  });

  it('recurring children queued at restart are resumed (they never started); a mid-run child is reported, not re-run', async () => {
    const { fake, sender, make } = setup();
    const rec = (id: string, child: string) => ({
      id, botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '0 11 * * *', timezone: 'Asia/Shanghai',
      sendCards: true, status: 'active', createdAt: 0, nextExecuteAt: 0, currentChildId: child,
    });
    writePersist({
      tasks: [
        { ...base, id: 'cw', prompt: 'daily', executeAt: Date.now() - MIN, waitingSince: Date.now() - MIN, status: 'waiting', parentRecurringId: 'r1' },
        { ...base, id: 'cp', prompt: 'daily', executeAt: Date.now() - MIN, status: 'pending', parentRecurringId: 'r2' },
        { ...base, id: 'ce', prompt: '【舆情日报】', executeAt: Date.now() - MIN, status: 'executing', parentRecurringId: 'r3' },
      ],
      recurringTasks: [rec('r1', 'cw'), rec('r2', 'cp'), rec('r3', 'ce')],
    });
    const s = make();
    await vi.advanceTimersByTimeAsync(10);
    // cw (waiting) and cp (pending) resume; ce (was executing) is only reported.
    expect(fake.bridge.enqueueScheduledTask).toHaveBeenCalledTimes(2);
    expect(sender.sendTextNotice).toHaveBeenCalledTimes(1);
    expect(sender.sendTextNotice.mock.calls[0][2]).toContain('舆情日报');
    expect(s.listRecurringTasks().find((r) => r.id === 'r3')!.currentChildId).toBeUndefined();
    // next occurrences are armed
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.bridge.enqueueScheduledTask).toHaveBeenCalledTimes(5);
    s.destroy();
  });

  it('destroy while waiting: pulled from the bridge queue but stays "waiting" on disk for the next boot', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const t = s.scheduleTask({ botName: 'b', chatId: 'c', prompt: 'p', delaySeconds: 0 });
    await vi.advanceTimersByTimeAsync(10);
    s.destroy();
    expect(fake.bridge.cancelScheduledTask).toHaveBeenCalledWith('c', t.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted().tasks[0]).toMatchObject({ id: t.id, status: 'waiting' });

    // Next boot resumes it
    const { fake: fake2, make: make2 } = setup();
    const s2 = make2();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake2.ran).toEqual([t.id]);
    s2.destroy();
  });
});

describe('recurring tasks', () => {
  it('next occurrence is armed at enqueue time, not after the (possibly long) wait', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    const firstAt = r.nextExecuteAt;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.queue).toHaveLength(1);
    const after = s.getRecurringTask(r.id)!;
    expect(after.nextExecuteAt).toBeGreaterThan(firstAt);
    // computed from just past the fired occurrence (guards same-minute refire)
    const lastCall = mockNextCron.mock.calls.at(-1)!;
    expect((lastCall[2] as Date).getTime()).toBeGreaterThanOrEqual(firstAt + 1000);
    s.destroy();
  });

  it('a still-waiting instance is superseded by the next one — only the newest runs', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000); // occurrence 1 → waiting
    const first = s.getRecurringTask(r.id)!.currentChildId!;
    await vi.advanceTimersByTimeAsync(60_000); // occurrence 2 → supersedes 1
    const second = s.getRecurringTask(r.id)!.currentChildId!;
    expect(second).not.toBe(first);
    expect(fake.bridge.cancelScheduledTask).toHaveBeenCalledWith('c', first);
    expect(fake.queue.map((i) => i.taskId)).toEqual([second]);

    const lastBefore = s.getRecurringTask(r.id)!.lastExecutedAt;
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.ran).toEqual([second]);
    const tasks = persisted().tasks;
    expect(tasks.find((t: any) => t.id === first).status).toBe('cancelled');
    expect(tasks.find((t: any) => t.id === second).status).toBe('completed');
    expect(s.getRecurringTask(r.id)!.lastExecutedAt).toBeGreaterThan(lastBefore ?? 0);
    expect(s.getRecurringTask(r.id)!.currentChildId).toBeUndefined();
    s.destroy();
  });

  it('a superseded instance does not bump lastExecutedAt or clear the newer currentChildId', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = s.getRecurringTask(r.id)!.currentChildId;
    expect(second).toBeDefined();
    expect(s.getRecurringTask(r.id)!.lastExecutedAt).toBeUndefined();
    s.destroy();
  });

  it('an executing instance is left alone; the next one queues behind and both run', async () => {
    const { fake, make } = setup();
    fake.state.holdRuns = true;
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000); // 1 starts, held
    const first = s.getRecurringTask(r.id)!.currentChildId!;
    expect(fake.ran).toEqual([first]);
    await vi.advanceTimersByTimeAsync(60_000); // 2 fires while 1 still executing
    const second = s.getRecurringTask(r.id)!.currentChildId!;
    expect(fake.bridge.cancelScheduledTask).not.toHaveBeenCalled();
    expect(fake.queue.map((i) => i.taskId)).toEqual([second]);

    fake.finishRun(); // 1 done → 2 starts
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.ran).toEqual([first, second]);
    expect(s.getRecurringTask(r.id)!.currentChildId).toBe(second); // 1 finishing must not clear 2's slot
    fake.finishRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.getRecurringTask(r.id)!.currentChildId).toBeUndefined();
    s.destroy();
  });

  it('cancelling the recurring task also pulls its waiting child', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000);
    const child = s.getRecurringTask(r.id)!.currentChildId!;
    expect(s.cancelRecurring(r.id)).toBe(true);
    expect(fake.bridge.cancelScheduledTask).toHaveBeenCalledWith('c', child);
    fake.setBusy(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fake.ran).toEqual([]);
    s.destroy();
  });

  it('superseded (cancelled) children are pruned after 7 days like completed ones', async () => {
    const { fake, make } = setup();
    fake.setBusy(true);
    const s = make();
    const r = s.scheduleRecurring({ botName: 'b', chatId: 'c', prompt: 'daily', cronExpr: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000);
    const first = s.getRecurringTask(r.id)!.currentChildId!;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(persisted().tasks.some((t: any) => t.id === first)).toBe(true);
    s.pauseRecurring(r.id);
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * MIN);
    s.resumeRecurring(r.id); // triggers a save
    expect(persisted().tasks.some((t: any) => t.id === first)).toBe(false);
    s.destroy();
  });
});

describe('notice helpers', () => {
  it('taskDisplayName: label → 【heading】 → truncated prompt, ids stripped', () => {
    expect(taskDisplayName({ label: '早报 (recurring)', prompt: 'x' })).toBe('早报');
    expect(taskDisplayName({ prompt: INCIDENT_PROMPT })).toBe('定时提醒·沃尔玛深度商品视频报价');
    expect(taskDisplayName({ prompt: '请提醒 ou_abcdef0123 交周报' })).toBe('请提醒 交周报');
    const long = taskDisplayName({ prompt: '一'.repeat(50) });
    expect(long).toBe(`${'一'.repeat(30)}…`);
    expect(taskDisplayName({ prompt: 'ou_only123' })).toBe('未命名任务');
  });

  it('redactIds strips ou_/oc_/on_ ids and the empty brackets they leave', () => {
    expect(redactIds('KK(林金转 ou_5a7c3e9b) 和 oc_123abc 和 on_ZZ9')).toBe('KK(林金转 ) 和 和');
    expect(redactIds('KK(ou_5a7c3e9b) done')).toBe('KK done');
    expect(redactIds('no ids here')).toBe('no ids here');
  });

  it('formatScheduleTime renders MM-DD HH:mm in the app timezone', () => {
    expect(formatScheduleTime(Date.parse('2026-11-25T03:00:00Z'))).toBe('11-25 11:00');
    expect(formatScheduleTime(Date.parse('2026-12-31T16:05:00Z'))).toBe('01-01 00:05');
  });
});
