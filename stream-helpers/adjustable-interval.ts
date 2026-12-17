import {
  type Operation,
  type Stream,
  race,
  sleep,
  withResolvers,
} from "effection";

/**
 * A stream of ticks whose spacing can be changed while it runs. Created by
 * {@link adjustableInterval}.
 */
export interface AdjustableInterval extends Stream<void, never> {
  /**
   * The spacing between ticks in milliseconds, shared by every subscription.
   *
   * It may be set from anywhere, including outside any operation. Reading it
   * returns the new value as soon as it is assigned. Waiting subscriptions are
   * notified on the next microtask, never inside the setter, so several
   * assignments in a row are seen as one change to the last value. A notified
   * subscription reschedules its next tick to its last tick (or its start,
   * before the first tick) plus the new delay, and ticks then if that moment
   * has already passed. A subscription that is not waiting uses the new delay
   * on its next `next()` call. Setting the current value again does nothing.
   *
   * @throws {RangeError} If the value is not a finite number from 1 to
   * 2147483647. The previous delay is kept.
   */
  delay: number;
}

// Timers clamp delays below 1ms up to 1ms, and overflow delays above this to
// 1ms, so the stream would silently tick at the wrong rate.
const MIN_DELAY = 1;
const MAX_DELAY = 2_147_483_647;

/**
 * Creates a stream of evenly spaced ticks whose spacing can be changed while
 * it runs, for example to poll quickly while something is happening and back
 * off when it goes quiet. Effection's `interval()` fixes its rate for the life
 * of the stream.
 *
 * Ticks carry no value, and the stream never closes. Each subscription keeps
 * its own schedule: its first tick comes `delay` milliseconds after it
 * subscribes, and each later tick `delay` milliseconds after the previous tick
 * was emitted. Ticks are not aligned to a fixed grid, so a consumer that pulls
 * slower than `delay` gets one tick per `next()` call, emitted immediately,
 * and never a burst of missed ticks. All subscriptions read the one shared
 * {@link AdjustableInterval.delay}.
 *
 * The only timer is created inside a waiting `next()` call and belongs to the
 * scope executing that call. It is cleared when the call returns or when that
 * scope halts it. Halting a `next()` call does not move the subscription's
 * schedule: the following call waits for the same tick.
 *
 * @example
 * ```typescript
 * import { adjustableInterval } from "@effectionx/stream-helpers";
 * import { each, type Operation } from "effection";
 *
 * function* poll(check: () => Operation<boolean>): Operation<void> {
 *   const ticks = adjustableInterval(1000);
 *   for (const _ of yield* each(ticks)) {
 *     const busy = yield* check();
 *     ticks.delay = busy ? 100 : 5000;
 *     yield* each.next();
 *   }
 * }
 * ```
 *
 * @param delay - Initial milliseconds between ticks. A finite number from 1
 * to 2147483647.
 * @returns A stream of ticks with a settable `delay`.
 * @throws {RangeError} If `delay` is out of range.
 */
export function adjustableInterval(delay: number): AdjustableInterval {
  let current = validateDelay(delay);
  let changed = withResolvers<void>();
  let notifying = false;

  return {
    get delay(): number {
      return current;
    },

    set delay(ms: number) {
      validateDelay(ms);
      if (ms === current) {
        return;
      }
      current = ms;
      // Don't resolve inside the setter. Resolving can resume waiters
      // synchronously, in the caller's stack, so they would tick on an
      // intermediate value of several sets made in a row.
      if (!notifying) {
        notifying = true;
        queueMicrotask(() => {
          notifying = false;
          const { resolve } = changed;
          changed = withResolvers<void>();
          resolve();
        });
      }
    },

    *[Symbol.iterator]() {
      let last = performance.now();
      return {
        *next(): Operation<IteratorResult<void, never>> {
          while (true) {
            // Read `changed` together with `current`, not when the race
            // starts. Whether a change can land in between depends on when
            // Effection starts the race's children; a resolver read here is
            // already resolved by such a change, so it is never missed.
            const { operation: delayChanged } = changed;
            const now = performance.now();
            const remaining = last + current - now;
            if (remaining <= 0) {
              last = now;
              return { done: false, value: undefined };
            }
            yield* race([sleep(remaining), delayChanged]);
          }
        },
      };
    },
  };
}

function validateDelay(ms: number): number {
  if (!(Number.isFinite(ms) && ms >= MIN_DELAY && ms <= MAX_DELAY)) {
    throw new RangeError(
      `adjustableInterval: delay must be a finite number of milliseconds from ${MIN_DELAY} to ${MAX_DELAY}, got ${ms}`,
    );
  }
  return ms;
}
