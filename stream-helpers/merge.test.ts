import { timebox } from "@effectionx/timebox";
import { describe, it } from "@effectionx/vitest";
import {
  type Operation,
  type Stream,
  type Subscription,
  call,
  createChannel,
  createSignal,
  each,
  ensure,
  run,
  spawn,
  suspend,
  withResolvers,
} from "effection";
import { expect } from "expect";
import { expectTypeOf } from "vitest";

import { type Tagged, merge } from "./merge.ts";
import { streamOf } from "./stream-of.ts";

describe("merge", () => {
  describe("delivery", () => {
    it("tags every value with the key of its source", function* () {
      const merged = yield* merge({
        a: streamOf([1, 2, 3]),
        b: streamOf(["x", "y"]),
      });

      const { values } = yield* drain(merged);
      expect(values).toHaveLength(5);
      expect(values).toEqual(
        expect.arrayContaining([
          { key: "a", value: 1 },
          { key: "a", value: 2 },
          { key: "a", value: 3 },
          { key: "b", value: "x" },
          { key: "b", value: "y" },
        ]),
      );
    });

    it("keeps each source's order", function* () {
      const merged = yield* merge({
        a: streamOf([1, 2, 3, 4]),
        b: streamOf([10, 20, 30]),
      });

      const { values } = yield* drain(merged);
      expect(valuesOf(values, "a")).toEqual([1, 2, 3, 4]);
      expect(valuesOf(values, "b")).toEqual([10, 20, 30]);
    });

    it("delivers values in the order they become ready, not key order", function* () {
      const a = createTestSource<string>();
      const b = createTestSource<string>();
      const ready = all([a.nextPull(), b.nextPull()]);
      const merged = yield* merge({ a: a.stream, b: b.stream });
      yield* ready;

      yield* a.sendAndWait("a1");
      yield* b.sendAndWait("b1");
      yield* b.sendAndWait("b2");
      yield* a.sendAndWait("a2");

      expect(yield* take(merged, 4)).toEqual([
        { key: "a", value: "a1" },
        { key: "b", value: "b1" },
        { key: "b", value: "b2" },
        { key: "a", value: "a2" },
      ]);
    });

    it("keeps the identity of values", function* () {
      const first = { id: 1 };
      const second = { id: 2 };
      const merged = yield* merge({
        a: streamOf([first]),
        b: streamOf([second]),
      });

      const { values } = yield* drain(merged);
      expect(values.find((item) => item.key === "a")?.value).toBe(first);
      expect(values.find((item) => item.key === "b")?.value).toBe(second);
    });

    it("buffers values that arrive while no next() is waiting", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();
      const ready = all([a.nextPull(), b.nextPull()]);
      const merged = yield* merge({ a: a.stream, b: b.stream });
      yield* ready;

      for (let i = 0; i < 100; i++) {
        yield* a.sendAndWait(i);
        yield* b.sendAndWait(-i);
      }

      const values = yield* take(merged, 200);
      expect(valuesOf(values, "a")).toEqual(range(100));
      expect(valuesOf(values, "b")).toEqual(range(100).map((i) => -i));
    });
  });

  describe("readiness", () => {
    it("delivers channel values sent right after subscribing", function* () {
      const a = createChannel<number, void>();
      const b = createChannel<string, void>();
      const merged = yield* merge({ a, b });

      yield* a.send(1);
      yield* b.send("x");
      yield* a.send(2);
      yield* a.close();
      yield* b.close();

      const { values, result } = yield* drain(merged);
      expect(valuesOf(values, "a")).toEqual([1, 2]);
      expect(valuesOf(values, "b")).toEqual(["x"]);
      expect(result).toEqual({ done: true, value: undefined });
    });

    it("delivers signal values sent right after subscribing", function* () {
      const a = createSignal<number, void>();
      const b = createSignal<string, void>();
      const merged = yield* merge({ a, b });

      a.send(1);
      b.send("x");
      a.send(2);
      a.close();
      b.close();

      const { values, result } = yield* drain(merged);
      expect(valuesOf(values, "a")).toEqual([1, 2]);
      expect(valuesOf(values, "b")).toEqual(["x"]);
      expect(result).toEqual({ done: true, value: undefined });
    });

    it("subscribes to every source before returning the subscription", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();

      yield* merge({ a: a.stream, b: b.stream });

      expect(a.subscriptions).toBe(1);
      expect(b.subscriptions).toBe(1);
    });
  });

  describe("closing", () => {
    it("is already closed when there are no sources", function* () {
      const merged = yield* merge({});

      expect(yield* merged.next()).toEqual({ done: true, value: undefined });
    });

    it("closes with undefined once every source has closed, discarding their close values", function* () {
      const merged = yield* merge({
        a: streamOf(gen([1], "a closed")),
        b: streamOf(gen([2], 42)),
      });

      const { values, result } = yield* drain(merged);
      expect(values).toHaveLength(2);
      expect(result).toEqual({ done: true, value: undefined });
    });

    it("counts a source that closes without values", function* () {
      const merged = yield* merge({
        empty: streamOf<number, void>([]),
        full: streamOf([1, 2]),
      });

      const { values, result } = yield* drain(merged);
      expect(values).toEqual([
        { key: "full", value: 1 },
        { key: "full", value: 2 },
      ]);
      expect(result).toEqual({ done: true, value: undefined });
    });

    it("stays open after one source closes", function* () {
      const a = createTestSource<string>();
      const b = createTestSource<string>();
      const merged = yield* merge({ a: a.stream, b: b.stream });

      yield* a.send("a1");
      expect(yield* merged.next()).toEqual({
        done: false,
        value: { key: "a", value: "a1" },
      });

      yield* a.close("a closed");
      yield* b.send("b1");
      expect(yield* merged.next()).toEqual({
        done: false,
        value: { key: "b", value: "b1" },
      });

      yield* b.close("b closed");
      expect(yield* merged.next()).toEqual({ done: true, value: undefined });
    });

    it("tears down a source as soon as it closes, while the others stay usable", function* () {
      const a = createTestSource<string>();
      const b = createTestSource<string>();
      const merged = yield* merge({ a: a.stream, b: b.stream });
      const released = a.nextRelease();

      yield* a.send("a1");
      yield* a.close("a closed");
      expect(yield* merged.next()).toEqual({
        done: false,
        value: { key: "a", value: "a1" },
      });
      // The bound only turns a regression into a failure instead of a hang.
      expect((yield* timebox(1000, () => released)).timeout).toBe(false);
      expect(a.active).toBe(0);
      expect(b.active).toBe(1);

      yield* b.send("b1");
      expect(yield* merged.next()).toEqual({
        done: false,
        value: { key: "b", value: "b1" },
      });
      yield* b.close("b closed");
      expect(yield* merged.next()).toEqual({ done: true, value: undefined });
    });

    it("delivers buffered values before closing", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();
      const merged = yield* merge({ a: a.stream, b: b.stream });

      yield* a.send(1);
      yield* b.send(2);
      yield* a.send(3);
      yield* a.close("a closed");
      yield* b.close("b closed");
      yield* all([a.closed, b.closed]);

      const { values, result } = yield* drain(merged);
      expect(valuesOf(values, "a")).toEqual([1, 3]);
      expect(valuesOf(values, "b")).toEqual([2]);
      expect(result).toEqual({ done: true, value: undefined });
    });
  });

  describe("subscriptions", () => {
    it("gives each subscription its own source subscriptions and buffer", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<string>();
      const merged = merge({ a: a.stream, b: b.stream });

      const first = yield* merged;
      const second = yield* merged;
      expect(a.subscriptions).toBe(2);
      expect(b.subscriptions).toBe(2);

      yield* a.send(1);
      yield* b.send("x");
      expect(yield* take(first, 2)).toEqual(
        expect.arrayContaining([
          { key: "a", value: 1 },
          { key: "b", value: "x" },
        ]),
      );

      yield* a.close("a closed");
      yield* b.close("b closed");
      expect(yield* first.next()).toEqual({ done: true, value: undefined });

      const { values, result } = yield* drain(second);
      expect(values).toEqual(
        expect.arrayContaining([
          { key: "a", value: 1 },
          { key: "b", value: "x" },
        ]),
      );
      expect(values).toHaveLength(2);
      expect(result).toEqual({ done: true, value: undefined });
    });

    it("tears down one subscription without affecting another", function* () {
      const a = createTestSource<number>();
      const merged = merge({ a: a.stream });
      const kept = yield* merged;

      const subscribed = withResolvers<void>();
      const task = yield* spawn(function* () {
        const other = yield* merged;
        subscribed.resolve();
        return yield* other.next();
      });
      yield* subscribed.operation;
      yield* a.send(1);
      expect(yield* task).toEqual({
        done: false,
        value: { key: "a", value: 1 },
      });
      expect(a.subscriptions).toBe(2);
      expect(a.active).toBe(1);

      yield* a.send(2);
      expect(yield* take(kept, 2)).toEqual([
        { key: "a", value: 1 },
        { key: "a", value: 2 },
      ]);
    });
  });

  describe("teardown", () => {
    it("tears down every source when an each() loop breaks early", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();
      const seen: unknown[] = [];
      const ready = all([a.nextPull(), b.nextPull()]);

      const loop = yield* spawn(function* () {
        for (const item of yield* each(merge({ a: a.stream, b: b.stream }))) {
          seen.push(item);
          if (seen.length === 2) {
            break;
          }
          yield* each.next();
        }
      });
      yield* ready;

      yield* a.send(1);
      yield* b.send(2);
      yield* loop;

      expect(seen).toHaveLength(2);
      expect(a.active).toBe(0);
      expect(b.active).toBe(0);
      expect(a.waiting).toBe(0);
      expect(b.waiting).toBe(0);
    });

    it("tears down every source when the consumer is halted", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();
      const ready = all([a.nextPull(), b.nextPull()]);

      const consumer = yield* spawn(function* () {
        const merged = yield* merge({ a: a.stream, b: b.stream });
        yield* merged.next();
      });
      yield* ready;
      expect(a.active).toBe(1);
      expect(b.waiting).toBe(1);

      yield* consumer.halt();

      expect(a.active).toBe(0);
      expect(b.active).toBe(0);
      expect(a.waiting).toBe(0);
      expect(b.waiting).toBe(0);
    });

    it("lets the consumer break beside a source whose next() never waits", function* () {
      const busy = createBusySource(10_000);
      const b = createTestSource<string>();
      const seen: unknown[] = [];

      const loop = yield* spawn(function* () {
        for (const item of yield* each(
          merge({ busy: busy.stream, b: b.stream }),
        )) {
          seen.push(item);
          if (seen.length === 3) {
            break;
          }
          yield* each.next();
        }
      });
      yield* loop;

      expect(seen).toEqual([
        { key: "busy", value: 0 },
        { key: "busy", value: 1 },
        { key: "busy", value: 2 },
      ]);
      expect(busy.pulls).toBeLessThan(1_000);
      expect(busy.active).toBe(0);
      expect(b.active).toBe(0);
    });

    it("can halt a consumer reading a source whose next() never waits", function* () {
      const busy = createBusySource(10_000);
      let received = 0;
      let reached!: () => void;
      const fiveReceived = new Promise<void>((resolve) => {
        reached = resolve;
      });

      const consumer = yield* spawn(function* () {
        const merged = yield* merge({ busy: busy.stream });
        while (!(yield* merged.next()).done) {
          received++;
          if (received === 5) {
            reached();
          }
        }
      });
      // Wait on a promise so this test resumes on its own microtask, not
      // inside the consumer's step.
      yield* call(() => fiveReceived);
      yield* consumer.halt();

      expect(received).toBeGreaterThanOrEqual(5);
      expect(busy.pulls).toBeLessThan(1_000);
      expect(busy.active).toBe(0);
    });

    it("lets timers run beside a source whose next() never waits", function* () {
      const limit = 100_000;
      const busy = createBusySource(limit);
      let pullsWhenFired = -1;
      let fired!: () => void;
      const timerFired = new Promise<void>((resolve) => {
        fired = resolve;
      });
      const timer = setTimeout(() => {
        pullsWhenFired = busy.pulls;
        fired();
      }, 0);
      yield* ensure(() => clearTimeout(timer));

      yield* merge({ busy: busy.stream });
      yield* call(() => timerFired);

      expect(pullsWhenFired).toBeGreaterThan(0);
      expect(pullsWhenFired).toBeLessThan(limit);
    });

    it("tears down every source after closing normally", function* () {
      const a = createTestSource<number>();
      const ready = a.nextPull();
      const consumer = yield* spawn(function* () {
        return yield* drain(yield* merge({ a: a.stream }));
      });
      yield* ready;
      yield* a.send(1);
      yield* a.close("a closed");

      expect((yield* consumer).values).toEqual([{ key: "a", value: 1 }]);
      expect(a.active).toBe(0);
    });
  });

  describe("errors", () => {
    it("fails the subscribing scope with a subscribe error and tears down the sources already subscribed", function* () {
      const ok = createTestSource<number>();
      const error = new Error("subscribe failed");
      const okPulled = ok.nextPull();

      const outcome = yield* useIsolatedTask(function* () {
        yield* merge({ ok: ok.stream, bad: failOnSubscribe(error, okPulled) });
      });

      yield* expectRejection(outcome, error);
      expect(ok.subscriptions).toBe(1);
      expect(ok.active).toBe(0);
    });

    it("fails the subscribing scope with a source's next() error and halts its siblings", function* () {
      const a = createTestSource<number>();
      const b = createTestSource<number>();
      const error = new Error("next failed");
      const ready = all([a.nextPull(), b.nextPull()]);

      const outcome = yield* useIsolatedTask(function* () {
        yield* drain(yield* merge({ a: a.stream, b: b.stream }));
      });
      yield* ready;
      yield* b.fail(error);

      yield* expectRejection(outcome, error);
      expect(a.active).toBe(0);
      expect(b.active).toBe(0);
      expect(a.waiting).toBe(0);
    });

    it("does not deliver a source's error as an item or close", function* () {
      const a = createTestSource<number>();
      const error = new Error("next failed");
      const results: IteratorResult<unknown, void>[] = [];

      const outcome = yield* useIsolatedTask(function* () {
        const merged = yield* merge({ a: a.stream });
        while (true) {
          results.push(yield* merged.next());
        }
      });
      yield* a.fail(error);

      yield* expectRejection(outcome, error);
      expect(results).toEqual([]);
    });
  });

  describe("types", () => {
    it("narrows value by key", function* () {
      const merged = yield* merge({
        n: streamOf([1]),
        s: streamOf(["x"]),
      });

      const seen: string[] = [];
      for (const item of (yield* drain(merged)).values) {
        if (item.key === "n") {
          expectTypeOf(item.value).toEqualTypeOf<number>();
          seen.push(`n:${item.value.toFixed(1)}`);
        } else {
          expectTypeOf(item.key).toEqualTypeOf<"s">();
          expectTypeOf(item.value).toEqualTypeOf<string>();
          seen.push(`s:${item.value.toUpperCase()}`);
        }
      }
      expect(seen.sort()).toEqual(["n:1.0", "s:X"]);
    });

    it("types the merged stream as a union with one variant per key", function* () {
      type Sources = { n: Stream<number, void>; s: Stream<string, boolean> };
      expectTypeOf<Tagged<Sources>>().toEqualTypeOf<
        { key: "n"; value: number } | { key: "s"; value: string }
      >();

      const merged = merge({
        n: streamOf([1]),
        s: streamOf(gen(["x"], true)),
      });
      expectTypeOf(merged).toEqualTypeOf<
        Stream<{ key: "n"; value: number } | { key: "s"; value: string }, void>
      >();
    });

    it("types a record with string keys as a single variant", function* () {
      const sources: Record<string, Stream<number, void>> = {};
      expectTypeOf(merge(sources)).toEqualTypeOf<
        Stream<{ key: string; value: number }, void>
      >();
    });

    it("rejects numeric and symbol keys", function* () {
      const reject = () => {
        // @ts-expect-error a numeric key would not match its tag
        merge({ 0: streamOf([1]) });
        // @ts-expect-error a symbol key is invisible to Object.keys()
        merge({ [Symbol.iterator]: streamOf([1]) });
      };
      expect(reject).toBeInstanceOf(Function);
    });
  });
});

interface TestSource<T> {
  readonly stream: Stream<T, string>;
  send(value: T): Operation<void>;
  /**
   * Sends `value` and waits until a subscription asks for the next value,
   * which `merge` does only after it has read `value`.
   */
  sendAndWait(value: T): Operation<void>;
  fail(error: Error): Operation<void>;
  close(value: string): Operation<void>;
  /** Resolves the next time a subscription asks for a value. */
  nextPull(): Operation<void>;
  /** Resolves the next time a subscription is torn down. */
  nextRelease(): Operation<void>;
  /** Resolves once every subscription has read the close. */
  readonly closed: Operation<void>;
  readonly subscriptions: number;
  readonly active: number;
  readonly waiting: number;
}

type Command<T> = { value: T } | { error: Error };

/**
 * A source where every subscription gets its own buffer of what is sent
 * after it subscribed, and which reports subscriptions, teardowns and pulls.
 */
function createTestSource<T>(): TestSource<T> {
  const channel = createChannel<Command<T>, string>();
  const allClosed = withResolvers<void>();
  let pulls: (() => void)[] = [];
  let releases: (() => void)[] = [];
  let subscriptions = 0;
  let active = 0;
  let waiting = 0;
  let unclosed = 0;

  function nextPull(): Operation<void> {
    const pull = withResolvers<void>();
    pulls.push(pull.resolve);
    return pull.operation;
  }

  function nextRelease(): Operation<void> {
    const release = withResolvers<void>();
    releases.push(release.resolve);
    return release.operation;
  }

  return {
    stream: {
      *[Symbol.iterator]() {
        const subscription = yield* channel;
        subscriptions++;
        active++;
        unclosed++;
        yield* ensure(() => {
          active--;
          notify(releases);
          releases = [];
        });
        return {
          *next() {
            notify(pulls);
            pulls = [];
            waiting++;
            try {
              const result = yield* subscription.next();
              if (result.done) {
                unclosed--;
                if (unclosed === 0) {
                  allClosed.resolve();
                }
                return result;
              }
              if ("error" in result.value) {
                throw result.value.error;
              }
              return { done: false, value: result.value.value };
            } finally {
              waiting--;
            }
          },
        } satisfies Subscription<T, string>;
      },
    },
    send: (value) => channel.send({ value }),
    *sendAndWait(value) {
      const pulled = nextPull();
      yield* channel.send({ value });
      yield* pulled;
    },
    fail: (error) => channel.send({ error }),
    close: (value) => channel.close(value),
    nextPull,
    nextRelease,
    closed: allClosed.operation,
    get subscriptions() {
      return subscriptions;
    },
    get active() {
      return active;
    },
    get waiting() {
      return waiting;
    },
  };
}

/**
 * Resolves `waiters` on a microtask. Don't resolve them directly: on Effection
 * 3 that resumes the test inside the forwarder's step, and if the test then
 * exits, halting the still-running forwarder hangs.
 */
function notify(waiters: (() => void)[]): void {
  queueMicrotask(() => {
    for (const resolve of waiters) {
      resolve();
    }
  });
}

interface BusySource {
  readonly stream: Stream<number, never>;
  readonly pulls: number;
  readonly active: number;
}

/**
 * A source whose `next()` returns without waiting for its first `limit`
 * values and then waits forever. The limit keeps a regression that never lets
 * the consumer run from hanging the test or exhausting memory.
 */
function createBusySource(limit: number): BusySource {
  let pulls = 0;
  let active = 0;
  return {
    stream: {
      *[Symbol.iterator]() {
        active++;
        yield* ensure(() => {
          active--;
        });
        return {
          *next() {
            if (pulls >= limit) {
              yield* suspend();
            }
            return { done: false, value: pulls++ };
          },
        } satisfies Subscription<number, never>;
      },
    },
    get pulls() {
      return pulls;
    },
    get active() {
      return active;
    },
  };
}

function failOnSubscribe(
  error: Error,
  after?: Operation<void>,
): Stream<never, void> {
  return {
    *[Symbol.iterator]() {
      if (after) {
        yield* after;
      }
      throw error;
    },
  };
}

function* gen<T, TClose>(values: T[], close: TClose): Generator<T, TClose> {
  yield* values;
  return close;
}

function* drain<T>(
  subscription: Subscription<T, void>,
): Operation<{ values: T[]; result: IteratorResult<T, void> }> {
  const values: T[] = [];
  let result = yield* subscription.next();
  while (!result.done) {
    values.push(result.value);
    result = yield* subscription.next();
  }
  return { values, result };
}

function* take<T>(
  subscription: Subscription<T, void>,
  count: number,
): Operation<T[]> {
  const values: T[] = [];
  while (values.length < count) {
    const result = yield* subscription.next();
    if (result.done) {
      throw new Error(`closed after ${values.length} of ${count} values`);
    }
    values.push(result.value);
  }
  return values;
}

function valuesOf<
  I extends { key: string; value: unknown },
  K extends I["key"],
>(items: I[], key: K): Extract<I, { key: K }>["value"][] {
  return items
    .filter((item): item is Extract<I, { key: K }> => item.key === key)
    .map((item) => item.value);
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}

function* all(operations: Operation<void>[]): Operation<void> {
  for (const operation of operations) {
    yield* operation;
  }
}

/**
 * Runs `operation` as a separate root task so the test can observe it failing
 * without failing the test itself. Teardown halts the task unless its outcome
 * was observed, so it cannot outlive the test.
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

function* expectRejection(
  operation: Operation<unknown>,
  error: Error,
): Operation<void> {
  try {
    yield* operation;
  } catch (thrown) {
    expect(thrown).toBe(error);
    return;
  }
  throw new Error("expected the operation to fail");
}
