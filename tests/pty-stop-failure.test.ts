import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AsyncQueue } from '../src/utils/async-queue.js';
import { createHookBridge } from '../src/engines/claude/pty/hook-bridge.js';
import { MenuBlockedError } from '../src/engines/claude/pty/prompt-delivery.js';
import { StreamProcessor } from '../src/engines/claude/stream-processor.js';

/**
 * An API error ends the turn with a StopFailure hook and NO Stop hook. The chat
 * used to stay "running" until someone pressed /stop (Samsclubbot, 2026-12-14
 * 14:06 → 14:28). Payloads and records below are what claude 2.1.346 writes.
 */

const MESSAGE = 'API Error: Connection dropped (ECONNRESET). A VPN, firewall, or security software can cause this.';
const payload = (extra: object = {}) => ({
  session_id: 'sid', hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: MESSAGE, ...extra,
});
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('hook bridge — StopFailure', () => {
  /** Run the generated hook command the way claude does: payload on stdin. */
  async function setup() {
    const bridge = createHookBridge();
    const settings = JSON.parse(fs.readFileSync(await bridge.writeSettings(), 'utf8'));
    const ends: unknown[] = [];
    const times: number[] = [];
    bridge.onTurnComplete((failure, at) => { ends.push(failure ?? 'stop'); times.push(at!); });
    await wait(100); // fs.watch start-up
    const fire = (event: 'Stop' | 'StopFailure', body: unknown) => new Promise<void>((resolve, reject) => {
      const p = execFile('/bin/sh', ['-c', settings.hooks[event][0].hooks[0].command], (err) => (err ? reject(err) : resolve()));
      p.stdin!.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    return { bridge, ends, times, fire };
  }

  it('reports the API error once; a normal Stop carries no failure', async () => {
    const { bridge, ends, fire } = await setup();
    await fire('StopFailure', payload());
    await vi.waitFor(() => expect(ends).toHaveLength(1), { timeout: 3000 });
    await wait(300);
    expect(ends).toEqual([{ message: MESSAGE, error: 'server_error' }]);
    await fire('Stop', { hook_event_name: 'Stop' });
    await vi.waitFor(() => expect(ends).toHaveLength(2), { timeout: 3000 });
    expect(ends[1]).toBe('stop');
    await bridge.dispose();
  });

  it('a failing subagent does not end the main turn, even when both fail at once', async () => {
    const { bridge, ends, fire } = await setup();
    const sub = (i: number) => fire('StopFailure', payload({ agent_id: `a${i}`, agent_type: 'general-purpose' }));
    await sub(0);
    await wait(400);
    expect(ends).toEqual([]);
    await Promise.all([sub(1), sub(2), fire('StopFailure', payload()), sub(3)]);
    await vi.waitFor(() => expect(ends).toHaveLength(1), { timeout: 3000 });
    await wait(300);
    expect(ends).toHaveLength(1);
    await bridge.dispose();
  });

  it('every Stop is reported exactly once, with the time the hook ran', async () => {
    // macOS splits one write into two events ~50ms apart now and then (1 in 40).
    const { bridge, ends, times, fire } = await setup();
    for (let i = 1; i <= 25; i++) {
      const before = Date.now();
      await fire('Stop', { hook_event_name: 'Stop' });
      const after = Date.now();
      await vi.waitFor(() => expect(ends.length).toBeGreaterThanOrEqual(i), { timeout: 3000 });
      await wait(80);
      expect(ends).toHaveLength(i);
      expect(times[i - 1]).toBeGreaterThanOrEqual(before - 1);
      expect(times[i - 1]).toBeLessThanOrEqual(after + 1);
    }
    await Promise.all(Array.from({ length: 5 }, () => fire('Stop', { hook_event_name: 'Stop' })));
    await vi.waitFor(() => expect(ends).toHaveLength(30), { timeout: 3000 });
    await wait(200);
    expect(ends).toEqual(Array(30).fill('stop'));
    await bridge.dispose();
  }, 30_000);

  it('an unreadable payload still ends the turn', async () => {
    const { bridge, ends, fire } = await setup();
    await fire('StopFailure', 'not json');
    await vi.waitFor(() => expect(ends).toEqual([{}]), { timeout: 3000 });
    await bridge.dispose();
  });
});

const ctl = { records: new AsyncQueue<any>(), calls: [] as string[], blocked: false, beforeThrow: async () => {} };
let dir: string;
vi.mock('../src/engines/claude/pty/pty-session.js', () => ({
  createPtyClaudeSession: () => ({
    sessionId: 'sid', resumed: true, jsonlPath: path.join(dir, 'sid.jsonl'),
    ready: async () => {},
    typePrompt: async (t: string, shouldType?: () => boolean) => {
      if (ctl.blocked) { await ctl.beforeThrow(); throw new MenuBlockedError('menu'); }
      shouldType?.();
      ctl.calls.push(`type ${t}`);
    },
    sendKeys: () => {}, snapshot: () => '', screen: () => '',
    interrupt: async () => { ctl.calls.push('interrupt'); },
    dispose: async () => { ctl.calls.push('dispose'); },
  }),
}));
vi.mock('../src/engines/claude/pty/jsonl-scanner.js', () => ({
  createJsonlScanner: () => ({ stop: () => {}, [Symbol.asyncIterator]: () => ctl.records[Symbol.asyncIterator]() }),
}));
const { ptyQuery } = await import('../src/engines/claude/pty/pty-query.js');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-failure-'));
  fs.writeFileSync(path.join(dir, 'sid.jsonl'), '{}\n');
  Object.assign(ctl, { records: new AsyncQueue<any>(), calls: [], blocked: false, beforeThrow: async () => {} });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function start() {
  const prompt = new AsyncQueue<any>();
  let end: (failure?: object) => void = () => {};
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn() } as any;
  const q = ptyQuery({
    prompt,
    options: {
      cwd: dir, resume: 'sid', logger, promptDeliveryTimeoutMs: 60_000, slashQuietMs: 200,
      hookBridge: {
        writeSettings: async () => '/dev/null',
        onTurnComplete: (cb: (failure?: object) => void) => { end = cb; },
        onTeamEvent: () => {}, dispose: async () => {},
      },
    } as any,
  });
  const messages: any[] = [];
  void (async () => { for await (const m of q) messages.push(m); })();
  return {
    q, messages,
    results: () => messages.filter((m) => m.type === 'result'),
    send: (text: string) => prompt.enqueue({ type: 'user', message: { role: 'user', content: text } }),
    end: (failure?: object) => end(failure),
  };
}

const userRec = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
const reply = (text: string, model = 'claude-opus-5-5', tokens = 1000) => ({
  type: 'assistant', message: { model, content: [{ type: 'text', text }], usage: { input_tokens: tokens, output_tokens: tokens / 10 } },
});

describe('ptyQuery — API error', () => {
  it('ends the turn as an error the card can show; partial work and usage are kept; the next message works', async () => {
    const t = start();
    t.send('转格式');
    await wait(50);
    ctl.records.enqueue(userRec('转格式'));
    ctl.records.enqueue(reply('先看文件。'));
    await wait(50);
    // The error record is read only after the hook fired: no pause before end().
    ctl.records.enqueue({ ...reply(MESSAGE, '<synthetic>', 0), isApiErrorMessage: true });
    t.end({ message: MESSAGE, error: 'server_error' });
    await vi.waitFor(() => expect(t.results()).toHaveLength(1), { timeout: 2000 });

    const processor = new StreamProcessor('转格式');
    const card = t.messages.map((m) => processor.processMessage(m)).at(-1)!;
    expect(card.status).toBe('error');
    expect(card.errorMessage).toContain(MESSAGE);
    expect(card.errorMessage).toContain('继续');
    expect(card.responseText).toBe('先看文件。'); // not replaced by the error text
    expect(Object.keys(t.results()[0].modelUsage)).toEqual(['claude-opus-5-5']);

    t.send('继续');
    await wait(50);
    ctl.records.enqueue(userRec('继续'));
    ctl.records.enqueue(reply('好了'));
    t.end();
    await vi.waitFor(() => expect(t.results()).toHaveLength(2), { timeout: 2000 });
    expect(t.results()[1]).toMatchObject({ subtype: 'success', is_error: false });
    expect(ctl.calls).toEqual(['type 转格式', 'type 继续']); // same claude process
    await t.q.dispose?.();
  });

  it('failure of earlier work (a background wake-up) before our prompt is typed: the turn goes on', async () => {
    const t = start();
    let release: () => void = () => {};
    ctl.blocked = true;
    ctl.beforeThrow = () => new Promise<void>((r) => { release = r; });
    t.send('新任务');
    await wait(50);
    t.end({ message: MESSAGE });
    await wait(700);
    expect(t.results()).toEqual([]);
    release();
    await t.q.dispose?.();
  });

  it('our prompt still looked queued: ends as an error once claude is silent', async () => {
    const t = start();
    t.send('排队');
    await wait(50);
    ctl.records.enqueue({ type: 'queue-operation', operation: 'enqueue', content: '排队' });
    await wait(50);
    t.end({ message: MESSAGE });
    await vi.waitFor(() => expect(t.results()).toHaveLength(1), { timeout: 3000 });
    expect(t.results()[0].is_error).toBe(true);
    expect(t.results()[0].errors[0]).toContain(MESSAGE);
    await t.q.dispose?.();
  });
});

describe('ptyQuery — a menu blocks the prompt', () => {
  it('fails the turn, closes the menu, keeps claude alive; the resend works', async () => {
    const t = start();
    ctl.blocked = true;
    t.send('在吗');
    await vi.waitFor(() => expect(t.results()).toHaveLength(1), { timeout: 2000 });
    expect(t.results()[0]).toMatchObject({ is_error: true, session_id: 'sid' });
    expect(t.results()[0].errors[0]).toContain('重新发送');
    ctl.blocked = false;
    t.send('在吗');
    await wait(50);
    expect(ctl.calls).toEqual(['interrupt', 'type 在吗']);
    await t.q.dispose?.();
  });

  it('stopped while it was blocked: one result only', async () => {
    const t = start();
    ctl.blocked = true;
    ctl.beforeThrow = () => wait(200);
    t.send('在吗');
    await wait(50);
    await t.q.interrupt();
    await wait(400);
    expect(t.results()).toHaveLength(1);
    expect(ctl.calls).toEqual(['interrupt']);
    await t.q.dispose?.();
  });
});
