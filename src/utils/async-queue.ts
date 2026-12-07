/**
 * An async queue that implements AsyncIterable.
 * Producers call enqueue() to push items, consumers use for-await-of to read.
 * finish() signals no more items will be added.
 *
 * Several consumers may iterate concurrently: each item goes to exactly one
 * of them, and every waiting consumer is woken on enqueue()/finish() so none
 * is left parked forever.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiters: Array<() => void> = [];
  private finished = false;
  private error: unknown = undefined;

  enqueue(item: T): void {
    if (this.finished) return;
    this.queue.push(item);
    this.wakeAll();
  }

  finish(): void {
    this.finished = true;
    this.wakeAll();
  }

  /**
   * End the stream abnormally: consumers still receive every item already
   * queued, then their `for await` throws `err` instead of ending cleanly.
   * Lets a producer tell "the source crashed" apart from "the source is done".
   */
  fail(err: unknown): void {
    if (this.finished) return;
    this.error = err ?? new Error('stream failed');
    this.finished = true;
    this.wakeAll();
  }

  private wakeAll(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.finished) {
        if (this.error !== undefined) throw this.error;
        return;
      }
      await new Promise<void>((r) => {
        this.waiters.push(r);
      });
    }
  }
}
