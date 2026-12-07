import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExecutorRegistry } from '../src/engines/claude/executor-registry.js';

/**
 * LRU eviction must never kill a busy executor (turn in flight, or blocked on
 * the user's answer). The pool picks the least-recently-active IDLE executor,
 * and goes over capacity when every slot is busy.
 */
const instances: any[] = [];
let clock = 1_000;
vi.mock('../src/engines/claude/persistent-executor.js', async () => {
  const { EventEmitter } = await import('node:events');
  class MockPersistentExecutor extends EventEmitter {
    state: 'ready' | 'closed' = 'ready';
    busy = false;
    lastActivityAt = 0;
    shutdownReason: string | undefined;
    getState() { return this.state; }
    getSessionId() { return undefined; }
    getLastActivityAt() { return this.lastActivityAt; }
    hasActiveTurn() { return this.busy; }
    isBusy() { return this.busy; }
    async start() { this.state = 'ready'; this.lastActivityAt = ++clock; }
    async shutdown(reason?: string) { this.shutdownReason = reason; this.state = 'closed'; this.emit('closed'); }
    constructor() { super(); instances.push(this); }
  }
  return { PersistentClaudeExecutor: MockPersistentExecutor };
});

const logger = { debug() {}, info() {}, warn() {}, error() {} } as any;
const opts = { cwd: '/tmp' };

beforeEach(() => { instances.length = 0; });

describe('ExecutorRegistry eviction', () => {
  it('skips a busy LRU executor and evicts the oldest idle one instead', async () => {
    const reg = new ExecutorRegistry({ logger, maxConcurrent: 2 });
    const a = await reg.acquire('chat-a', opts); // oldest
    const b = await reg.acquire('chat-b', opts);
    (a as any).busy = true; // long task running in the oldest slot

    await reg.acquire('chat-c', opts);
    expect((a as any).shutdownReason).toBeUndefined();
    expect((b as any).shutdownReason).toBe('lru-evict');
    expect(reg.peek('chat-a')).toBe(a);
    expect(reg.size()).toBe(2);
  });

  it('picks the least recently ACTIVE idle executor, not just the first inserted', async () => {
    const reg = new ExecutorRegistry({ logger, maxConcurrent: 2 });
    const a = await reg.acquire('chat-a', opts);
    const b = await reg.acquire('chat-b', opts);
    (a as any).lastActivityAt = ++clock; // a was active more recently than b

    await reg.acquire('chat-c', opts);
    expect((b as any).shutdownReason).toBe('lru-evict');
    expect((a as any).shutdownReason).toBeUndefined();
  });

  it('goes over capacity rather than killing work when every executor is busy', async () => {
    const reg = new ExecutorRegistry({ logger, maxConcurrent: 2 });
    const a = await reg.acquire('chat-a', opts);
    const b = await reg.acquire('chat-b', opts);
    (a as any).busy = true;
    (b as any).busy = true;

    await reg.acquire('chat-c', opts);
    expect((a as any).shutdownReason).toBeUndefined();
    expect((b as any).shutdownReason).toBeUndefined();
    expect(reg.size()).toBe(3);

    // Once a turn finishes, the next acquire shrinks the pool back.
    (a as any).busy = false;
    await reg.acquire('chat-d', opts);
    expect((a as any).shutdownReason).toBe('lru-evict');
  });
});
