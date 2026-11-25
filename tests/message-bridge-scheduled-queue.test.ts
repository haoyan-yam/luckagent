import { describe, expect, it, vi } from 'vitest';
import { MessageBridge } from '../src/bridge/message-bridge.js';
import { MAX_QUEUE_SIZE, MAX_SCHEDULED_QUEUE_SIZE } from '../src/bridge/bridge-constants.js';
import type { BotConfigBase } from '../src/config.js';
import type { CardState, IncomingMessage } from '../src/types.js';

/**
 * Scheduled tasks share the chat's single FIFO with user messages
 * (2026-11-25 incident: an 11:00 reminder collided with the 11:00 daily
 * report, polled 5×30s, and was dropped 3 minutes before the chat went idle).
 *
 * Contract under test:
 *  - idle chat → the scheduled task is admitted synchronously and runs now
 *  - busy chat → it queues and starts the moment the chat goes idle (no polling)
 *  - order between user messages and scheduled tasks = arrival order
 *  - wait timeout / cancel / per-chat cap resolve with waitError and never run
 *  - /stop and /reset drop user messages but keep scheduled tasks
 *  - a turn ended by /stop still drains whatever queued behind it (P1)
 */

const mockLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => mockLogger,
} as any;

function makeConfig(): BotConfigBase {
  return {
    name: 'test-bot',
    engine: 'claude',
    claude: {
      defaultWorkingDirectory: '/tmp',
      maxTurns: undefined,
      maxBudgetUsd: undefined,
      model: undefined,
      apiKey: undefined,
      outputsBaseDir: '/tmp/luckagent-test-outputs',
      downloadsDir: '/tmp/luckagent-test-downloads',
      backend: 'pty',
    },
    persistentExecutor: { enabled: true },
  };
}

function makeSender() {
  const notices: Array<{ title: string; content: string }> = [];
  return {
    notices,
    async sendCard(_chatId: string, _state: CardState) {
      return 'msg-1';
    },
    async updateCard() {
      return true;
    },
    async sendTextNotice(_chatId: string, title: string, content: string) {
      notices.push({ title, content });
    },
    async sendText() {},
    async sendImageFile() {
      return true;
    },
    async sendLocalFile() {
      return true;
    },
    async downloadImage() {
      return false;
    },
    async downloadFile() {
      return false;
    },
  };
}

let msgSeq = 0;
function msg(chatId: string, text: string, userId = 'ou_user'): IncomingMessage {
  msgSeq++;
  return { messageId: `om_${msgSeq}`, chatId, chatType: 'p2p', userId, text };
}

/**
 * Fake turn engine. Every runOneTurn call is recorded by a short tag (the
 * last word of the prompt). Tags listed in `hold` block until release(tag);
 * every other turn completes immediately. Tracks per-chat concurrency so we
 * can assert two turns never overlap on the same chat.
 */
function makeTurns(bridge: any, hold: string[] = []) {
  const order: string[] = [];
  const startedAt = new Map<string, number>();
  const gates = new Map<string, () => void>();
  let active = 0;
  let maxActive = 0;
  const held = new Set(hold);
  bridge.runOneTurn = vi.fn(async (_chatId: string, _engine: string, opts: { prompt: string }) => {
    const tag = opts.prompt.trim().split(/\s+/).at(-1)!;
    order.push(tag);
    startedAt.set(tag, Date.now());
    active++;
    maxActive = Math.max(maxActive, active);
    const gate = held.has(tag)
      ? new Promise<void>((r) => gates.set(tag, r))
      : Promise.resolve();
    return {
      stream: (async function* () {
        try {
          await gate;
          yield { type: 'result', subtype: 'success', result: `done ${tag}`, session_id: 's1', total_cost_usd: 0 };
        } finally {
          active--;
        }
      })(),
      finish: () => {},
      sendAnswer: () => {},
      resolveQuestion: () => {},
    };
  });
  return {
    order,
    startedAt,
    get maxActive() {
      return maxActive;
    },
    async release(tag: string) {
      await vi.waitFor(() => expect(gates.has(tag)).toBe(true));
      gates.get(tag)!();
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

function newBridge() {
  const sender = makeSender();
  const bridge = new MessageBridge(makeConfig(), mockLogger, sender as any) as any;
  return { sender, bridge };
}

function sched(bridge: any, chatId: string, tag: string, extra: { maxWaitMs?: number; onStart?: () => void } = {}) {
  return bridge.enqueueScheduledTask(
    { prompt: `scheduled ${tag}`, chatId, userId: 'scheduler', sendCards: true },
    { taskId: `task-${tag}`, maxWaitMs: extra.maxWaitMs ?? 60_000, onStart: extra.onStart },
  );
}

describe('enqueueScheduledTask — idle chat', () => {
  it('admits synchronously, calls onStart before any await, and runs immediately', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge);
    const onStart = vi.fn();
    const p = sched(bridge, 'c1', 'S1', { onStart });
    // Same tick: already admitted + started
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(bridge.isBusy('c1')).toBe(true);
    expect(bridge.scheduledQueueCount('c1')).toBe(0);
    const r = await p;
    expect(r.success).toBe(true);
    expect(r.waitError).toBeUndefined();
    expect(turns.order).toEqual(['S1']);
    await vi.waitFor(() => expect(bridge.isBusy('c1')).toBe(false));
    bridge.destroy();
  });

  it('a user message arriving right after an idle-start queues behind it (no collision)', async () => {
    const { bridge, sender } = newBridge();
    const turns = makeTurns(bridge, ['S1']);
    const p = sched(bridge, 'c1', 'S1');
    await bridge.handleMessage(msg('c1', 'hello A'));
    expect(sender.notices.map((n) => n.title)).toContain('📋 Queued');
    await turns.release('S1');
    await p;
    await vi.waitFor(() => expect(turns.order).toEqual(['S1', 'A']));
    expect(turns.maxActive).toBe(1);
    bridge.destroy();
  });

  it('settles with success:false (not a rejection) when the turn cannot start', async () => {
    const { bridge } = newBridge();
    bridge.runOneTurn = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const onStart = vi.fn();
    const r = await sched(bridge, 'c1', 'S1', { onStart });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(false);
    expect(r.waitError).toBeUndefined(); // it did start — this is an execution failure
    expect(r.error).toContain('spawn failed');
    await vi.waitFor(() => expect(bridge.isBusy('c1')).toBe(false));
    bridge.destroy();
  });
});

describe('enqueueScheduledTask — busy chat', () => {
  it('starts the moment the running turn ends — no 30s polling gap', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['A']);
    void bridge.handleMessage(msg('c1', 'long A'));
    await vi.waitFor(() => expect(turns.order).toEqual(['A']));

    const onStart = vi.fn();
    const p = sched(bridge, 'c1', 'S1', { onStart });
    expect(onStart).not.toHaveBeenCalled();
    expect(bridge.scheduledQueueCount('c1')).toBe(1);

    await settle();
    expect(turns.order).toEqual(['A']); // still waiting
    const releasedAt = Date.now();
    await turns.release('A');
    const r = await p;
    expect(r.success).toBe(true);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(turns.startedAt.get('S1')! - releasedAt).toBeLessThan(500);
    bridge.destroy();
  });

  it('scheduled task queued first runs before a later user message', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));

    const p = sched(bridge, 'c1', 'S1');
    await bridge.handleMessage(msg('c1', 'later A'));
    await turns.release('X');
    await p;
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'S1', 'A']));
    expect(turns.maxActive).toBe(1);
    bridge.destroy();
  });

  it('user message queued first runs before a later scheduled task', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));

    await bridge.handleMessage(msg('c1', 'earlier A'));
    const p = sched(bridge, 'c1', 'S1');
    await turns.release('X');
    await p;
    expect(turns.order).toEqual(['X', 'A', 'S1']);
    expect(turns.maxActive).toBe(1);
    bridge.destroy();
  });

  it('two scheduled tasks firing in the same minute both run, in order (incident replay)', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['REPORT']);
    // 11:00:00.000 daily report takes the chat
    const report = sched(bridge, 'c1', 'REPORT');
    // 11:00:00.123 reminder fires while busy
    const reminder = sched(bridge, 'c1', 'REMINDER');
    await settle();
    expect(turns.order).toEqual(['REPORT']);
    await turns.release('REPORT');
    const [r1, r2] = await Promise.all([report, reminder]);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(turns.order).toEqual(['REPORT', 'REMINDER']);
    bridge.destroy();
  });

  it('a queued scheduled task keeps same-sender messages on either side from merging', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));

    await bridge.handleMessage(msg('c1', 'first A', 'ou_u1'));
    const p = sched(bridge, 'c1', 'S1');
    await bridge.handleMessage(msg('c1', 'second B', 'ou_u1'));
    const q = bridge.messageQueues.get('c1');
    expect(q.map((i: any) => i.kind)).toEqual(['message', 'scheduled', 'message']);

    await turns.release('X');
    await p;
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'A', 'S1', 'B']));
    bridge.destroy();
  });

  it('same-sender messages still merge when nothing sits between them', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    const p = sched(bridge, 'c1', 'S1');
    await bridge.handleMessage(msg('c1', 'first A', 'ou_u1'));
    await bridge.handleMessage(msg('c1', 'second B', 'ou_u1'));
    expect(bridge.messageQueues.get('c1').map((i: any) => i.kind)).toEqual(['scheduled', 'message']);
    await turns.release('X');
    await p;
    bridge.destroy();
  });
});

describe('enqueueScheduledTask — giving up', () => {
  it('wait timeout: resolves wait_timeout with aheadCount, is removed, and never runs', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    await bridge.handleMessage(msg('c1', 'queued A'));

    const onStart = vi.fn();
    const r = await sched(bridge, 'c1', 'S1', { maxWaitMs: 30, onStart });
    expect(r).toMatchObject({ success: false, waitError: 'wait_timeout', aheadCount: 2 });
    expect(onStart).not.toHaveBeenCalled();
    expect(bridge.scheduledQueueCount('c1')).toBe(0);

    await turns.release('X');
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'A']));
    await settle();
    expect(turns.order).toEqual(['X', 'A']); // S1 never ran
    bridge.destroy();
  });

  it('maxWaitMs 0 on an idle chat still runs (timer is cleared on start)', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge);
    const r = await sched(bridge, 'c1', 'S1', { maxWaitMs: 0 });
    expect(r.success).toBe(true);
    expect(turns.order).toEqual(['S1']);
    bridge.destroy();
  });

  it('cancelScheduledTask: resolves cancelled, never runs; false when not queued', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));

    const p = sched(bridge, 'c1', 'S1');
    expect(bridge.cancelScheduledTask('c1', 'task-S1')).toBe(true);
    expect(await p).toMatchObject({ success: false, waitError: 'cancelled' });
    expect(bridge.cancelScheduledTask('c1', 'task-S1')).toBe(false);
    expect(bridge.cancelScheduledTask('other', 'task-S1')).toBe(false);

    await turns.release('X');
    await settle();
    expect(turns.order).toEqual(['X']);
    bridge.destroy();
  });

  it(`caps scheduled items at ${MAX_SCHEDULED_QUEUE_SIZE}; overflow fails fast without disturbing the queue`, async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));

    const queued = Array.from({ length: MAX_SCHEDULED_QUEUE_SIZE }, (_, i) => sched(bridge, 'c1', `S${i}`));
    const overflow = await sched(bridge, 'c1', 'OVER');
    expect(overflow).toMatchObject({ success: false, waitError: 'queue_full' });
    expect(bridge.scheduledQueueCount('c1')).toBe(MAX_SCHEDULED_QUEUE_SIZE);

    // Scheduled items do not eat into the user-message cap
    for (let i = 0; i < MAX_QUEUE_SIZE; i++) await bridge.handleMessage(msg('c1', `user U${i}`, `ou_u${i}`));
    const q = bridge.messageQueues.get('c1');
    expect(q.filter((i: any) => i.kind === 'message')).toHaveLength(MAX_QUEUE_SIZE);

    await turns.release('X');
    const results = await Promise.all(queued);
    expect(results.every((r: any) => r.success)).toBe(true);
    expect(turns.order).not.toContain('OVER');
    bridge.destroy();
  });
});

describe('/stop and /reset keep scheduled tasks', () => {
  it('/stop drops queued user messages, keeps the scheduled task, and it runs once the aborted turn winds down', async () => {
    const { bridge, sender } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(bridge.runningTasks.has('c1')).toBe(true));

    await bridge.handleMessage(msg('c1', 'queued A', 'ou_other'));
    const p = sched(bridge, 'c1', 'S1');

    await bridge.handleMessage(msg('c1', '/stop'));
    const stopped = sender.notices.find((n) => n.title === '🛑 Stopped');
    expect(stopped?.content).toContain('Discarded **1**');
    expect(stopped?.content).toContain('保留了 **1** 个定时任务');
    expect(bridge.messageQueues.get('c1').map((i: any) => i.kind)).toEqual(['scheduled']);

    // The aborted stream finishes winding down → admission released → drain
    await turns.release('X');
    const r = await p;
    expect(r.success).toBe(true);
    expect(turns.order).toEqual(['X', 'S1']);
    bridge.destroy();
  });

  it('/reset also keeps the scheduled task (it then runs in the fresh session)', async () => {
    const { bridge, sender } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(bridge.runningTasks.has('c1')).toBe(true));
    await bridge.handleMessage(msg('c1', 'queued A', 'ou_other'));
    const p = sched(bridge, 'c1', 'S1');

    const resetDone = bridge.handleMessage(msg('c1', '/reset'));
    await turns.release('X');
    await resetDone;
    const reset = sender.notices.find((n) => n.title === '✅ Session Reset');
    expect(reset?.content).toContain('保留了 **1** 个定时任务');
    const r = await p;
    expect(r.success).toBe(true);
    expect(turns.order).toEqual(['X', 'S1']); // A dropped, S1 kept
    bridge.destroy();
  });

  it('/stop notice has no scheduled note when none are queued', async () => {
    const { bridge, sender } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(bridge.runningTasks.has('c1')).toBe(true));
    await bridge.handleMessage(msg('c1', '/stop'));
    expect(sender.notices.find((n) => n.title === '🛑 Stopped')?.content).not.toContain('定时任务');
    await turns.release('X');
    bridge.destroy();
  });

  it('clearChatQueue keeps scheduled items and returns only the dropped message count', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    await bridge.handleMessage(msg('c1', 'a A', 'ou_1'));
    const p = sched(bridge, 'c1', 'S1');
    await bridge.handleMessage(msg('c1', 'b B', 'ou_2'));
    expect(bridge.clearChatQueue('c1')).toBe(2);
    expect(bridge.scheduledQueueCount('c1')).toBe(1);
    expect(bridge.clearChatQueue('c1')).toBe(0);
    await turns.release('X');
    await p;
    expect(turns.order).toEqual(['X', 'S1']);
    bridge.destroy();
  });
});

describe('P1 — a turn ended by /stop must still drain what queued behind it', () => {
  it('a message queued during the aborted turn wind-down runs when it ends', async () => {
    const { bridge, sender } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(bridge.runningTasks.has('c1')).toBe(true));

    bridge.clearChatQueue('c1');
    bridge.stopChatTask('c1');
    // Old stream still winding down → admission held → this queues
    await bridge.handleMessage(msg('c1', 'after-stop A'));
    expect(sender.notices.map((n) => n.title)).toContain('📋 Queued');

    await turns.release('X');
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'A']));
    await vi.waitFor(() => expect(bridge.isBusy('c1')).toBe(false));
    bridge.destroy();
  });
});

describe('races and double-start', () => {
  it('a message arriving in the same tick the finishing turn dequeues a scheduled task queues behind it', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X', 'S1']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    const p = sched(bridge, 'c1', 'S1', {
      // Fires synchronously at dequeue — inject a user message in that same tick
      onStart: () => {
        void bridge.handleMessage(msg('c1', 'racing A'));
      },
    });
    await turns.release('X');
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'S1']));
    await settle();
    expect(turns.order).toEqual(['X', 'S1']); // A did not start alongside S1
    await turns.release('S1');
    await p;
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'S1', 'A']));
    expect(turns.maxActive).toBe(1);
    bridge.destroy();
  });

  it('normal turn end with the idle safety net never double-starts the next item', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    const ps = [sched(bridge, 'c1', 'S1'), sched(bridge, 'c1', 'S2')];
    await bridge.handleMessage(msg('c1', 'then A'));
    await turns.release('X');
    await Promise.all(ps);
    await vi.waitFor(() => expect(turns.order).toEqual(['X', 'S1', 'S2', 'A']));
    await settle();
    expect(bridge.runOneTurn).toHaveBeenCalledTimes(4);
    expect(turns.maxActive).toBe(1);
    bridge.destroy();
  });

  it('chats are independent: a busy chat does not delay another chat’s scheduled task', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    const r = await sched(bridge, 'c2', 'S1');
    expect(r.success).toBe(true);
    expect(turns.order).toEqual(['X', 'S1']);
    await turns.release('X');
    bridge.destroy();
  });
});

describe('restart gate and teardown', () => {
  it('getRestartActivity ignores queued scheduled tasks (they persist and resume)', async () => {
    const { bridge } = newBridge();
    const turns = makeTurns(bridge, ['X']);
    void bridge.handleMessage(msg('c1', 'busy X'));
    await vi.waitFor(() => expect(turns.order).toEqual(['X']));
    void sched(bridge, 'c1', 'S1');
    expect(bridge.getRestartActivity().queued).toBe(0);
    await bridge.handleMessage(msg('c1', 'user A'));
    expect(bridge.getRestartActivity().queued).toBe(1);
    await turns.release('X');
    bridge.destroy();
  });

  it('destroy() clears queued scheduled timers so they never fire a timeout afterwards', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { bridge } = newBridge();
      bridge.runningTasks.set('c1', { executionHandle: { finish() {} }, abortController: new AbortController() });
      let settled = false;
      sched(bridge, 'c1', 'S1', { maxWaitMs: 1000 }).then(() => {
        settled = true;
      });
      expect(bridge.scheduledQueueCount('c1')).toBe(1);
      bridge.runningTasks.delete('c1');
      bridge.destroy();
      expect(bridge.messageQueues.size).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(settled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
