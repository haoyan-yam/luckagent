import { describe, expect, it, vi } from 'vitest';
import { MessageBridge } from '../src/bridge/message-bridge.js';

/**
 * A continuation burst (the agent writing up a finished background task)
 * holds the persistent executor's only turn slot. A user message arriving
 * meanwhile used to start a turn anyway and fail with "启动任务失败: turn …
 * is in flight". It now queues behind the burst and runs when it ends, and
 * /stop can abort the burst.
 */
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } } as any;

function sender() {
  const notices: string[] = [];
  return {
    notices,
    async sendCard() { return 'card-1'; },
    async updateCard() { return true; },
    async sendTextNotice(_c: string, title: string) { notices.push(title); },
    async sendText() {},
    async sendImageFile() { return true; },
    async sendLocalFile() { return true; },
    async downloadImage() { return false; },
    async downloadFile() { return false; },
  };
}

function bridge(s = sender()) {
  return new MessageBridge({
    name: 'cont-bot', engine: 'claude',
    claude: { defaultWorkingDirectory: '/tmp', outputsBaseDir: '/tmp/luckagent-test-outputs', downloadsDir: '/tmp/luckagent-test-downloads', backend: 'pty' },
    persistentExecutor: { enabled: true },
  } as any, logger, s as any);
}

/** A continuation handle whose stream stays open until release()/finish(). */
function heldHandle() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = {
    finish: vi.fn(() => release()),
    sendAnswer() {}, resolveQuestion() {},
    stream: (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'summary…' }] }, session_id: 's' };
      await gate;
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 's', total_cost_usd: 0 };
    })(),
  };
  return { h, release };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('continuation burst vs user messages', () => {
  it('a user message during the burst waits for it, then runs', async () => {
    const b = bridge();
    const runOneTurn = vi.fn(async () => ({
      finish() {}, sendAnswer() {}, resolveQuestion() {},
      stream: (async function* () { yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's', total_cost_usd: 0 }; })(),
    }));
    (b as any).runOneTurn = runOneTurn;

    const { h, release } = heldHandle();
    const cont = (b as any).handleContinuationTurn('c1', h);
    expect(b.isBusy('c1')).toBe(true); // busy from the first moment, before the card is sent

    const user = b.handleMessage({ messageId: 'om_1', chatId: 'c1', chatType: 'p2p', userId: 'ou', text: 'hello' });
    await tick();
    expect(runOneTurn).not.toHaveBeenCalled();

    release();
    await cont;
    await user;
    await tick();
    expect(runOneTurn).toHaveBeenCalledTimes(1);
    expect(b.isBusy('c1')).toBe(false);
  });

  it('/stop aborts the burst', async () => {
    const s = sender();
    const b = bridge(s);
    const { h } = heldHandle();
    const cont = (b as any).handleContinuationTurn('c2', h);
    await tick();
    expect(b.stopChatTask('c2')).toBe(true);
    await cont;
    expect(h.finish).toHaveBeenCalled();
    expect(b.isBusy('c2')).toBe(false);
  });
});
