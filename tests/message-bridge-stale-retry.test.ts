import { describe, expect, it, vi } from 'vitest';
import { MessageBridge } from '../src/bridge/message-bridge.js';

/**
 * Stale-session retry: the timeout / idle timers and the finally block all act
 * on `executionHandle`. The retry used to update only runningTask, so a
 * timeout after a retry finished the already-dead first handle (the retry
 * stream hung forever) and the retry handle was never finished.
 */
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } } as any;

function sender() {
  return {
    async sendCard() { return 'msg-1'; },
    async updateCard() { return true; },
    async sendTextNotice() {},
    async sendText() {},
    async sendImageFile() { return true; },
    async sendLocalFile() { return true; },
    async downloadImage() { return false; },
    async downloadFile() { return false; },
  };
}

function handle(messages: unknown[]) {
  const h = {
    finish: vi.fn(),
    sendAnswer: () => {},
    resolveQuestion: () => {},
    stream: (async function* () { for (const m of messages) yield m; })(),
  };
  return h;
}

describe('stale-session retry', () => {
  it('finishes the retry handle (not only the first one) when the turn ends', async () => {
    const bridge = new MessageBridge({
      name: 'b', engine: 'claude',
      claude: { defaultWorkingDirectory: '/tmp', outputsBaseDir: '/tmp/luckagent-test-outputs', downloadsDir: '/tmp/luckagent-test-downloads', backend: 'pty' },
      persistentExecutor: { enabled: true },
    } as any, logger, sender() as any);
    (bridge as any).sessionManager.setSessionId('c1', 'old-session', 'claude');

    const first = handle([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: old-session'], session_id: 'old-session' }]);
    const retry = handle([{ type: 'result', subtype: 'success', result: 'ok', session_id: 'new-session', total_cost_usd: 0 }]);
    const runOneTurn = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(retry);
    (bridge as any).runOneTurn = runOneTurn;

    await bridge.handleMessage({ messageId: 'om_1', chatId: 'c1', chatType: 'p2p', userId: 'ou', text: 'hi' });

    expect(runOneTurn).toHaveBeenCalledTimes(2);
    expect(runOneTurn.mock.calls[1][2].freshSession).toBe(true);
    expect(retry.finish).toHaveBeenCalled();
  });
});
