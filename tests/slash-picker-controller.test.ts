import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlashPickerController, SLASH_PICKER_TTL_MS } from '../src/bridge/slash-picker-controller.js';
import type { IncomingMessage } from '../src/types.js';

const CHAT = 'oc_picker';
const msg = (text: string): IncomingMessage => ({ chatId: CHAT, chatType: 'p2p', userId: 'ou_u', text } as IncomingMessage);

function makeController(opts: { busy?: boolean } = {}) {
  const sent: string[] = [];
  const finalized: Array<{ id: string; text: string }> = [];
  const applyResume = vi.fn(async () => {});
  let busy = opts.busy ?? false;
  const controller = new SlashPickerController({
    config: { name: 'demo' } as any,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as any,
    sender: {
      sendText: async (_c: string, t: string) => { sent.push(t); },
      sendTextNotice: async (_c: string, _t: string, body: string) => { sent.push(body); },
      sendQuestionCard: async () => 'om_card',
    } as any,
    sessionManager: { getSession: () => ({ engine: 'claude' }) } as any,
    outputsManager: {} as any,
    listSessionsForChat: () => [
      { sessionId: 'aaaaaaaa-1111', preview: 'first', lastActive: Date.now(), isCurrent: true },
      { sessionId: 'bbbbbbbb-2222', preview: 'second', lastActive: Date.now(), isCurrent: false },
    ] as any,
    applyResume,
    finalizeQuestionCard: async (id: string, state: any) => { finalized.push({ id, text: state.responseText }); },
    handleMessage: async () => {},
    isBusy: () => busy,
    prepareSessionForExecution: () => ({ session: {}, engineName: 'claude' }) as any,
    runOneTurn: async () => ({}) as any,
  });
  return { controller, sent, finalized, applyResume, setBusy: (b: boolean) => { busy = b; } };
}

afterEach(() => { vi.useRealTimers(); });

describe('SlashPickerController — an open /resume picker never traps the chat', () => {
  it('a valid number resumes that session', async () => {
    const h = makeController();
    expect(await h.controller.tryOpen(msg('/resume'))).toBe(true);
    expect(await h.controller.tryHandleReply(msg('2'))).toBe(true);
    expect(h.applyResume).toHaveBeenCalledWith(CHAT, 'bbbbbbbb-2222');
    expect(await h.controller.tryHandleReply(msg('hello'))).toBe(false); // picker gone
  });

  it('the 8-char id shown on the card works as a pick', async () => {
    const h = makeController();
    await h.controller.tryOpen(msg('/resume'));
    expect(await h.controller.tryHandleReply(msg('bbbbbbbb'))).toBe(true);
    expect(h.applyResume).toHaveBeenCalledWith(CHAT, 'bbbbbbbb-2222');
  });

  it('an out-of-range number asks again and keeps the picker', async () => {
    const h = makeController();
    await h.controller.tryOpen(msg('/resume'));
    expect(await h.controller.tryHandleReply(msg('9'))).toBe(true);
    expect(h.sent.at(-1)).toMatch(/请回复选项编号/);
    expect(await h.controller.tryHandleReply(msg('1'))).toBe(true);
    expect(h.applyResume).toHaveBeenCalledWith(CHAT, 'aaaaaaaa-1111');
  });

  it('any other message cancels the picker and is let through', async () => {
    const h = makeController();
    await h.controller.tryOpen(msg('/resume'));
    expect(await h.controller.tryHandleReply(msg('帮我看下这个报错'))).toBe(false);
    expect(h.finalized.at(-1)?.text).toMatch(/已取消选择/);
    expect(h.applyResume).not.toHaveBeenCalled();
    expect(await h.controller.tryHandleReply(msg('1'))).toBe(false); // no longer intercepted
  });

  it('expires after the TTL — the next message is handled normally', async () => {
    vi.useFakeTimers();
    const h = makeController();
    await h.controller.tryOpen(msg('/resume'));
    vi.advanceTimersByTime(SLASH_PICKER_TTL_MS + 1);
    expect(await h.controller.tryHandleReply(msg('1'))).toBe(false);
    expect(h.applyResume).not.toHaveBeenCalled();
    expect(h.finalized.at(-1)?.text).toMatch(/超时/);
  });

  it('cancel() (used for /stop, /reset and other commands) closes it', async () => {
    const h = makeController();
    await h.controller.tryOpen(msg('/resume'));
    await h.controller.cancel(CHAT, '收到了其他命令');
    expect(await h.controller.tryHandleReply(msg('1'))).toBe(false);
    expect(h.applyResume).not.toHaveBeenCalled();
  });

  it('refuses to resume while a task is running, keeping the picker for after /stop', async () => {
    const h = makeController({ busy: true });
    await h.controller.tryOpen(msg('/resume'));
    expect(await h.controller.tryHandleReply(msg('2'))).toBe(true);
    expect(h.applyResume).not.toHaveBeenCalled();
    expect(h.sent.at(-1)).toMatch(/\/stop/);
    h.setBusy(false);
    expect(await h.controller.tryHandleReply(msg('2'))).toBe(true);
    expect(h.applyResume).toHaveBeenCalledWith(CHAT, 'bbbbbbbb-2222');
  });
});
