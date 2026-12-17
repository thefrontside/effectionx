import {
  type Operation,
  type Stream,
  createQueue,
  resource,
  sleep,
  spawn,
  withResolvers,
} from "effection";

type Sources = Record<string, Stream<unknown, unknown>>;
type StringKeyOf<R> = Extract<keyof R, string>;
type OnlyStringKeys<R> = Exclude<keyof R, string> extends never ? R : never;
type StreamValue<S> = S extends Stream<infer T, unknown> ? T : never;

/**
 * The items of a {@link merge}d stream: one `{ key, value }` variant per
 * source, where `value` has that source's item type. Checking `key` narrows
 * `value`.
 */
export type Tagged<R extends Sources> = {
  [K in StringKeyOf<R>]: { key: K; value: StreamValue<R[K]> };
}[StringKeyOf<R>];

/**
 * Merges a record of named streams into one stream of `{ key, value }` items,
 * where `key` names the source that produced `value`.
 *
 * Subscribing to the merged stream starts subscribing to the sources in
 * `Object.keys()` order and returns only once every source is subscribed. A
 * source that waits while subscribing lets the next one start, so sources can
 * finish subscribing in any order. Values that a `Channel` or `Signal` source
 * sends after the merged subscription is returned are therefore delivered,
 * even before the first `next()` call.
 * Each subscription to the merged stream subscribes to the sources again and
 * has its own buffer.
 *
 * Values from one source arrive in the order that source produced them.
 * Across sources, values arrive in the order they were read from their
 * sources, with no fairness guarantee: a source that already has values
 * buffered is read until it has to wait, so its values can arrive ahead of
 * values that other sources produced in the meantime.
 *
 * Every source is read as fast as it produces, whether or not anything is
 * calling `next()`, and the values wait in an unbounded buffer. There is no
 * backpressure: a source that outruns the consumer grows memory without limit.
 * A source whose `next()` returns without waiting is still read in bursts:
 * after every 64 values its reader lets pending microtasks run, including the
 * consumer, and after every 1024 values it waits for a macrotask so that
 * timers and I/O also run.
 *
 * The merged stream closes with `undefined` once every source has closed and
 * every buffered value has been delivered. The sources' close values are
 * discarded. An empty record gives a stream that is already closed.
 *
 * If a source throws, whether while subscribing or from `next()`, the error
 * is not delivered as an item and does not close the merged stream. Instead,
 * the other sources are torn down and the error fails the scope that
 * subscribed to the merged stream, halting that scope's other work too.
 *
 * Each source is read by its own task, which belongs to the merged
 * subscription. A source's subscription is torn down as soon as that source
 * closes, while the others stay open. Any that remain are halted and torn
 * down when the scope that subscribed exits, including when an `each()` loop
 * over the merged stream ends early.
 *
 * @example
 * ```typescript
 * import { merge } from "@effectionx/stream-helpers";
 * import { each, type Operation, type Stream } from "effection";
 *
 * function* report(
 *   progress: Stream<number, void>,
 *   logs: Stream<string, void>,
 * ): Operation<void> {
 *   for (const item of yield* each(merge({ progress, logs }))) {
 *     if (item.key === "progress") {
 *       console.log(`${item.value.toFixed(0)}%`); // value: number
 *     } else {
 *       console.log(item.value); // value: string
 *     }
 *     yield* each.next();
 *   }
 * }
 * ```
 *
 * @param sources - The streams to merge, by name. Keys must be strings;
 * numeric and symbol keys are rejected by the type checker.
 * @returns A stream of `{ key, value }` items that closes with `undefined`
 * after every source has closed.
 */
export function merge<const R extends Sources>(
  sources: OnlyStringKeys<R>,
): Stream<Tagged<R>, void> {
  return resource(function* (provide) {
    const queue = createQueue<Tagged<R>, void>();
    const keys = Object.keys(sources) as StringKeyOf<R>[];
    const subscribed: Operation<void>[] = [];

    let open = keys.length;
    if (open === 0) {
      queue.close();
    }
    for (const key of keys) {
      const ready = withResolvers<void>();
      subscribed.push(ready.operation);
      yield* spawn(function* () {
        const subscription = yield* (sources as R)[key];
        // Don't resolve, add or close from the forwarder's own step. On
        // Effection 3 that resumes the waiter synchronously, and if the waiter
        // then exits the subscribing scope, halting this still-running
        // forwarder hangs. Microtasks run in order, so values stay in order
        // and the close comes after them.
        queueMicrotask(ready.resolve);
        let read = 0;
        let next = yield* subscription.next();
        while (!next.done) {
          const item = { key, value: next.value } as Tagged<R>;
          queueMicrotask(() => queue.add(item));
          // A source whose `next()` never waits would otherwise keep the
          // consumer, and then timers and I/O, from ever running.
          read++;
          if (read % EVENT_LOOP_BURST === 0) {
            yield* sleep(0);
          } else if (read % MICROTASK_BURST === 0) {
            yield* nextMicrotask();
          }
          next = yield* subscription.next();
        }
        open--;
        if (open === 0) {
          queueMicrotask(() => queue.close());
        }
      });
    }

    // Don't provide before every source is subscribed: `spawn()` may not have
    // started the forwarders yet, and a `Channel` or `Signal` source drops
    // what is sent before its subscription exists.
    for (const operation of subscribed) {
      yield* operation;
    }
    yield* provide({ next: () => queue.next() });
  });
}

const MICROTASK_BURST = 64;
const EVENT_LOOP_BURST = 1024;

function* nextMicrotask(): Operation<void> {
  const { operation, resolve } = withResolvers<void>();
  queueMicrotask(resolve);
  yield* operation;
}
