import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AsyncQueue } from '../src/utils/async-queue.js';
import {
  movesTranscript,
  promptArrivedIntact,
  screenForLog,
  screenShowsBusy,
  submittedPromptText,
} from '../src/engines/claude/pty/prompt-delivery.js';

/**
 * A prompt typed into the TUI can be swallowed by whatever is on screen. The
 * transcript then never shows it, no Stop hook fires, and the chat used to look
 * "running" for an hour (Samsclubbot, 2026-12-12 18:05).
 */

const ctl: { records: AsyncQueue<any>; screen: string; calls: string[]; typed: string[] } = {
  records: new AsyncQueue<any>(), screen: '', calls: [], typed: [],
};

vi.mock('../src/engines/claude/pty/pty-session.js', () => ({
  createPtyClaudeSession: () => ({
    sessionId: 'sid',
    resumed: true,
    jsonlPath: path.join(dir, 'sid.jsonl'),
    ready: async () => {},
    typePrompt: async (t: string, shouldType?: () => boolean) => { shouldType?.(); ctl.typed.push(t); ctl.calls.push('type'); },
    sendKeys: () => {},
    snapshot: () => '',
    screen: () => ctl.screen,
    interrupt: async () => { ctl.calls.push('interrupt'); },
    dispose: async () => {},
  }),
}));

vi.mock('../src/engines/claude/pty/jsonl-scanner.js', () => ({
  createJsonlScanner: () => ({
    stop: () => {},
    [Symbol.asyncIterator]: () => ctl.records[Symbol.asyncIterator](),
  }),
}));

const { ptyQuery } = await import('../src/engines/claude/pty/pty-query.js');

let dir: string;
const TIMEOUT = 300;
const PROMPT = '<system-reminder>\nopen_id: ou_x\n</system-reminder>\n\n你现在整体的记忆文件是否过大了？';

const userRec = (content: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
/** What the transcript really held after the prompt was swallowed and /compact ran instead. */
const COMPACT_RECORDS = [
  { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' },
  userRec('This session is being continued from a previous conversation …', { isCompactSummary: true }),
  userRec('<local-command-caveat>The command below was run directly</local-command-caveat>', { isMeta: true }),
  userRec('<command-name>/compact</command-name>\n  <command-message>compact</command-message>'),
  userRec('<local-command-stdout>Compacted</local-command-stdout>'),
];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-delivery-'));
  fs.writeFileSync(path.join(dir, 'sid.jsonl'), '{}\n');
  ctl.records = new AsyncQueue<any>();
  ctl.screen = '❯ ';
  ctl.calls = [];
  ctl.typed = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function start() {
  const prompt = new AsyncQueue<any>();
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn() } as any;
  let stop: () => void = () => {};
  const q = ptyQuery({
    prompt,
    options: {
      cwd: dir, resume: 'sid', logger: log, promptDeliveryTimeoutMs: TIMEOUT,
      hookBridge: {
        writeSettings: async () => '/dev/null',
        onTurnComplete: (cb: () => void) => { stop = cb; },
        onTeamEvent: () => {},
        dispose: async () => {},
      },
    } as any,
  });
  const results: any[] = [];
  let ended = false;
  void (async () => {
    for await (const m of q) if ((m as any).type === 'result') results.push(m);
    ended = true;
  })().catch(() => { ended = true; });
  const send = (text: string) => prompt.enqueue({ type: 'user', message: { role: 'user', content: text } });
  return { q, log, results, send, fireStop: () => stop(), isEnded: () => ended };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOST = 'ptyQuery: prompt never reached the session — failing the turn';
const DAMAGED = 'ptyQuery: prompt reached the session incomplete';
const called = (fn: any, msg: string) => fn.mock.calls.find((c: any[]) => c[1] === msg);

describe('ptyQuery — prompt delivery', () => {
  it('swallowed prompt (only a /compact in the transcript): fails the turn, logs the screen, clears the input first', async () => {
    const t = start();
    ctl.screen = 'some dialog\n\n❯ 1. Option';
    t.send(PROMPT);
    await wait(50);
    for (const r of COMPACT_RECORDS) ctl.records.enqueue(r);
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 3000 });
    expect(t.results[0]).toMatchObject({ is_error: true, subtype: 'error', session_id: 'sid' });
    expect(t.results[0].errors[0]).toContain('重新发送');
    expect(called(t.log.error, LOST)?.[0].screen).toBe('some dialog\n❯ 1. Option');
    expect(ctl.calls).toEqual(['type', 'interrupt']);
    await t.q.dispose?.();
  });

  it('after a lost prompt the session stays alive and the resend works', async () => {
    const t = start();
    t.send(PROMPT);
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 3000 });
    expect(t.isEnded()).toBe(false);
    t.send(PROMPT);
    await wait(50);
    ctl.records.enqueue(userRec(PROMPT));
    await wait(TIMEOUT * 3);
    t.fireStop();
    await vi.waitFor(() => expect(t.results).toHaveLength(2), { timeout: 3000 });
    expect(t.results[1].is_error).toBe(false);
    await t.q.dispose?.();
  });

  it.each([
    ['user record', userRec(PROMPT)],
    ['text blocks', userRec([{ type: 'text', text: PROMPT }])],
    ['queued while claude is busy', { type: 'queue-operation', operation: 'enqueue', content: PROMPT }],
  ])('delivered (%s): a long silent turn is left alone', async (_name, rec) => {
    const t = start();
    t.send(PROMPT);
    await wait(50);
    ctl.records.enqueue(rec);
    await wait(TIMEOUT * 4);
    expect(t.results).toEqual([]);
    expect(ctl.calls).toEqual(['type']);
    expect(called(t.log.warn, DAMAGED)).toBeUndefined();
    await t.q.dispose?.();
  });

  it('prompt with its start cut off: the turn goes on, with a warning', async () => {
    const t = start();
    t.send(PROMPT);
    await wait(50);
    ctl.records.enqueue(userRec(PROMPT.slice(30)));
    await wait(TIMEOUT * 4);
    expect(t.results).toEqual([]);
    expect(called(t.log.warn, DAMAGED)?.[0]).toMatchObject({ typedLen: PROMPT.length, receivedLen: PROMPT.length - 30 });
    await t.q.dispose?.();
  });

  it('claude is compacting: waits, and only counts quiet time', async () => {
    const t = start();
    ctl.screen = '✻ Compacting conversation…\n❯ ';
    t.send(PROMPT);
    await wait(TIMEOUT * 4);
    expect(t.results).toEqual([]);
    ctl.screen = '❯ ';
    await vi.waitFor(() => expect(t.results).toHaveLength(1), { timeout: 3000 });
    await t.q.dispose?.();
  });

  it('/clear moves the transcript: no delivery check from then on', async () => {
    const t = start();
    t.send('/clear');
    await wait(50);
    t.fireStop();
    t.send(PROMPT);
    await wait(TIMEOUT * 4);
    expect(ctl.typed).toEqual(['/clear', PROMPT]);
    expect(called(t.log.error, LOST)).toBeUndefined();
    await t.q.dispose?.();
  });

  it('turn already ended (Stop or interrupt): no second result', async () => {
    const t = start();
    t.send(PROMPT);
    await wait(50);
    await t.q.interrupt();
    await wait(TIMEOUT * 4);
    expect(t.results).toHaveLength(1);
    expect(called(t.log.error, LOST)).toBeUndefined();
    await t.q.dispose?.();
  });
});

describe('prompt-delivery helpers', () => {
  it('only real prompts count as submitted', () => {
    for (const r of COMPACT_RECORDS) expect(submittedPromptText(r)).toBeNull();
    expect(submittedPromptText(userRec([{ type: 'tool_result', tool_use_id: 'x', content: 'hi' }]))).toBeNull();
    expect(submittedPromptText(userRec('subagent prompt', { isSidechain: true }))).toBeNull();
    expect(submittedPromptText(userRec('<task-notification>done</task-notification>'))).toBeNull();
    expect(submittedPromptText(userRec('[Request interrupted by user]'))).toBeNull();
    expect(submittedPromptText({ type: 'queue-operation', operation: 'dequeue' })).toBeNull();
    expect(submittedPromptText({ type: 'assistant', message: { content: 'x' } })).toBeNull();
    expect(submittedPromptText(userRec('在吗'))).toBe('在吗');
  });

  it('intact check ignores whitespace and control bytes, not missing text', () => {
    expect(promptArrivedIntact('a\tb\r\nc ', 'a  b\nc')).toBe(true);
    expect(promptArrivedIntact('abcdef', 'cdef')).toBe(false);
  });

  it('movesTranscript / screenShowsBusy / screenForLog', () => {
    expect(movesTranscript('/clear')).toBe(true);
    expect(movesTranscript('/compact')).toBe(false);
    expect(movesTranscript('说说 /clear 怎么用')).toBe(false);
    expect(screenShowsBusy('✻ Thinking… (esc to interrupt)\n❯ ')).toBe(true);
    // Old chat text further up the screen is not a status line.
    expect(screenShowsBusy(['compacting', ...Array.from({ length: 12 }, () => 'x')].join('\n'))).toBe(false);
    expect(screenForLog('a  \n\n\nb')).toBe('a\nb');
    expect(screenForLog('x'.repeat(9000))).toHaveLength(4000);
  });
});
