import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AsyncQueue } from '../src/utils/async-queue.js';

/**
 * Turns that get no Stop hook (slash commands) must still end, and a stopped
 * turn must not be typed afterwards. Screens mirror claude 2.1.346.
 */

const RULE = '─'.repeat(120);
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const IDLE = [RULE, '❯ ', RULE, FOOTER].join('\n');
const RUNNING = ['✻ Compacting conversation… (2s)', RULE, '❯ ', RULE, `${FOOTER} · esc to interrupt`].join('\n');
const PANEL = [RULE, '  Session kind: interactive', '  ←/→ to switch · esc to close'].join('\n');
const MENU = [RULE, '  Tea or coffee?', '  ❯ 1. Tea', '    2. Coffee', '  enter to select · esc to cancel'].join('\n');
/** The output log after a turn: the dead running footer is still in its tail. */
const STALE_LOG = '❯ \r · esc to interrupt · ← for agents\r✻ Worked for 3s\r❯ ';

const ctl = {
  screen: IDLE, keys: [] as string[], typed: [] as string[], dropped: [] as string[],
  beforeType: async () => {}, afterType: async () => {}, interrupting: async () => {},
  records: new AsyncQueue<any>(),
};

vi.mock('../src/engines/claude/pty/pty-session.js', () => ({
  createPtyClaudeSession: () => ({
    sessionId: 'sid', resumed: true, jsonlPath: path.join(dir, 'sid.jsonl'),
    ready: async () => {},
    typePrompt: async (t: string, shouldType?: () => boolean) => {
      await ctl.beforeType();
      (shouldType && !shouldType() ? ctl.dropped : ctl.typed).push(t);
      await ctl.afterType();
    },
    sendKeys: (k: string) => { ctl.keys.push(k); },
    snapshot: () => STALE_LOG,
    screen: () => ctl.screen,
    interrupt: async () => { await ctl.interrupting(); },
    dispose: async () => {},
  }),
}));
vi.mock('../src/engines/claude/pty/jsonl-scanner.js', () => ({
  createJsonlScanner: () => ({ stop: () => {}, [Symbol.asyncIterator]: () => ctl.records[Symbol.asyncIterator]() }),
}));

const { ptyQuery } = await import('../src/engines/claude/pty/pty-query.js');

let dir: string;
const QUIET = 200;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The transcript record of a prompt claude has taken. */
const user = (content: string) => ({ type: 'user', message: { role: 'user', content } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-slash-'));
  Object.assign(ctl, { screen: IDLE, keys: [], typed: [], dropped: [], beforeType: async () => {}, afterType: async () => {}, interrupting: async () => {}, records: new AsyncQueue<any>() });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function start(extra: Record<string, unknown> = {}) {
  const prompt = new AsyncQueue<any>();
  let stop: (failure?: object, at?: number) => void = () => {};
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn() } as any;
  const q = ptyQuery({
    prompt,
    options: {
      cwd: dir, resume: 'sid', logger, slashQuietMs: QUIET, promptDeliveryTimeoutMs: 60_000, ...extra,
      hookBridge: {
        writeSettings: async () => '/dev/null',
        onTurnComplete: (cb: (failure?: object, at?: number) => void) => { stop = cb; },
        onTeamEvent: () => {}, dispose: async () => {},
      },
    } as any,
  });
  const results: any[] = [];
  const types: string[] = [];
  void (async () => {
    for await (const m of q as AsyncIterable<any>) {
      types.push(m.type);
      if (m.type === 'result') results.push(m);
    }
  })();
  const send = (text: string) => prompt.enqueue({ type: 'user', message: { role: 'user', content: text } });
  return { q, results, types, send, fireStop: (at?: number) => stop(undefined, at) };
}

describe('slash commands without a Stop hook', () => {
  it('client-side command right after a short turn: ends although the output log still says "esc to interrupt"', async () => {
    const t = start();
    t.send('/effort low');
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    expect(t.results[0].is_error).toBe(false);
    expect(ctl.keys).toEqual([]); // input box is there: nothing to close
    await t.q.dispose?.();
  });

  it('/compact: waits while it runs, ends once the input box is back', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('/compact');
    await wait(QUIET * 5);
    expect(t.results).toEqual([]);
    ctl.screen = IDLE;
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await wait(QUIET * 4);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });

  it('a command that leaves a panel open: the panel is closed with Esc', async () => {
    const t = start();
    ctl.screen = PANEL;
    t.send('/cost');
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    expect(ctl.keys).toEqual(['\x1b']);
    await t.q.dispose?.();
  });

  it('a skill command that asks the user something is neither ended nor Esc-ed', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('/some-skill');
    await wait(QUIET * 3);
    ctl.screen = MENU;
    await wait(QUIET * 5);
    expect(t.results).toEqual([]);
    expect(ctl.keys).toEqual([]);
    t.fireStop(); // the normal end of a model turn
    ctl.screen = IDLE;
    await wait(QUIET * 4 + 450);
    expect(t.results).toHaveLength(1); // exactly one result
    await t.q.dispose?.();
  });

  it('a watcher left from a finished slash turn never ends the next turn', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('/some-skill');
    await wait(50);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    t.send('普通消息');
    ctl.screen = IDLE;
    await wait(QUIET * 6);
    expect(ctl.typed).toEqual(['/some-skill', '普通消息']);
    expect(t.results).toHaveLength(1); // only the skill turn
    await t.q.dispose?.();
  });
});

describe('stopping a turn before its prompt is typed', () => {
  it('stopped while waiting for the input box: one result, prompt dropped, next prompt works', async () => {
    const t = start();
    let release: () => void = () => {};
    ctl.beforeType = () => new Promise<void>((r) => { release = r; });
    t.send('别执行');
    await wait(50);
    await t.q.interrupt();
    release();
    await wait(50);
    expect(ctl.typed).toEqual([]);
    expect(ctl.dropped).toEqual(['别执行']);
    expect(t.results).toHaveLength(1);
    expect(t.results[0].is_error).toBe(true);
    ctl.beforeType = async () => {};
    t.send('下一条');
    await wait(50);
    expect(ctl.typed).toEqual(['下一条']);
    await t.q.dispose?.();
  });
});

describe('stop hits the turn it was pressed for', () => {
  it('stopped right after sending, while the previous prompt is still being wrapped up', async () => {
    const t = start();
    let release: () => void = () => {};
    ctl.afterType = () => new Promise<void>((r) => { release = r; });
    t.send('上一条');
    await wait(30);
    ctl.records.enqueue(user('上一条'));
    await wait(10);
    t.fireStop(); // a fast turn: over before typePrompt's double-Enter wait is
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    t.send('别执行');
    await t.q.interrupt(); // same tick as the send
    await wait(10); // let the consumer read it
    expect(t.results).toHaveLength(2);
    expect(t.results[1].is_error).toBe(true);
    release();
    ctl.afterType = async () => {};
    await wait(50);
    expect(ctl.typed).toEqual(['上一条']);
    t.send('下一条');
    await wait(50);
    expect(ctl.typed).toEqual(['上一条', '下一条']);
    await t.q.dispose?.();
  });

  it('a turn that starts while the stop is still in progress survives', async () => {
    const t = start();
    t.send('第一条');
    await wait(30);
    ctl.records.enqueue(user('第一条'));
    await wait(10);
    let release: () => void = () => {};
    ctl.interrupting = () => new Promise<void>((r) => { release = r; });
    t.fireStop(); // the turn ends by itself …
    const stopping = t.q.interrupt(); // … just as the user presses stop
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    t.send('第二条');
    await wait(30);
    release();
    await stopping;
    await wait(50);
    expect(t.results).toHaveLength(1); // the second turn was not closed
    expect(ctl.typed).toEqual(['第一条', '第二条']);
    ctl.records.enqueue(user('第二条'));
    await wait(10);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(2), { timeout: 2000 });
    expect(t.results[1].is_error).toBe(false);
    await t.q.dispose?.();
  });
});

describe('a stop waits for the half-finished reply', () => {
  const user = (content: unknown) => ({ type: 'user', uuid: 'u', message: { role: 'user', content } });
  const partial = { type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [{ type: 'text', text: '文章开头' }] } };
  const MARK = [{ type: 'text', text: '[Request interrupted by user]' }];

  it('the late text comes before the result, and the result right after claude noted the interrupt', async () => {
    const t = start();
    t.send('写一篇文章');
    await wait(30);
    const begun = Date.now();
    const stopping = t.q.interrupt();
    await wait(400);
    expect(t.results).toEqual([]);
    ctl.records.enqueue(partial);
    await wait(60);
    expect(t.results).toEqual([]); // the reply alone is not the end
    ctl.records.enqueue(user(MARK));
    await stopping;
    expect(Date.now() - begun).toBeLessThan(1000); // not the full cap
    await wait(10);
    expect(t.types).toEqual(['assistant', 'user', 'result']);
    expect(t.results[0].is_error).toBe(true);
    await t.q.dispose?.();
  });

  it('no record (stopped before the model started): the turn still ends, after the cap', async () => {
    const t = start();
    t.send('写一篇文章');
    await wait(30);
    const begun = Date.now();
    await t.q.interrupt();
    await wait(10);
    expect(t.results).toHaveLength(1);
    expect(Date.now() - begun).toBeLessThan(2200);
    await t.q.dispose?.();
  });

  it('a record of an earlier stop, or one from a subagent, does not count', async () => {
    const t = start();
    t.send('第一条');
    await wait(30);
    ctl.records.enqueue(user(MARK));
    await wait(30);
    const stopping = t.q.interrupt();
    ctl.records.enqueue({ ...user(MARK), isSidechain: true });
    await wait(300);
    expect(t.results).toEqual([]);
    ctl.records.enqueue(user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]));
    await stopping;
    await wait(10);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });

  it('nothing to wait for when the prompt was not typed yet', async () => {
    const t = start();
    ctl.beforeType = () => new Promise<void>(() => {});
    t.send('别执行');
    await wait(30);
    const begun = Date.now();
    await t.q.interrupt();
    expect(Date.now() - begun).toBeLessThan(200);
    await wait(10);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });
});

describe('a Stop hook of earlier work does not end the current turn', () => {
  it('background wake-up finishes while our prompt still waits for the input box', async () => {
    const t = start();
    let release: () => void = () => {};
    ctl.beforeType = () => new Promise<void>((r) => { release = r; });
    t.send('用户的问题');
    await wait(30);
    t.fireStop(); // the wake-up's
    await wait(600);
    expect(t.results).toEqual([]);
    release();
    await wait(30);
    ctl.records.enqueue(user('用户的问题'));
    await wait(10);
    t.fireStop(); // ours
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await t.q.dispose?.();
  });

  it('our prompt sits in claude\'s queue: only the Stop after it was taken counts', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('用户的问题');
    await wait(30);
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '用户的问题' });
    await wait(30);
    t.fireStop(); // the running work's
    await wait(600);
    expect(t.results).toEqual([]);
    ctl.records.enqueue({ type: 'queue-operation', operation: 'dequeue' });
    ctl.records.enqueue(user('用户的问题'));
    await wait(30);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await t.q.dispose?.();
  });

  // Real order (claude 2.1.346): Stop hook runs, ~10ms later the queued prompt is
  // taken. The transcript is polled, so the second may reach us first.
  it.each(['dequeue', 'remove'])('%s record read before the Stop that preceded it: our turn goes on', async (operation) => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('用户的问题');
    await wait(30);
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '用户的问题' });
    await wait(60);
    const stopAt = Date.now() - 40;
    ctl.records.enqueue({
      type: 'queue-operation', operation, timestamp: new Date(stopAt + 10).toISOString(),
      ...(operation === 'remove' ? { content: '用户的问题' } : {}),
    });
    await wait(10);
    t.fireStop(stopAt); // the running work's
    await wait(700);
    expect(t.results).toEqual([]);
    t.fireStop(Date.now() - 10); // ours
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await wait(QUIET * 3);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });

  it('taken into the running turn (removed before its Stop): that Stop ends our turn', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('用户的问题');
    await wait(30);
    const at = Date.now();
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '用户的问题', timestamp: new Date(at).toISOString() });
    ctl.records.enqueue({ type: 'queue-operation', operation: 'remove', content: '用户的问题', timestamp: new Date(at + 5).toISOString() });
    await wait(30);
    t.fireStop(at + 20);
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 1000 });
    await t.q.dispose?.();
  });

  it('a notification leaving the queue is not our prompt being taken', async () => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('用户的问题');
    await wait(30);
    const note = '<task-notification>done</task-notification>';
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: note });
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '用户的问题' });
    ctl.records.enqueue({ type: 'queue-operation', operation: 'remove', content: note });
    await wait(30);
    t.fireStop();
    await wait(700);
    expect(t.results).toEqual([]);
    await t.q.dispose?.();
  });

  it.each([
    ['starts a turn of its own', (at: number) => [{ ...user('用户的问题'), timestamp: new Date(at).toISOString() }]],
    ['is queued', () => [{ type: 'queue-operation', operation: 'enqueue', content: '用户的问题' }]],
  ])('earlier work stops while our prompt is still being entered, which then %s: our turn goes on', async (_name, records) => {
    const t = start();
    ctl.screen = RUNNING;
    t.send('用户的问题'); // typed, Enter comes 0.8s later
    await wait(50);
    t.fireStop();
    await wait(800);
    expect(t.results).toEqual([]);
    for (const r of records(Date.now())) ctl.records.enqueue(r);
    await wait(1500);
    expect(t.results).toEqual([]);
    await t.q.dispose?.();
  });

  it('stopped while such a Stop waits for the prompt record: one result', async () => {
    const t = start();
    t.send('用户的问题');
    await wait(50);
    t.fireStop();
    await wait(100);
    await t.q.interrupt();
    await wait(2200);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });

  it('our own Stop mistaken for an earlier one (queue record read late): the turn still ends', async () => {
    const t = start();
    t.send('用户的问题');
    await wait(30);
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '用户的问题' });
    await wait(30);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 3000 });
    expect(t.results[0].is_error).toBe(false);
    await wait(QUIET * 3);
    expect(t.results).toHaveLength(1);
    await t.q.dispose?.();
  });

  it('a background notification entering the queue does not hold our turn open', async () => {
    const t = start();
    t.send('用户的问题');
    await wait(30);
    ctl.records.enqueue(user('用户的问题'));
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>done</task-notification>' });
    await wait(30);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await t.q.dispose?.();
  });

  it('a wake-up that ended just before our prompt arrived: its late result is dropped', async () => {
    const t = start();
    await wait(50);
    t.fireStop(); // result would come ~450ms later
    await wait(100);
    t.send('用户的问题');
    await wait(700);
    expect(t.results).toEqual([]);
    ctl.records.enqueue(user('用户的问题'));
    await wait(10);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 2000 });
    await t.q.dispose?.();
  });
});

describe('an answer to a plan card whose menu is gone', () => {
  it('"keep planning" sends no Esc and closes no turn', async () => {
    const PLAN = [RULE, '  Ready to code?', '  Would you like to proceed?', '  ❯ 1. Yes, and bypass permissions', '    2. Yes, manually approve edits',
      '  ctrl+g to edit in Vim · ~/.claude…/none-such.md · esc to cancel'].join('\n');
    for (const gone of [true, false]) {
      let answer: (r: any) => void = () => {};
      const onInteractiveTool = vi.fn(() => new Promise<any>((r) => { answer = r; }));
      const t = start({ onInteractiveTool });
      t.send('做个计划');
      await wait(30);
      ctl.screen = PLAN;
      await vi.waitFor(() => expect(onInteractiveTool).toHaveBeenCalledTimes(1), { timeout: 2000 });
      if (gone) {
        await t.q.interrupt();
        await wait(10);
        ctl.screen = RUNNING;
        t.send('后面的任务');
        await wait(30);
      }
      const before = t.results.length;
      ctl.keys = [];
      answer({ kind: 'cancel' });
      await wait(800);
      expect(ctl.keys).toEqual(gone ? [] : ['\x1b']);
      expect(t.results.length - before).toBe(gone ? 0 : 1);
      await t.q.dispose?.();
      ctl.screen = IDLE;
    }
  }, 10_000);
});
