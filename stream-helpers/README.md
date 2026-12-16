# Stream Helpers

A collection of type-safe stream helpers built on top of
[Effection](https://github.com/thefrontside/effection) for efficient and
controlled stream processing.

## Included Helpers

### Filter

The `filter` helper narrows a stream by only passing through items that match a
predicate.

```typescript
import { filter } from "@effectionx/stream-helpers";
import { each } from "effection";

// Example: Synchronous filtering
function* syncExample(source: Stream<number, unknown>) {	

  const gt5 = filter<number>(function* (x) { return x > 5 });

  for (const value of yield* each(gt5(stream))) {
    console.log(value); // Only values > 5
    yield* each.next();
  }
};

// Example: Asynchronous filtering
function* asyncExample(source: Stream<number, unknown>) {

  const evensOf = filter<number>(function* (x) {
    yield* sleep(100); // Simulate async operation
    return x % 2 === 0; // Keep only even numbers
  });

  for (const value of yield* each(evensOf(stream))) {
    console.log(value); // Only even numbers
    yield* each.next();
  }
});
```

### Map

The `map` helper transforms each item in a stream using a provided function.
This is useful for data transformation operations where you need to process each
item individually.

```typescript
import { map } from "@effectionx/stream-helpers";
import { each } from "effection";

function* example(stream: Stream<number, unknown>) {
  const double = map<number>(function* (x) {
    return x * 2;
  });

  for (const value of yield* each(double(stream))) {
    console.log(value); // Each value is doubled
    yield* each.next();
  }
}
```

### Reduce

The `reduce` helper transforms each item in a stream by applying it to
an accumulated value.

```typescript
import { reduce } from "@effectionx/stream-helpers";
import { each } from "effection";

function* example(stream: Stream<number, unknown>) {
  let sum = reduce(function* (total: number, current: number) {
    return total + current;
  }, 0);

  for (let value of yield* each(sum(streamOf([1,2,3]))) {
    console.log(value) // logs 1 -> 3 -> 6
    yield* each.next();
  }
}
```

### Batch

The `batch` helper groups items from a source stream that never closes
(`Stream<T, never>`) into arrays. A batch is emitted when it holds `maxSize`
items or when `maxTime` milliseconds have passed since its first item arrived,
whichever comes first. At least one of the two options is required.

```typescript
import { batch } from "@effectionx/stream-helpers";
import { each, type Operation, type Stream } from "effection";

// Example: Batch by size
function* exampleBySize(source: Stream<number, never>): Operation<void> {
  const byThree = batch({ maxSize: 3 });

  for (const items of yield* each(byThree(source))) {
    console.log(items); // [1, 2, 3], [4, 5, 6], ...
    yield* each.next();
  }
}

// Example: Batch by time
function* exampleByTime(source: Stream<number, never>): Operation<void> {
  const batched = batch({ maxTime: 1000 })(source);

  for (const items of yield* each(batched)) {
    console.log(items); // Items that arrived within 1s of the batch's first item
    yield* each.next();
  }
}

// Example: Combined batching
function* exampleCombined(source: Stream<number, never>): Operation<void> {
  const batched = batch({
    maxSize: 5,
    maxTime: 1000,
  });

  for (const items of yield* each(batched(source))) {
    console.log(items); // Up to 5 items, at most 1s after the first
    yield* each.next();
  }
}
```

How `batch` behaves:

- **Idle sources:** the first item of every batch is awaited with no deadline.
  An idle source never produces an empty batch and never ends the batched
  stream. `maxTime` only limits how long a batch that has started waits for
  more items.
- **Arrival time:** an item arrives when the source subscription's `next()`
  delivers it, not when a producer enqueued it.
- **Read-ahead:** when a batch is emitted because `maxTime` elapsed, the source
  pull waiting for the next item is kept. Its item opens the next batch, and
  that batch's `maxTime` is measured from the item's arrival, even if you ask
  for the batch later. If that deadline has already passed, the carried item is
  emitted immediately as a one-item batch. The batched stream reads at most one
  item ahead.
- **Cancellation:** source pulls belong to the scope that subscribed to the
  batched stream, not to a single `next()` call. Halting a `next()` call (for
  example, racing it against a timeout) does not halt the source pull; the next
  call picks it up. Items already collected into the halted call's partial
  batch are lost.
- **Cleanup:** when the subscribing scope exits, the in-flight source pull is
  halted. An item that was read ahead but not yet delivered in a batch is lost.
- **Source errors:** if the source throws during a pull, including a read-ahead
  pull that no `next()` call is waiting on, the error fails the scope that
  subscribed and halts its other child tasks.
- **One consumer per subscription:** like any Effection subscription, call
  `next()` again only after the previous call has returned or been halted.
  Concurrent `next()` calls on the same subscription are not supported. Each
  subscription to the batched stream (for example, each `each()` loop) gets its
  own independent batching state.
- **Unexpected close:** if a source typed `Stream<T, never>` closes anyway,
  `next()` throws instead of ending the batched stream.
- **Options:** `maxTime` must be a finite number `>= 0`; with `maxTime: 0`
  every item is emitted in its own batch. `maxSize` must be an integer `>= 1`.
  `batch()` throws a `RangeError` for any other value.

#### Changes in 0.9.0

`batch` was rewritten based on `src/batch.ts` from
[effectiony](https://github.com/ludios/effectiony/blob/d29fe223f5d6e22d7b495e1cefa14f51df9442ae/src/batch.ts)
(MIT, Copyright (c) 2026 Ivan Kozik). The license notice ships in
`dist/batch.js`. Behavior that changed:

- An idle source no longer ends the batched stream. Previously, if no item
  arrived within `maxTime` after a batch that ended on `maxTime`, the pending
  source pull was halted and the stream returned `done`.
- `maxTime` is measured from the arrival of the batch's first item, not from
  the `next()` call.
- Halting a `next()` call no longer halts or orphans the source pull.
- A source that closes makes `next()` throw. Previously the last partial batch
  was emitted and the stream ended.
- `maxTime: 0` now emits one item per batch. Previously `0` disabled the time
  limit.
- Invalid options throw a `RangeError` when `batch()` is called.

### Valve

Allows to apply backpressure to the source stream to prevent overwhelming the
downstream consumer. This is useful with any stream that generates items faster
than the consumer can consume them. It was originally designed for use with
Kafka where the producer can cause the service to run out of memory when the
producer produces many faster than the consumer to process the messages. It can
be used as a buffer for any infinite stream.

```typescript
import { valve } from "@effectionx/stream-helpers";
import { each } from "effection";

function* example() {
  const regulated = valve({
    // buffer size threshold when close operation will invoked
    closeAt: 1000,
    *close() {
      // pause the source stream
    },

    // buffer size threshold when open operation will be invoked
    openAt: 100,
    *open() {
      // resume the source stream
    },
  })(stream);

  for (const value of yield* each(regulated)) {
    console.log(value);
    yield* each.next();
  }
}
```

### Drain

The `drain` helper exhausts a stream, discarding all yielded values, and returns
the close value. This is useful when you only care about the final result of a
stream, not the intermediate values.

```typescript
import { drain } from "@effectionx/stream-helpers";

function* example() {
  // Get the response from a request channel (ignoring any progress)
  const channel = yield* transport.send(request);
  const response = yield* drain(channel);
  console.log(response); // The close value
}
```

### First

The `first` helper returns the first value yielded by a stream, or `undefined`
if the stream closes without yielding any values. Use `first.expect()` to throw
an error instead of returning `undefined`.

```typescript
import { first } from "@effectionx/stream-helpers";
import { streamOf } from "@effectionx/stream-helpers";

function* example() {
  const stream = streamOf([1, 2, 3]);
  const value = yield* first(stream);
  console.log(value); // 1

  const empty = streamOf([]);
  const none = yield* first(empty);
  console.log(none); // undefined

  // Use first.expect() to throw if stream is empty
  const required = yield* first.expect(stream); // throws if empty
}
```

### Last

The `last` helper returns the last value yielded by a stream, or `undefined`
if the stream closes without yielding any values. It exhausts the entire stream
to find the last value. Use `last.expect()` to throw an error instead of
returning `undefined`.

```typescript
import { last } from "@effectionx/stream-helpers";
import { streamOf } from "@effectionx/stream-helpers";

function* example() {
  const stream = streamOf([1, 2, 3]);
  const value = yield* last(stream);
  console.log(value); // 3

  const empty = streamOf([]);
  const none = yield* last(empty);
  console.log(none); // undefined

  // Use last.expect() to throw if stream is empty
  const required = yield* last.expect(stream); // throws if empty
}
```

### Take

The `take` helper creates a stream transformer that yields the first `n` values
from the source stream, then closes with the last taken value.

```typescript
import { take, forEach, streamOf } from "@effectionx/stream-helpers";
import { pipe } from "remeda";

function* example() {
  const stream = streamOf([1, 2, 3, 4, 5]);
  // yields 1, 2, then closes with 3
  const closeValue = yield* forEach(function* (value) {
    console.log(value); // 1, then 2
  }, take(3)(stream));
  console.log(closeValue); // 3
}

// Works with pipe
const limited = pipe(source, take(3));
```

### TakeWhile

The `takeWhile` helper creates a stream transformer that yields values while
the predicate returns true. When the predicate returns false, the stream closes
immediately (the failing value is not included).

```typescript
import { takeWhile, forEach, streamOf } from "@effectionx/stream-helpers";
import { pipe } from "remeda";

function* example() {
  const stream = streamOf([1, 2, 3, 4, 5]);
  // yields 1, 2 (stops when value >= 3)
  yield* forEach(function* (value) {
    console.log(value); // 1, then 2
  }, takeWhile((x) => x < 3)(stream));
}

// Works with pipe
const filtered = pipe(source, takeWhile((x) => x.isValid));
```

### TakeUntil

The `takeUntil` helper creates a stream transformer that yields values until
the predicate returns true. When the predicate matches, the stream closes with
the matching value. This is useful for "iterate until a condition is met"
patterns.

```typescript
import { takeUntil, forEach } from "@effectionx/stream-helpers";
import { pipe } from "remeda";

function* example() {
  // Iterate validation progress until we get a terminal status
  const result = yield* forEach(
    function* (progress) {
      showSpinner(progress.status);
    },
    takeUntil((p) => p.status === "valid" || p.status === "invalid")(
      validationStream,
    ),
  );

  // result is the validation object with terminal status
  if (result.status === "valid") {
    console.log("Validation passed!");
  }
}

// Works with pipe
const untilDone = pipe(source, takeUntil((x) => x.done));
```

**Key difference between `takeWhile` and `takeUntil`:**

| Helper      | Yields                  | Closes With    | Use Case                |
| ----------- | ----------------------- | -------------- | ----------------------- |
| `takeWhile` | While predicate is true | `undefined`    | "Keep going while good" |
| `takeUntil` | Until predicate is true | Matching value | "Stop when you find it" |

### ForEach

The `forEach` helper invokes a function for each item passing through a stream.
This is useful when you need to perform side effects or operations on each item
without transforming the stream itself. Unlike other stream helpers that return
transformed streams, `forEach` consumes the entire stream and returns the
stream's close value.

```typescript
import { forEach } from "@effectionx/stream-helpers";
import { createSignal, spawn } from "effection";

function* example() {
  const stream = createSignal<number, void>();

  // Process each item in the stream
  yield* spawn(() =>
    forEach(function* (item) {
      console.log(`Processing: ${item}`);
      // Perform any side effects here
    }, stream)
  );

  stream.send(1);
  stream.send(2);
  stream.send(3);
  stream.close();
}

// Example: Handling stream close value
function* exampleWithCloseValue() {
  const stream = createSignal<string, number>();

  const result = yield* spawn(() =>
    forEach(function* (item) {
      console.log(`Item: ${item}`);
    }, stream)
  );

  stream.send("hello");
  stream.send("world");
  stream.close(42); // Close with value 42

  const closeValue = yield* result;
  console.log(`Stream closed with: ${closeValue}`); // 42
}
```

### Subject

Subject helper converts any stream into a multicast stream that replays the
latest value to new subscribers. It's analogous to
[RxJS BehaviorSubject](https://www.learnrxjs.io/learn-rxjs/subjects/behaviorsubject).

```typescript
import { createSubject } from "@effectionx/stream-helpers";
import { createChannel, spawn } from "effection";

function* example() {
  const subject = createSubject<number>();
  const channel = createChannel<number, void>();
  const downstream = subject(channel);

  // First subscriber
  const sub1 = yield* downstream;

  yield* channel.send(1);
  yield* channel.send(2);

  console.log(yield* sub1.next()); // { done: false, value: 1 }
  console.log(yield* sub1.next()); // { done: false, value: 2 }

  // Late subscriber gets the latest value immediately
  const sub2 = yield* downstream;
  console.log(yield* sub2.next()); // { done: false, value: 2 }
}
```

Use it with a pipe operator to convert any stream into a behavior subject:

```typescript
import { createSubject, map } from "@effectionx/stream-helpers";
import { pipe } from "remeda";

const subject = createSubject<string>();

const stream = pipe(
  source,
  map(function* (x) {
    return x.toString();
  }),
  subject,
);
```

### Passthrough Tracker

Passthrough Tracker stream helper provides a way to know if all items that
passed through the stream have been handled. This is especially helpful when you
want to ensure that all items were processed before completing an operation.

It's different from other stream helpers because you must first call
`createTracker` function which retuns an object. The actual helper is on the
`passthrough` method which you can call and chain as you would with other
helpers.

```typescript
import { each, signal } from "effection";
import { createTracker } from "@ffectionx/stream-helpers"

const source = signal(0);

// create the tracker
const tracker = yield* createTracker();

// create  passthrough stream helper
const track = tracker.passthrough();

for (const value of yield* each(track(source))) {
  // mark items 
  tracker.markOne(value);
  yield* each.next();
}

// will resolve when all items that passed through the stream were seen
yield* tracker;
```

### Composing stream helpers

You can use a simple `pipe()` to compose a series of stream helpers together. In
this example, we use one from [remeda](https://remedajs.com/docs/#pipe),

```typescript
import { batch, filter, forEach, map, valve } from "@effectionx/stream-helpers";
// any standard pipe function should work
import { pipe } from "remeda";

function* example(source: Stream<number, unknown>) {
  // Compose stream helpers using pipe
  const stream = pipe(
    source,
    valve({ open, close, openAt: 100, closeAt: 100 }),
    filter(function* (x) {
      return x > 0;
    }),
    map(function* (x) {
      return x * 20;
    }),
    batch({ maxSize: 50 }),
  );

  // Use forEach to process each value in the composed stream
  yield* forEach(function* (value) {
    console.log(value);
  }, stream);
}
```

## Testing Streams

The library includes testing utilities to help you test your stream processing
code. These are available in `@effectionx/stream-helpers/test-helpers` export.

### Faucet

The `useFaucet` function creates a stream that can be used to test the behavior
of streams that use backpressure. It's particularly useful in tests where you
need a controllable source stream.

```typescript
import { useFaucet } from "@effectionx/stream-helpers/test-helpers";
import { each, run, spawn } from "effection";

await run(function* () {
  const faucet = yield* useFaucet<number>({ open: true });

  // Remember to spawn the stream subscription before sending items to the stream
  yield* spawn(function* () {
    for (let i of yield* each(faucet)) {
      console.log(i);
      yield* each.next();
    }
  });

  // Pass an array of items to send items to the stream one at a time synchronously
  yield* faucet.pour([1, 2, 3]);

  // Pass an operation to control the rate at which items are sent to the stream
  yield* faucet.pour(function* (send) {
    yield* sleep(10);
    yield* send(5);
    yield* sleep(30);
    yield* send(6);
    yield* sleep(10);
    yield* send(7);
  });

  // You can close the faucet to stop items from being sent
  faucet.close();

  // And open it again when needed
  faucet.open();
});
```

When passing a function to `faucet.pour`, the `send` function will return an
operation. This operation will block when the faucet is closed. This is
particularly helpful when testing backpressure, because you can send many event
without worrying about the `open/close` state.
