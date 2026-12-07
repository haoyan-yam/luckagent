import { describe, it, expect } from 'vitest';
import { AsyncQueue } from '../src/utils/async-queue.js';

/**
 * AsyncQueue is the single-consumer SPSC queue behind the Claude executors
 * (`persistent-executor`, `executor`, `pty-query`). Producers `enqueue()`,
 * consumers drain it with `for await`, and `finish()` ends the stream.
 *
 * These tests pin the observable contract: FIFO order, waking a waiting
 * consumer, draining leftovers on finish, and dropping post-finish enqueues.
 */

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function drain<T>(queue: AsyncQueue<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of queue) out.push(item);
  return out;
}

describe('AsyncQueue', () => {
  it('yields pre-enqueued items in FIFO order, then ends on finish', async () => {
    const q = new AsyncQueue<string>();
    q.enqueue('a');
    q.enqueue('b');
    q.enqueue('c');
    q.finish();

    expect(await drain(q)).toEqual(['a', 'b', 'c']);
  });

  it('delivers an item enqueued in the same synchronous block as finish()', async () => {
    const q = new AsyncQueue<string>();
    const seen: string[] = [];
    const consumer = (async () => {
      for await (const v of q) seen.push(v);
    })();

    await tick();
    expect(seen).toEqual([]); // parked, so the enqueue has to wake it

    q.enqueue('x');
    q.finish(); // same tick: finish must not pre-empt the pending item
    await consumer;

    expect(seen).toEqual(['x']);
  });

  it('wakes a consumer that is waiting for the first item', async () => {
    const q = new AsyncQueue<string>();
    const seen: string[] = [];
    const consumer = (async () => {
      for await (const v of q) seen.push(v);
    })();

    await tick();
    expect(seen).toEqual([]); // consumer is parked on the internal promise

    q.enqueue('late');
    await tick();
    expect(seen).toEqual(['late']);

    q.finish();
    await consumer;
  });

  it('finish() while a consumer is waiting ends iteration with no items', async () => {
    const q = new AsyncQueue<number>();
    const seen: number[] = [];
    const consumer = (async () => {
      for await (const v of q) seen.push(v);
    })();

    await tick();
    q.finish();
    await consumer;

    expect(seen).toEqual([]);
  });

  it('ignores enqueue() called after finish()', async () => {
    const q = new AsyncQueue<string>();
    const seen: string[] = [];
    const consumer = (async () => {
      for await (const v of q) seen.push(v);
    })();

    q.enqueue('a');
    await tick();
    q.finish();
    q.enqueue('b');
    await consumer;

    expect(seen).toEqual(['a']);
  });

  it('preserves falsy and undefined items (length-based, not truthiness-based)', async () => {
    const q = new AsyncQueue<unknown>();
    const values = [0, '', false, null, undefined];
    for (const v of values) q.enqueue(v);
    q.finish();

    expect(await drain(q)).toEqual(values);
  });

  it('loses nothing when producer and consumer interleave across ticks', async () => {
    const q = new AsyncQueue<number>();
    const expected = Array.from({ length: 20 }, (_, i) => i);

    const consumer = drain(q);
    for (const n of expected) {
      q.enqueue(n);
      await tick();
    }
    q.finish();

    expect(await consumer).toEqual(expected);
  });

  it('finish() is idempotent', async () => {
    const q = new AsyncQueue<number>();
    q.enqueue(1);
    q.finish();
    q.finish();

    expect(await drain(q)).toEqual([1]);
  });

  it('leaves remaining items in the queue when a consumer breaks early', async () => {
    const q = new AsyncQueue<number>();
    q.enqueue(1);
    q.enqueue(2);
    q.enqueue(3);
    q.finish();

    const firstPass: number[] = [];
    for await (const v of q) {
      firstPass.push(v);
      if (v === 1) break;
    }

    expect(firstPass).toEqual([1]);
    // Break only stops the iterator; the queue itself keeps 2 and 3, and a new
    // iteration picks them up in order (finish is already set).
    expect(await drain(q)).toEqual([2, 3]);
  });

  it('returns an empty stream when iterated again after completion', async () => {
    const q = new AsyncQueue<number>();
    q.enqueue(1);
    q.finish();

    expect(await drain(q)).toEqual([1]);
    expect(await drain(q)).toEqual([]);
  });

  // Regression: the queue used to keep a single waiter slot, so a second
  // concurrent consumer displaced the first, which then never woke up.
  it('two concurrent consumers both finish', async () => {
    const TIMEOUT = Symbol('timeout');
    const q = new AsyncQueue<string>();
    const a: string[] = [];
    const b: string[] = [];
    const ca = (async () => {
      for await (const v of q) a.push(v);
    })();
    await tick();
    const cb = (async () => {
      for await (const v of q) b.push(v);
    })();
    await tick();

    q.enqueue('x');
    q.finish();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      Promise.all([ca, cb]).then(() => 'both-done' as const),
      new Promise<typeof TIMEOUT>((r) => {
        timer = setTimeout(() => r(TIMEOUT), 100);
      }),
    ]);
    clearTimeout(timer);

    expect(result).toBe('both-done');
    expect([...a, ...b]).toContain('x');

    // Keep the parked promise from being reported as unhandled if the source
    // is later fixed in a way that rejects it instead of resolving.
    ca.catch(() => undefined);
  });
});

describe('AsyncQueue.fail', () => {
  it('delivers queued items, then the consumer throws the error', async () => {
    const q = new AsyncQueue<number>();
    q.enqueue(1);
    q.enqueue(2);
    q.fail(new Error('boom'));
    const seen: number[] = [];
    await expect((async () => { for await (const n of q) seen.push(n); })()).rejects.toThrow('boom');
    expect(seen).toEqual([1, 2]);
  });

  it('wakes a waiting consumer with the error; fail after finish is a no-op', async () => {
    const q = new AsyncQueue<number>();
    const consumer = (async () => { for await (const _ of q) { /* none */ } })();
    q.fail(new Error('crash'));
    await expect(consumer).rejects.toThrow('crash');

    const done = new AsyncQueue<number>();
    done.finish();
    done.fail(new Error('late'));
    await expect((async () => { for await (const _ of done) { /* none */ } return 'clean'; })()).resolves.toBe('clean');
  });
});
