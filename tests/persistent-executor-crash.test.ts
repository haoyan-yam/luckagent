import { describe, it, expect } from 'vitest';
import { PersistentClaudeExecutor } from '../src/engines/claude/persistent-executor.js';
import { AsyncQueue } from '../src/utils/async-queue.js';

/**
 * A backend stream that dies (PTY: claude exited, boot failed, typing failed —
 * ptyQuery now ends its stream with an error) must be handled as a CRASH:
 * 'crashed' is emitted and the executor restarts in-process, and when a
 * restart can't start it ends in 'closed' so the registry parks the slot.
 * Before, the PTY stream simply finished, the executor logged "stream ended
 * cleanly" and none of the restart / respawn / backoff logic ever ran.
 */
const logger = { debug() {}, info() {}, warn() {}, error() {} } as any;

function execWithStream(stream: AsyncIterable<unknown>) {
  const exec = new PersistentClaudeExecutor({ cwd: '/tmp', logger, idleTimeoutMs: 0, backend: 'pty' });
  (exec as any).rawStream = stream[Symbol.asyncIterator]();
  (exec as any).queryHandle = { interrupt: async () => {} };
  (exec as any).state = 'ready';
  return exec;
}

describe('PersistentClaudeExecutor — a failing backend stream is a crash', () => {
  it('emits crashed and restarts; a restart that cannot start ends in closed (not a dangling "crashed")', async () => {
    const out = new AsyncQueue<unknown>();
    const exec = execWithStream(out);
    const events: string[] = [];
    exec.on('crashed', () => events.push('crashed'));
    exec.on('closed', () => events.push('closed'));
    let starts = 0;
    (exec as any).start = async () => {
      starts++;
      throw new Error('claude boot failed');
    };

    const loop = (exec as any).consumeLoop();
    out.fail(new Error('claude process exited unexpectedly (exit code 1)'));
    await loop;

    expect(events).toEqual(['crashed', 'closed']);
    expect(starts).toBe(1);
    expect(exec.getState()).toBe('closed');
  });

  it('the in-flight turn gets its error result, then the executor restarts', async () => {
    const out = new AsyncQueue<unknown>();
    const exec = execWithStream(out);
    const crashed: unknown[] = [];
    exec.on('crashed', (e) => crashed.push(e));
    let starts = 0;
    (exec as any).start = async () => { starts++; (exec as any).state = 'ready'; };

    const loop = (exec as any).consumeLoop();
    const handle = exec.nextTurn('hi');
    const seen: any[] = [];
    const reader = (async () => { for await (const m of handle.stream) seen.push(m); })();

    out.enqueue({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'claude process exited before the turn completed', session_id: '' });
    out.fail(new Error('claude process exited unexpectedly (exit code 137)'));
    await loop;
    await reader;

    expect(seen.some((m) => m.type === 'result' && m.is_error)).toBe(true);
    expect(crashed).toHaveLength(1);
    expect(starts).toBe(1);
    expect(exec.hasActiveTurn()).toBe(false);
  });

  it('a clean end (we stopped it) is still not a crash', async () => {
    const out = new AsyncQueue<unknown>();
    const exec = execWithStream(out);
    const events: string[] = [];
    exec.on('crashed', () => events.push('crashed'));
    exec.on('closed', () => events.push('closed'));
    const loop = (exec as any).consumeLoop();
    out.finish();
    await loop;
    expect(events).toEqual(['closed']);
  });
});
