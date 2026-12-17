import { describe, it } from "@effectionx/vitest";
import {
  type Operation,
  type Stream,
  type Subscription,
  call,
  each,
  ensure,
  spawn,
  suspend,
} from "effection";
import { expect } from "expect";
import { vi } from "vitest";

import { adjustableInterval } from "./adjustable-interval.ts";

describe("adjustableInterval", () => {
  describe("steady rate", () => {
    it("ticks one delay after subscribing, then once per delay", function* () {
      const start = yield* useFakeTime();
      const ticks = yield* recordTicks(adjustableInterval(100), start);

      yield* advance(99);
      expect(ticks).toEqual([]);

      yield* advance(1);
      expect(ticks).toEqual([100]);

      yield* advance(200);
      expect(ticks).toEqual([100, 200, 300]);
    });

    it("emits ticks without a value", function* () {
      yield* useFakeTime();
      const subscription = yield* adjustableInterval(10);
      const tick = yield* nextTick(subscription);
      yield* advance(10);
      expect(tick.result).toEqual({ done: false, value: undefined });
    });

    it("gives a slow consumer one immediate tick per pull, never a burst", function* () {
      const start = yield* useFakeTime();
      const subscription = yield* adjustableInterval(100);

      yield* advance(350);
      const overdue = yield* nextTick(subscription);
      yield* advance(0);
      expect(overdue.at).toBe(start + 350);

      const following = yield* nextTick(subscription);
      yield* advance(99);
      expect(following.at).toBeUndefined();
      yield* advance(1);
      expect(following.at).toBe(start + 450);
    });
  });

  describe("changing the delay", () => {
    it("uses a delay set before subscribing", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(1000);
      interval.delay = 50;
      const ticks = yield* recordTicks(interval, start);

      yield* advance(100);
      expect(ticks).toEqual([50, 100]);
    });

    it("applies a delay set between pulls to the next pull", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const subscription = yield* interval;

      const first = yield* nextTick(subscription);
      yield* advance(100);
      expect(first.at).toBe(start + 100);

      interval.delay = 30;
      yield* advance(10);
      const second = yield* nextTick(subscription);
      yield* advance(19);
      expect(second.at).toBeUndefined();
      yield* advance(1);
      expect(second.at).toBe(start + 130);
    });

    it("shortens a pending wait, measured from subscribing", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(1000);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(30);
      interval.delay = 60;
      yield* advance(29);
      expect(ticks).toEqual([]);
      yield* advance(1);
      expect(ticks).toEqual([60]);
    });

    it("shortens a pending wait, measured from the last tick", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(150);
      expect(ticks).toEqual([100]);
      interval.delay = 70;
      yield* advance(20);
      expect(ticks).toEqual([100, 170]);
    });

    it("ticks at once when the new delay has already elapsed", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(1000);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(50);
      interval.delay = 10;
      expect(ticks).toEqual([]);
      yield* advance(0);
      expect(ticks).toEqual([50]);

      yield* advance(10);
      expect(ticks).toEqual([50, 60]);
    });

    it("postpones a pending tick past its original deadline", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(200);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(50);
      interval.delay = 5000;
      yield* advance(4949);
      expect(ticks).toEqual([]);
      yield* advance(1);
      expect(ticks).toEqual([5000]);
    });

    it("lengthening after a tick spaces later ticks by the new delay", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(30);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(60);
      expect(ticks).toEqual([30, 60]);
      interval.delay = 500;
      yield* advance(1000);
      expect(ticks).toEqual([30, 60, 560, 1060]);
    });

    it("follows only the last of several changes made at once", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(5000);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(20);
      interval.delay = 1000;
      interval.delay = 10;
      interval.delay = 60;
      yield* advance(0);
      expect(ticks).toEqual([]);
      yield* advance(40);
      expect(ticks).toEqual([60]);
    });

    it("follows each of several changes during one wait", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(1000);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(10);
      interval.delay = 500;
      yield* advance(10);
      interval.delay = 2000;
      yield* advance(10);
      interval.delay = 300;
      yield* advance(269);
      expect(ticks).toEqual([]);
      yield* advance(1);
      expect(ticks).toEqual([300]);
    });

    it("does not disturb a pending wait when set to the current delay", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(40);
      interval.delay = 100;
      expect(interval.delay).toBe(100);
      yield* advance(60);
      expect(ticks).toEqual([100]);
    });

    it("retimes a pending wait when set outside any operation", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(5000);
      const ticks = yield* recordTicks(interval, start);

      setTimeout(() => {
        interval.delay = 30;
      }, 20);
      yield* advance(30);
      expect(ticks).toEqual([30]);
    });

    it("follows only the last of several changes made outside any operation", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(5000);
      const ticks = yield* recordTicks(interval, start);

      let ticksDuringSets: number[] | undefined;
      setTimeout(() => {
        interval.delay = 1000;
        interval.delay = 10;
        ticksDuringSets = [...ticks];
        interval.delay = 60;
      }, 20);
      yield* advance(20);
      expect(ticksDuringSets).toEqual([]);
      expect(ticks).toEqual([]);
      yield* advance(40);
      expect(ticks).toEqual([60]);
    });
  });

  describe("multiple subscriptions", () => {
    it("keeps an independent schedule per subscription", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const first = yield* recordTicks(interval, start);
      yield* advance(30);
      const second = yield* recordTicks(interval, start);

      yield* advance(200);
      expect(first).toEqual([100, 200]);
      expect(second).toEqual([130, 230]);
    });

    it("retimes every waiting subscription with one change", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(1000);
      const first = yield* recordTicks(interval, start);
      yield* advance(20);
      const second = yield* recordTicks(interval, start);
      yield* advance(20);

      interval.delay = 30;
      yield* advance(0);
      expect(first).toEqual([40]);
      expect(second).toEqual([]);

      yield* advance(10);
      expect(first).toEqual([40]);
      expect(second).toEqual([50]);
    });

    it("does not slow other subscriptions down for a slow consumer", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const slow = yield* interval;
      const fast = yield* recordTicks(interval, start);

      yield* advance(300);
      const late = yield* nextTick(slow);
      yield* advance(0);
      expect(late.at).toBe(start + 300);
      expect(fast).toEqual([100, 200, 300]);
    });
  });

  describe("cancellation and cleanup", () => {
    it("keeps the schedule when a waiting next() is halted", function* () {
      const start = yield* useFakeTime();
      const subscription = yield* adjustableInterval(100);

      const halted = yield* spawn(() => subscription.next());
      yield* advance(50);
      yield* halted.halt();

      yield* advance(10);
      const tick = yield* nextTick(subscription);
      yield* advance(39);
      expect(tick.at).toBeUndefined();
      yield* advance(1);
      expect(tick.at).toBe(start + 100);
    });

    it("still retimes other subscriptions after one is halted while waiting", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(5000);
      const doomed = yield* spawn(function* () {
        for (const _ of yield* each(interval)) {
          yield* each.next();
        }
      });
      const survivor = yield* recordTicks(interval, start);

      yield* advance(20);
      yield* doomed.halt();
      interval.delay = 30;
      yield* advance(10);
      expect(survivor).toEqual([30]);
    });

    it("holds no timer while no next() call is waiting", function* () {
      yield* useFakeTime();
      const baseline = vi.getTimerCount();
      const subscription = yield* adjustableInterval(100);
      expect(vi.getTimerCount()).toBe(baseline);

      yield* nextTick(subscription);
      yield* advance(0);
      expect(vi.getTimerCount()).toBe(baseline + 1);

      yield* advance(100);
      expect(vi.getTimerCount()).toBe(baseline);
    });

    it("clears the timer when a waiting next() is halted", function* () {
      yield* useFakeTime();
      const baseline = vi.getTimerCount();
      const subscription = yield* adjustableInterval(100);

      const waiting = yield* spawn(() => subscription.next());
      yield* advance(0);
      expect(vi.getTimerCount()).toBe(baseline + 1);

      yield* waiting.halt();
      expect(vi.getTimerCount()).toBe(baseline);
    });

    it("clears every timer when the subscribing scope exits", function* () {
      const start = yield* useFakeTime();
      const baseline = vi.getTimerCount();
      const interval = adjustableInterval(100);
      const owner = yield* spawn(function* () {
        yield* recordTicks(interval, start);
        yield* recordTicks(interval, start);
        yield* suspend();
      });

      yield* advance(150);
      expect(vi.getTimerCount()).toBe(baseline + 2);

      yield* owner.halt();
      expect(vi.getTimerCount()).toBe(baseline);
      interval.delay = 10;
      yield* advance(1000);
      expect(vi.getTimerCount()).toBe(baseline);
    });

    it("leaves no timer behind after a change wakes a waiting subscription", function* () {
      const start = yield* useFakeTime();
      const baseline = vi.getTimerCount();
      const interval = adjustableInterval(1000);
      const subscription = yield* interval;

      const tick = yield* nextTick(subscription);
      yield* advance(10);
      interval.delay = 500;
      interval.delay = 200;
      yield* advance(0);
      expect(vi.getTimerCount()).toBe(baseline + 1);

      yield* advance(190);
      expect(tick.at).toBe(start + 200);
      expect(vi.getTimerCount()).toBe(baseline);
    });
  });

  describe("validation", () => {
    const invalid = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
      0.5,
      Number.MIN_VALUE,
      2_147_483_648,
      "100" as unknown as number,
    ];

    it("rejects an initial delay outside 1 to 2147483647 ms", function* () {
      for (const delay of invalid) {
        expect(() => adjustableInterval(delay)).toThrow(RangeError);
      }
      expect(() => adjustableInterval(0)).toThrow(
        "adjustableInterval: delay must be a finite number of milliseconds from 1 to 2147483647, got 0",
      );
    });

    it("accepts the bounds and fractional delays", function* () {
      expect(adjustableInterval(1).delay).toBe(1);
      expect(adjustableInterval(2_147_483_647).delay).toBe(2_147_483_647);
      expect(adjustableInterval(62.5).delay).toBe(62.5);
    });

    it("keeps the previous delay and schedule when a set is rejected", function* () {
      const start = yield* useFakeTime();
      const interval = adjustableInterval(100);
      const ticks = yield* recordTicks(interval, start);

      yield* advance(50);
      for (const delay of invalid) {
        expect(() => {
          interval.delay = delay;
        }).toThrow(RangeError);
        expect(interval.delay).toBe(100);
      }
      yield* advance(49);
      expect(ticks).toEqual([]);
      yield* advance(1);
      expect(ticks).toEqual([100]);
    });
  });
});

function* useFakeTime(): Operation<number> {
  vi.useFakeTimers();
  yield* ensure(() => {
    vi.useRealTimers();
  });
  return performance.now();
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

function* recordTicks(
  stream: Stream<void, never>,
  start: number,
): Operation<number[]> {
  const subscription = yield* stream;
  const ticks: number[] = [];
  yield* spawn(function* () {
    while (true) {
      yield* subscription.next();
      ticks.push(performance.now() - start);
    }
  });
  return ticks;
}

interface PendingTick {
  result?: IteratorResult<void, never>;
  at?: number;
}

function* nextTick(
  subscription: Subscription<void, never>,
): Operation<PendingTick> {
  const pending: PendingTick = {};
  yield* spawn(function* () {
    pending.result = yield* subscription.next();
    pending.at = performance.now();
  });
  return pending;
}
