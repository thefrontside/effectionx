import { describe, it } from "@effectionx/vitest";
import {
  type Operation,
  type Stream,
  type Subscription,
  call,
  createChannel,
  createQueue,
  each,
  ensure,
  run,
  spawn,
  suspend,
} from "effection";
import { expect } from "expect";
import { vi } from "vitest";

import { batch } from "./batch.ts";

describe("batch", () => {
  describe("maxTime", () => {
    it("emits a batch maxTime after its first item arrives", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const batches = yield* collect(batch({ maxTime: 50 })(source.stream));

      source.push("A");
      yield* advance(20);
      source.push("B");
      yield* advance(29);
      expect(batches).toEqual([]);

      yield* advance(1);
      expect(batches).toEqual([["A", "B"]]);
    });

    it("waits without a deadline for the first item of every batch", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const batches = yield* collect(batch({ maxTime: 50 })(source.stream));

      source.push("A");
      yield* advance(50);
      expect(batches).toEqual([["A"]]);

      yield* advance(10_000);
      expect(batches).toEqual([["A"]]);
      expect(source.haltedPulls).toBe(0);

      source.push("B");
      yield* advance(50);
      expect(batches).toEqual([["A"], ["B"]]);
    });

    it("measures maxTime from a carried item's arrival, not from the next() call", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxTime: 50 })(source.stream);
      const start = performance.now();

      const first = yield* nextBatch(subscription);
      source.push("A");
      yield* advance(50);
      expect(first).toEqual({ value: ["A"], at: start + 50 });

      yield* advance(30);
      source.push("B");
      yield* advance(20);

      const second = yield* nextBatch(subscription);
      yield* advance(20);
      source.push("C");
      yield* advance(20);
      source.push("D");
      yield* advance(0);
      expect(second).toEqual({ value: ["B", "C"], at: start + 130 });

      yield* advance(160);
      source.push("E");
      const third = yield* nextBatch(subscription);
      yield* advance(0);
      expect(third).toEqual({ value: ["D"], at: start + 300 });
    });

    it("emits every item in its own batch without reading ahead when maxTime is 0", function* () {
      const source = createTestSource<number>();
      const subscription = yield* batch({ maxTime: 0 })(source.stream);
      source.push(1);
      source.push(2);
      source.push(3);

      expect((yield* subscription.next()).value).toEqual([1]);
      expect(source.consumed).toBe(1);
      expect((yield* subscription.next()).value).toEqual([2]);
      expect((yield* subscription.next()).value).toEqual([3]);
      expect(source.consumed).toBe(3);
    });
  });

  describe("maxSize", () => {
    it("emits a batch once maxSize items arrive", function* () {
      const source = createTestSource<number>();
      const subscription = yield* batch({ maxSize: 3 })(source.stream);
      for (const value of [1, 2, 3, 4, 5, 6]) {
        source.push(value);
      }

      expect((yield* subscription.next()).value).toEqual([1, 2, 3]);
      expect((yield* subscription.next()).value).toEqual([4, 5, 6]);
    });

    it("emits a full batch before maxTime elapses", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const batches = yield* collect(
        batch({ maxSize: 2, maxTime: 50 })(source.stream),
      );

      source.push("A");
      yield* advance(50);
      expect(batches).toEqual([["A"]]);

      source.push("B");
      source.push("C");
      yield* advance(0);
      expect(batches).toEqual([["A"], ["B", "C"]]);
    });
  });

  describe("cancellation", () => {
    it("keeps the source pull when next() is halted waiting for the first item", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxTime: 50 })(source.stream);

      const halted = yield* spawn(() => subscription.next());
      yield* advance(0);
      yield* halted.halt();
      expect(source.haltedPulls).toBe(0);

      source.push("A");
      const next = yield* nextBatch(subscription);
      yield* advance(50);
      expect(next.value).toEqual(["A"]);
      expect(source.pulls).toBe(2);
    });

    it("drops the partial batch of a halted next() and carries its pull", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxTime: 50 })(source.stream);

      const halted = yield* spawn(() => subscription.next());
      source.push("A");
      yield* advance(20);
      yield* halted.halt();
      expect(source.haltedPulls).toBe(0);

      source.push("B");
      const next = yield* nextBatch(subscription);
      yield* advance(50);
      expect(next.value).toEqual(["B"]);
    });
  });

  describe("subscription cleanup", () => {
    it("halts the read-ahead source pull when the subscribing scope exits", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const consumer = yield* spawn(function* () {
        const subscription = yield* batch({ maxTime: 50 })(source.stream);
        yield* subscription.next();
        yield* suspend();
      });

      source.push("A");
      yield* advance(50);
      expect(source.pulls).toBe(2);

      yield* consumer.halt();
      expect(source.haltedPulls).toBe(1);

      source.push("B");
      yield* advance(0);
      expect(source.consumed).toBe(1);
    });

    it("halts a consumer spawned after subscribing without failing", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const owner = yield* spawn(function* () {
        const subscription = yield* batch({ maxTime: 50 })(source.stream);
        yield* spawn(function* () {
          while (true) {
            yield* subscription.next();
          }
        });
        yield* suspend();
      });

      source.push("A");
      yield* advance(50);
      expect(source.pulls).toBe(2);

      yield* owner.halt();
      expect(source.haltedPulls).toBe(1);
    });

    it("throws from every next() called after the subscribing scope exits", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const handoff = createQueue<
        Subscription<Readonly<string[]>, never>,
        never
      >();
      const owner = yield* spawn(function* () {
        const subscription = yield* batch({ maxSize: 2 })(source.stream);
        handoff.add(subscription);
        yield* subscription.next();
      });

      const { value: subscription } = yield* handoff.next();
      yield* advance(0);
      expect(source.pulls).toBe(1);

      yield* owner.halt();
      expect(source.haltedPulls).toBe(1);
      for (let call = 1; call <= 3; call++) {
        expect(yield* captureError(subscription.next())).toMatchObject({
          message: "batch: next() called after the subscribing scope exited",
        });
        expect(source.pulls).toBe(1);
      }
    });

    it("halts a consumer started before subscribing without failing", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const handoff = createQueue<
        Subscription<Readonly<string[]>, never>,
        never
      >();
      const owner = yield* spawn(function* () {
        yield* spawn(function* () {
          const { value: subscription } = yield* handoff.next();
          yield* subscription.next();
        });
        handoff.add(yield* batch({ maxSize: 2 })(source.stream));
        yield* suspend();
      });

      source.push("A");
      yield* advance(0);
      expect(source.pulls).toBe(2);

      yield* owner.halt();
      expect(source.haltedPulls).toBe(1);
    });

    it("halts the read-ahead source pull when an each() loop breaks", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const seen: string[][] = [];
      const consumer = yield* spawn(function* () {
        for (const items of yield* each(
          batch({ maxTime: 50 })(source.stream),
        )) {
          seen.push([...items]);
          if (seen.length === 2) {
            break;
          }
          yield* each.next();
        }
        yield* suspend();
      });

      source.push("A");
      yield* advance(50);
      source.push("B");
      yield* advance(50);
      expect(seen).toEqual([["A"], ["B"]]);
      expect(source.haltedPulls).toBe(1);

      source.push("C");
      yield* advance(0);
      expect(source.consumed).toBe(2);
      yield* consumer.halt();
    });
  });

  describe("unexpected source completion", () => {
    it("throws when the source closes before a batch starts", function* () {
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxTime: 50 })(source.stream);
      source.close();

      expect(yield* captureError(subscription.next())).toMatchObject({
        message: expect.stringMatching(/closed unexpectedly/),
      });
    });

    it("throws when the source closes during a batch", function* () {
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxSize: 3 })(source.stream);
      source.push("A");
      source.close();

      expect(yield* captureError(subscription.next())).toMatchObject({
        message: expect.stringMatching(/closed unexpectedly/),
      });
    });

    it("throws when the source closes on a carried pull", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const subscription = yield* batch({ maxTime: 50 })(source.stream);
      const first = yield* nextBatch(subscription);
      source.push("A");
      yield* advance(50);
      expect(first.value).toEqual(["A"]);

      source.close();
      expect(yield* captureError(subscription.next())).toMatchObject({
        message: expect.stringMatching(/closed unexpectedly/),
      });
    });
  });

  describe("source errors", () => {
    it("fails the subscribing scope with the source's error even if next() is caught", function* () {
      const source = createTestSource<string>();
      const error = new Error("source failed");
      let siblingHalted = false;

      const owner = yield* useIsolatedTask(function* () {
        const subscription = yield* batch({ maxSize: 2 })(source.stream);
        yield* spawn(function* () {
          try {
            yield* suspend();
          } finally {
            siblingHalted = true;
          }
        });
        yield* captureError(subscription.next());
      });

      source.push("A");
      source.fail(error);

      expect(yield* captureError(owner)).toBe(error);
      expect(siblingHalted).toBe(true);
      expect(source.pulls).toBe(2);
      expect(source.haltedPulls).toBe(0);
    });

    it("fails the subscribing scope when a carried pull fails with no next() caller", function* () {
      yield* useFakeTime();
      const source = createTestSource<string>();
      const error = new Error("source failed");
      const batches: string[][] = [];
      let siblingHalted = false;

      const owner = yield* useIsolatedTask(function* () {
        const subscription = yield* batch({ maxTime: 50 })(source.stream);
        yield* spawn(function* () {
          try {
            yield* suspend();
          } finally {
            siblingHalted = true;
          }
        });
        const first = yield* subscription.next();
        batches.push([...first.value]);
        yield* suspend();
      });

      source.push("A");
      yield* advance(50);
      expect(batches).toEqual([["A"]]);
      expect(source.pulls).toBe(2);
      expect(siblingHalted).toBe(false);

      source.fail(error);

      expect(yield* captureError(owner)).toBe(error);
      expect(siblingHalted).toBe(true);
      expect(source.haltedPulls).toBe(0);

      source.push("B");
      yield* advance(0);
      expect(source.pulls).toBe(2);
      expect(source.consumed).toBe(1);
    });
  });

  describe("subscriptions", () => {
    it("keeps independent state for each subscription to the same batched stream", function* () {
      yield* useFakeTime();
      const source = createBroadcastSource<string>();
      const batched = batch({ maxTime: 50 })(source.stream);
      const first = yield* batched;
      const second = yield* batched;
      expect(source.subscriptions).toBe(2);

      yield* source.send("A");
      const firstA = yield* nextBatch(first);
      yield* advance(50);
      expect(firstA.value).toEqual(["A"]);
      expect(source.pulls).toEqual([2, 0]);

      yield* advance(10);
      yield* source.send("B");
      const firstB = yield* nextBatch(first);
      const secondAB = yield* nextBatch(second);
      yield* advance(49);
      expect(firstB.value).toBeUndefined();
      expect(secondAB.value).toBeUndefined();

      yield* advance(1);
      expect(firstB.value).toEqual(["B"]);
      expect(secondAB.value).toEqual(["A", "B"]);
      expect(source.delivered).toEqual([2, 2]);
    });
  });

  describe("options", () => {
    it("requires maxTime or maxSize", function* () {
      // @ts-expect-error at least one of maxTime or maxSize is required
      expect(() => batch({})).toThrow(/at least one of maxTime or maxSize/);
    });

    it("rejects a maxTime that is negative or not finite", function* () {
      for (const maxTime of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => batch({ maxTime })).toThrow(RangeError);
        expect(() => batch({ maxTime })).toThrow(/maxTime/);
      }
    });

    it("rejects a maxSize that is not an integer >= 1", function* () {
      for (const maxSize of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ]) {
        expect(() => batch({ maxSize })).toThrow(RangeError);
        expect(() => batch({ maxSize })).toThrow(/maxSize/);
      }
    });

    it("accepts maxTime of 0 and maxSize of 1", function* () {
      expect(() => batch({ maxTime: 0 })).not.toThrow();
      expect(() => batch({ maxSize: 1 })).not.toThrow();
    });

    it("only accepts a source that never closes", function* () {
      const closable: Stream<number, void> = createChannel<number, void>();
      // @ts-expect-error a source that can close is rejected
      const batched = batch({ maxSize: 1 })(closable);
      expect(batched).toBeDefined();
    });
  });
});

interface TestSource<T> {
  readonly stream: Stream<T, never>;
  push(value: T): void;
  fail(error: Error): void;
  close(): void;
  readonly pulls: number;
  readonly consumed: number;
  readonly haltedPulls: number;
}

/**
 * A buffered source typed as never closing. `close()` breaks that contract on
 * purpose, so tests can observe how `batch` reacts. Every subscription reads
 * the same buffer; use `createBroadcastSource()` for independent ones.
 */
function createTestSource<T>(): TestSource<T> {
  const commands = createQueue<
    { value: T } | { error: Error } | { close: true },
    never
  >();
  let pulls = 0;
  let consumed = 0;
  let haltedPulls = 0;

  const subscription: Subscription<T, never> = {
    *next() {
      pulls++;
      let settled = false;
      try {
        const { value: command } = yield* commands.next();
        settled = true;
        if ("error" in command) {
          throw command.error;
        }
        if ("close" in command) {
          return { done: true, value: undefined as never };
        }
        consumed++;
        return { done: false, value: command.value };
      } finally {
        if (!settled) {
          haltedPulls++;
        }
      }
    },
  };

  return {
    stream: {
      *[Symbol.iterator]() {
        return subscription;
      },
    },
    push: (value) => commands.add({ value }),
    fail: (error) => commands.add({ error }),
    close: () => commands.add({ close: true }),
    get pulls() {
      return pulls;
    },
    get consumed() {
      return consumed;
    },
    get haltedPulls() {
      return haltedPulls;
    },
  };
}

interface BroadcastSource<T> {
  readonly stream: Stream<T, never>;
  send(value: T): Operation<void>;
  readonly subscriptions: number;
  readonly pulls: number[];
  readonly delivered: number[];
}

/**
 * A source where every subscription gets its own buffer of the values sent
 * after it subscribed.
 */
function createBroadcastSource<T>(): BroadcastSource<T> {
  const channel = createChannel<T, never>();
  const pulls: number[] = [];
  const delivered: number[] = [];

  return {
    stream: {
      *[Symbol.iterator]() {
        const index = pulls.length;
        pulls.push(0);
        delivered.push(0);
        const subscription = yield* channel;
        return {
          *next() {
            pulls[index]++;
            const result = yield* subscription.next();
            delivered[index]++;
            return result;
          },
        };
      },
    },
    send: (value) => channel.send(value),
    get subscriptions() {
      return pulls.length;
    },
    pulls,
    delivered,
  };
}

/**
 * Runs `operation` as a separate root task so the test can observe it failing
 * without failing the test itself. Yield the returned operation to await the
 * task's outcome. Teardown halts the task unless its outcome was observed, so
 * it cannot outlive the test.
 */
function* useIsolatedTask<T>(
  operation: () => Operation<T>,
): Operation<Operation<T>> {
  // Deliberately `run()`, not `scoped()`: Effection 3 has no `scoped()`, and a
  // failing `spawn()` child would fail the test's scope.
  const task = run(operation);
  let settled = false;
  // Don't halt a settled task: on Effection 3, `yield* task.halt()` on a task
  // that already failed rethrows its error and fails the test's teardown.
  yield* ensure(function* () {
    if (!settled) {
      yield* task.halt();
    }
  });
  return {
    *[Symbol.iterator]() {
      try {
        const value = yield* task;
        settled = true;
        return value;
      } catch (error) {
        settled = true;
        throw error;
      }
    },
  };
}

function* useFakeTime(): Operation<void> {
  vi.useFakeTimers();
  yield* ensure(() => {
    vi.useRealTimers();
  });
}

/**
 * Advances the fake clock, running due timers and the Effection work they
 * unblock.
 */
function advance(ms: number): Operation<void> {
  return call(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function* collect<T>(stream: Stream<Readonly<T[]>, never>): Operation<T[][]> {
  const subscription = yield* stream;
  const batches: T[][] = [];
  yield* spawn(function* () {
    while (true) {
      const next = yield* subscription.next();
      if (next.done) {
        throw new Error("the batched stream ended");
      }
      batches.push([...next.value]);
    }
  });
  return batches;
}

interface PendingBatch<T> {
  value?: T[];
  at?: number;
}

function* nextBatch<T>(
  subscription: Subscription<Readonly<T[]>, never>,
): Operation<PendingBatch<T>> {
  const pending: PendingBatch<T> = {};
  yield* spawn(function* () {
    const next = yield* subscription.next();
    if (next.done) {
      throw new Error("the batched stream ended");
    }
    pending.value = [...next.value];
    pending.at = performance.now();
  });
  return pending;
}

function* captureError(operation: Operation<unknown>): Operation<unknown> {
  try {
    yield* operation;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to throw");
}
