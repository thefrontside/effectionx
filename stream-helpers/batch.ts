/*!
 * Adapted from effectiony's `src/batch.ts` at revision
 * d29fe223f5d6e22d7b495e1cefa14f51df9442ae:
 * https://github.com/ludios/effectiony/blob/d29fe223f5d6e22d7b495e1cefa14f51df9442ae/src/batch.ts
 *
 * The MIT License (MIT)
 *
 * Copyright (c) 2026 Ivan Kozik
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { timebox } from "@effectionx/timebox";
import {
  type Operation,
  type Scope,
  type Stream,
  type Subscription,
  type Task,
  resource,
  useScope,
} from "effection";

type RequireAtLeastOne<T, Keys extends keyof T = keyof T> = Pick<
  T,
  Exclude<keyof T, Keys>
> &
  {
    [K in Keys]-?: Required<Pick<T, K>> & Partial<Pick<T, Exclude<Keys, K>>>;
  }[Keys];

export interface BatchOptions {
  /**
   * Emit the current batch once this many milliseconds have elapsed since its
   * first item arrived. Must be a finite number `>= 0`.
   */
  readonly maxTime: number;
  /**
   * Emit the current batch once it holds this many items. Must be an integer
   * `>= 1`.
   */
  readonly maxSize: number;
}

interface Pulled<T> {
  readonly result: IteratorResult<T, never>;
  readonly arrivedAt: DOMHighResTimeStamp;
}

/**
 * Groups items from a source stream that never closes into batches. A batch is
 * emitted when `maxSize` items have been collected or when `maxTime`
 * milliseconds have elapsed since the batch's first item arrived, whichever
 * comes first. At least one of the two options is required.
 *
 * The first item of every batch is awaited without a deadline, so an idle
 * source never produces an empty batch or ends the batched stream. `maxTime`
 * only bounds how long a batch that has already started waits for more items.
 * An item "arrives" when the source subscription's `next()` resolves it, not
 * when a producer enqueued it.
 *
 * When a batch is emitted because `maxTime` elapsed, the source pull that was
 * waiting for the next item is kept rather than halted. Its item opens the
 * following batch, and that batch's `maxTime` is measured from the item's
 * arrival, even if the consumer asked for the batch later. If that deadline
 * has already passed when the batch is requested, the carried item is emitted
 * immediately as a one-item batch. The batched stream therefore reads at most
 * one item ahead of its consumer.
 *
 * Source pulls belong to the scope that subscribed to the batched stream, not
 * to an individual `next()` call:
 *
 * - Halting a `next()` call, for example by racing it against a timeout, does
 *   not halt the source pull it was waiting on. That pull carries over to the
 *   following `next()` call. Items already collected into the halted call's
 *   partial batch are lost.
 * - When the subscribing scope exits, the in-flight source pull is halted and
 *   any item read ahead but not yet delivered in a batch is lost.
 * - If the source throws during a pull, including a read-ahead pull that no
 *   `next()` call is waiting on, the error fails the subscribing scope and
 *   halts its other child tasks.
 *
 * Like any Effection subscription, a batched subscription has a single
 * consumer: call `next()` again only after the previous call has returned or
 * been halted. Concurrent `next()` calls on the same subscription are not
 * supported.
 *
 * The source is typed `Stream<T, never>`, so closing is a contract violation:
 * `next()` throws instead of ending the batched stream.
 *
 * @example
 * ```typescript
 * import { batch } from "@effectionx/stream-helpers";
 * import { each, type Operation, type Stream } from "effection";
 *
 * function* logBatches(events: Stream<string, never>): Operation<void> {
 *   const batched = batch({ maxSize: 100, maxTime: 1000 })(events);
 *   for (const items of yield* each(batched)) {
 *     console.log(items); // up to 100 events, at most ~1s after the first
 *     yield* each.next();
 *   }
 * }
 * ```
 *
 * @param options - The options for the batch.
 * @param options.maxTime - Milliseconds after a batch's first item arrives
 * before the batch is emitted. Finite and `>= 0`.
 * @param options.maxSize - Number of items at which a batch is emitted. An
 * integer `>= 1`.
 * @returns A function mapping a source stream to a stream of batches.
 * @throws {RangeError} If neither option is given or either option is out of
 * range.
 */
export function batch(
  options: RequireAtLeastOne<BatchOptions>,
): <T>(stream: Stream<T, never>) => Stream<Readonly<T[]>, never> {
  const { maxTime, maxSize } = validateOptions(options);

  return <T>(stream: Stream<T, never>): Stream<Readonly<T[]>, never> => ({
    *[Symbol.iterator]() {
      const subscription = yield* stream;
      // Don't run pulls directly in the subscribing scope. A consumer spawned
      // there after subscribing is torn down after its pending pull, and on
      // Effection 3 awaiting that halted pull fails with `Error("halted")`.
      // This scope exists from subscription time, so it is torn down later.
      const pullScope = yield* useChildScope();
      let inFlight: Task<Pulled<T>> | undefined;

      // Don't spawn pulls from the task calling `next()`: halting that call
      // would halt the source pull with it. `pullScope.run()` returns
      // synchronously, so `inFlight` is set before a halt can land and orphan
      // the pull, dropping its item.
      function pull(): Task<Pulled<T>> {
        if (!inFlight) {
          inFlight = pullScope.run(() => pullWithArrival(subscription));
        }
        return inFlight;
      }

      function* receive(task: Task<Pulled<T>>): Operation<Pulled<T>> {
        const pulled = yield* task;
        inFlight = undefined;
        return pulled;
      }

      return {
        *next(): Operation<IteratorResult<Readonly<T[]>, never>> {
          const first = yield* receive(pull());
          const items: T[] = [valueOf(first)];
          const deadline =
            maxTime === undefined ? undefined : first.arrivedAt + maxTime;

          while (maxSize === undefined || items.length < maxSize) {
            if (deadline === undefined) {
              items.push(valueOf(yield* receive(pull())));
              continue;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) {
              break;
            }
            const task = pull();
            const outcome = yield* timebox(remaining, () => receive(task));
            if (outcome.timeout) {
              break;
            }
            items.push(valueOf(outcome.value));
          }

          return { done: false, value: items };
        },
      };
    },
  });
}

function validateOptions(
  options: Partial<BatchOptions>,
): Partial<BatchOptions> {
  const { maxTime, maxSize } = options;
  if (maxTime === undefined && maxSize === undefined) {
    throw new RangeError(
      "batch: at least one of maxTime or maxSize is required",
    );
  }
  if (maxTime !== undefined && !(Number.isFinite(maxTime) && maxTime >= 0)) {
    throw new RangeError(
      `batch: maxTime must be a finite number >= 0, got ${maxTime}`,
    );
  }
  if (maxSize !== undefined && !(Number.isInteger(maxSize) && maxSize >= 1)) {
    throw new RangeError(
      `batch: maxSize must be an integer >= 1, got ${maxSize}`,
    );
  }
  return { maxTime, maxSize };
}

function useChildScope(): Operation<Scope> {
  return resource(function* (provide) {
    yield* provide(yield* useScope());
  });
}

function* pullWithArrival<T>(
  subscription: Subscription<T, never>,
): Operation<Pulled<T>> {
  const result = yield* subscription.next();
  return { result, arrivedAt: performance.now() };
}

function valueOf<T>(pulled: Pulled<T>): T {
  if (pulled.result.done) {
    throw new Error(
      "batch: source stream closed unexpectedly; a Stream<T, never> must not close",
    );
  }
  return pulled.result.value;
}
