import {
  JetStreamApiCodes,
  JetStreamApiError,
  jetstream as createJetStream,
  jetstreamManager as createJetStreamManager,
} from "@nats-io/jetstream";
import type {
  ConsumeOptions,
  Consumer,
  ConsumerConfig,
  ConsumerInfo,
  ConsumerMessages,
  ConsumerUpdateConfig,
  JetStreamClient,
  JetStreamManager,
  JetStreamManagerOptions,
  JetStreamOptions,
  JsMsg,
  OrderedConsumerOptions,
  StreamInfo,
  StreamUpdateConfig,
} from "@nats-io/jetstream";
import {
  ClosedConnectionError,
  DrainingConnectionError,
  connect as nodeConnect,
} from "@nats-io/transport-node";
import type {
  NatsConnection,
  NodeConnectionOptions,
} from "@nats-io/transport-node";
import {
  type Operation,
  type Stream,
  type Subscription,
  type Task,
  call,
  ensure,
  resource,
  spawn,
} from "effection";

/**
 * Opens one NATS connection. Use it to connect with a transport other than
 * `@nats-io/transport-node`.
 */
export type ConnectFn = () => Promise<NatsConnection>;

/**
 * How {@link useNatsConnection} releases its connection on scope exit.
 */
export type NatsConnectionReleaseMode = "close" | "drain";

/**
 * Options for {@link useNatsConsumerMessages}. Callback mode is excluded
 * because callback consumers cannot be adapted into a stream.
 */
export type StreamConsumeOptions = ConsumeOptions & { callback?: never };

declare const scopedKind: unique symbol;

/**
 * Opaque handle to a NATS connection owned by an Effection scope. It exposes
 * nothing; pass it to {@link natsJetStream}, {@link natsJetStreamManager},
 * {@link getNatsConsumer} or {@link useOrderedNatsConsumer}.
 */
export interface ScopedNatsConnection {
  readonly [scopedKind]: "nats_connection";
}

/**
 * Opaque handle to a JetStream consumer. Read messages from it with
 * {@link useNatsConsumerMessages}.
 */
export interface ScopedNatsConsumer {
  readonly [scopedKind]: "jetstream_consumer";
}

/** Controls how the owning scope releases its NATS connection. */
export interface NatsConnectionResourceOptions {
  /**
   * `"drain"` (default) drains subscriptions and flushes outbound data before
   * closing. `"close"` closes immediately and may lose buffered data.
   */
  release?: NatsConnectionReleaseMode;
}

const scopedConnections = new WeakMap<ScopedNatsConnection, NatsConnection>();
const scopedConsumers = new WeakMap<ScopedNatsConsumer, Consumer>();
// Ordered consumer handles that have started their one consume().
const orderedConsumers = new WeakMap<ScopedNatsConsumer, { used: boolean }>();

function createScopedConnection(
  connection: NatsConnection,
): ScopedNatsConnection {
  const handle = Object.freeze(Object.create(null)) as ScopedNatsConnection;
  scopedConnections.set(handle, connection);
  return handle;
}

function unwrapConnection(
  connection: ScopedNatsConnection | NatsConnection,
): NatsConnection {
  return (
    scopedConnections.get(connection as ScopedNatsConnection) ??
    (connection as NatsConnection)
  );
}

function createScopedConsumer(consumer: Consumer): ScopedNatsConsumer {
  const handle = Object.freeze(Object.create(null)) as ScopedNatsConsumer;
  scopedConsumers.set(handle, consumer);
  return handle;
}

function unwrapConsumer(consumer: Consumer | ScopedNatsConsumer): Consumer {
  return (
    scopedConsumers.get(consumer as ScopedNatsConsumer) ??
    (consumer as Consumer)
  );
}

function toError(thrown: unknown): Error {
  return thrown instanceof Error
    ? thrown
    : new Error(String(thrown), { cause: thrown });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`@effectionx/nats: ${message}`);
  }
}

// The name fallback accepts NATS errors from another copy of the library.
function isErrorOfKind(
  thrown: unknown,
  kinds: ReadonlyArray<{ readonly name: string; prototype: Error }>,
): boolean {
  if (!(thrown instanceof Error)) {
    return false;
  }
  const { name } = thrown;
  return kinds.some(
    (kind) =>
      thrown instanceof (kind as unknown as typeof Error) || name === kind.name,
  );
}

function isJetStreamApiCode(thrown: unknown, code: number): boolean {
  return thrown instanceof JetStreamApiError && thrown.code === code;
}

const connectionGoneErrors = [
  ClosedConnectionError,
  DrainingConnectionError,
] as const;

/**
 * Wait for an asynchronous acquisition. If the waiting operation is halted,
 * a value that arrives later goes to `disposeDiscarded`, because no scope is
 * left to own it.
 */
function* acquireWithDiscard<T>(
  start: () => Promise<T>,
  disposeDiscarded: (value: T) => void,
): Operation<T> {
  let discarded = false;
  let settled = false;
  let arrived: { value: T } | undefined;
  const promise = new Promise<T>((resolve) => resolve(start())).then(
    (value) => {
      if (discarded) {
        disposeDiscarded(value);
      } else {
        arrived = { value };
      }
      return value;
    },
  );
  // A rejection after a halt has no waiter to receive it.
  promise.catch(() => {});
  try {
    const value = yield* call(() => promise);
    settled = true;
    return value;
  } finally {
    if (!settled) {
      discarded = true;
      if (arrived) {
        disposeDiscarded(arrived.value);
      }
    }
  }
}

function closeDiscardedConnection(connection: NatsConnection): void {
  if (!connection.isClosed()) {
    connection.close().catch(() => {});
  }
}

function assertConnectionUsable(
  connection: NatsConnection,
  action: string,
): void {
  assert(!connection.isClosed(), `cannot ${action} on a closed connection`);
  assert(!connection.isDraining(), `cannot ${action} on a draining connection`);
}

function* monitorConnectionClose(connection: NatsConnection): Operation<void> {
  const reason = yield* call(() => connection.closed());
  if (reason) {
    throw reason;
  }
}

function* releaseConnection(
  connection: NatsConnection,
  release: NatsConnectionReleaseMode,
): Operation<void> {
  if (connection.isClosed()) {
    return;
  }
  if (release === "close") {
    yield* call(() => connection.close());
    return;
  }
  if (connection.isDraining()) {
    yield* call(() => connection.closed());
    return;
  }
  try {
    yield* call(() => connection.drain());
  } catch (thrown) {
    if (isErrorOfKind(thrown, connectionGoneErrors)) {
      if (connection.isDraining()) {
        yield* call(() => connection.closed());
      }
      return;
    }
    if (!connection.isClosed()) {
      yield* call(() => connection.close());
    }
    throw toError(thrown);
  }
}

/**
 * Open a NATS connection owned by the current scope.
 *
 * The connection is drained (or closed, see
 * {@link NatsConnectionResourceOptions.release}) when the scope exits. If the
 * connection closes with an error while the scope is running, the scope fails
 * with that error. If the scope is halted while connecting, a connection that
 * arrives later is closed.
 *
 * @param optionsOrOpen - `@nats-io/transport-node` connect options, or a
 *   function that opens the connection.
 * @param resourceOptions - Teardown options.
 * @returns An opaque handle for the helpers in this package.
 */
export function useNatsConnection(
  optionsOrOpen: NodeConnectionOptions | ConnectFn = {},
  resourceOptions: NatsConnectionResourceOptions = {},
): Operation<ScopedNatsConnection> {
  return resource(function* (provide) {
    const open: ConnectFn =
      typeof optionsOrOpen === "function"
        ? optionsOrOpen
        : () => nodeConnect(optionsOrOpen);
    const release = resourceOptions.release ?? "drain";
    const connection = yield* acquireWithDiscard(
      open,
      closeDiscardedConnection,
    );
    let monitor: Task<void> | undefined;
    yield* ensure(function* () {
      if (monitor) {
        try {
          yield* monitor.halt();
        } catch {
          // Effection 3 rethrows a failed task's error from halt(). That error
          // already failed this scope; release must still run.
        }
      }
      yield* releaseConnection(connection, release);
    });
    monitor = yield* spawn(() => monitorConnectionClose(connection));
    yield* provide(createScopedConnection(connection));
  });
}

/**
 * Create a JetStream client. Its lifetime is bounded by the connection.
 *
 * @param connection - A handle from {@link useNatsConnection}, or a raw
 *   connection whose lifetime the caller manages.
 * @param options - `jetstream()` options, passed through unchanged.
 * @returns The JetStream client.
 */
export function natsJetStream(
  connection: ScopedNatsConnection | NatsConnection,
  options: JetStreamOptions = {},
): JetStreamClient {
  const raw = unwrapConnection(connection);
  assertConnectionUsable(raw, "create JetStream client");
  return createJetStream(raw, options);
}

/**
 * Create a JetStream manager. Its lifetime is bounded by the connection.
 *
 * @param connection - A handle from {@link useNatsConnection}, or a raw
 *   connection whose lifetime the caller manages.
 * @param options - `jetstreamManager()` options, passed through unchanged.
 * @returns The JetStream manager.
 */
export function* natsJetStreamManager(
  connection: ScopedNatsConnection | NatsConnection,
  options: JetStreamOptions | JetStreamManagerOptions = {},
): Operation<JetStreamManager> {
  const raw = unwrapConnection(connection);
  assertConnectionUsable(raw, "create JetStream manager");
  return yield* acquireWithDiscard(
    () => createJetStreamManager(raw, options),
    () => {},
  );
}

/**
 * Create the stream if the server reports it missing, otherwise apply
 * `config` to it with `streams.update()`. The stream is durable: it is not
 * removed when any scope exits.
 *
 * @param manager - The JetStream manager.
 * @param streamName - The stream name.
 * @param config - Native NATS stream configuration (snake_case keys).
 * @returns The stream info reported by the server.
 */
export function* ensureNatsStream(
  manager: JetStreamManager,
  streamName: string,
  config: Partial<StreamUpdateConfig>,
): Operation<StreamInfo> {
  try {
    yield* call(() => manager.streams.info(streamName));
  } catch (thrown) {
    if (!isJetStreamApiCode(thrown, JetStreamApiCodes.StreamNotFound)) {
      throw toError(thrown);
    }
    return yield* call(() =>
      manager.streams.add({ name: streamName, ...config }),
    );
  }
  return yield* call(() => manager.streams.update(streamName, config));
}

// The `satisfies` clause fails compilation if a @nats-io/jetstream upgrade
// changes the set of updatable consumer properties.
const consumerUpdateConfigKeys = {
  priority_groups: true,
  priority_policy: true,
  priority_timeout: true,
  description: true,
  ack_wait: true,
  max_deliver: true,
  sample_freq: true,
  max_ack_pending: true,
  max_waiting: true,
  headers_only: true,
  deliver_subject: true,
  max_batch: true,
  max_expires: true,
  inactive_threshold: true,
  backoff: true,
  max_bytes: true,
  num_replicas: true,
  mem_storage: true,
  filter_subject: true,
  filter_subjects: true,
  metadata: true,
} satisfies Record<keyof ConsumerUpdateConfig, true>;

function toConsumerUpdateConfig(
  config: Partial<ConsumerConfig>,
  existing: ConsumerConfig,
): ConsumerUpdateConfig {
  const update: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) {
      continue;
    }
    if (key in consumerUpdateConfigKeys) {
      update[key] = value;
    } else {
      const current = (existing as unknown as Record<string, unknown>)[key];
      if (value !== current) {
        conflicts.push(
          `${key} (existing ${JSON.stringify(current)}, config ${JSON.stringify(value)})`,
        );
      }
    }
  }
  assert(
    conflicts.length === 0,
    `consumer config sets creation-only properties that differ from the existing consumer; delete the consumer or match its config: ${conflicts.join(", ")}`,
  );
  return update as ConsumerUpdateConfig;
}

/**
 * Create a durable consumer if the server reports it missing. If it exists,
 * apply the updatable subset of `config`; creation-only properties (such as
 * `ack_policy`) must equal the existing values or this throws.
 *
 * The consumer is durable: it outlives every scope and keeps its delivery
 * cursor on the server. Delete it with the manager when it is no longer
 * wanted.
 *
 * @param manager - The JetStream manager.
 * @param streamName - The stream containing the consumer.
 * @param consumerName - The durable name.
 * @param config - Native NATS consumer configuration (snake_case keys).
 * @returns The consumer info reported by the server.
 */
export function* ensureDurableNatsConsumer(
  manager: JetStreamManager,
  streamName: string,
  consumerName: string,
  config: Partial<Omit<ConsumerConfig, "durable_name" | "name">>,
): Operation<ConsumerInfo> {
  let info: ConsumerInfo;
  try {
    info = yield* call(() => manager.consumers.info(streamName, consumerName));
  } catch (thrown) {
    if (!isJetStreamApiCode(thrown, JetStreamApiCodes.ConsumerNotFound)) {
      throw toError(thrown);
    }
    return yield* call(() =>
      manager.consumers.add(streamName, {
        ...config,
        durable_name: consumerName,
      }),
    );
  }
  const update = toConsumerUpdateConfig(config, info.config);
  return yield* call(() =>
    manager.consumers.update(streamName, consumerName, update),
  );
}

/**
 * Look up an existing (usually durable) consumer. Nothing is created or
 * deleted on the server.
 *
 * @param connection - A handle from {@link useNatsConnection}, or a raw connection.
 * @param streamName - The stream containing the consumer.
 * @param consumerName - The consumer name.
 * @param options - `jetstream()` options, passed through unchanged.
 * @returns A consumer handle for {@link useNatsConsumerMessages}.
 */
export function* getNatsConsumer(
  connection: ScopedNatsConnection | NatsConnection,
  streamName: string,
  consumerName: string,
  options: JetStreamOptions = {},
): Operation<ScopedNatsConsumer> {
  const client = natsJetStream(connection, options);
  const consumer = yield* acquireWithDiscard(
    () => client.consumers.get(streamName, consumerName),
    () => {},
  );
  return createScopedConsumer(consumer);
}

function deleteDiscardedConsumer(consumer: Consumer): void {
  consumer.delete().catch(() => {});
}

/**
 * Create an ordered (ephemeral) consumer owned by the current scope.
 *
 * The server names it and delivery is ack-none: messages need no
 * acknowledgement and no cursor survives the scope, so every acquisition
 * starts at `deliver_policy`. Use it for snapshot-style reads where a durable
 * consumer would replay a stale backlog.
 *
 * The server-side consumer is deleted when the scope exits. If the consumer
 * or connection is already gone, deletion is skipped and the server expires
 * the consumer after `inactive_threshold` (milliseconds here, default five
 * minutes). Other deletion errors fail the scope.
 *
 * An ordered consumer supports one {@link useNatsConsumerMessages}
 * subscription, because `@nats-io/jetstream` refuses a second `consume()` on
 * it even after the first closes. A second subscription throws. For another
 * read, call `useOrderedNatsConsumer()` again: the new consumer starts at
 * `deliver_policy`, not where the previous one stopped.
 *
 * @param connection - A handle from {@link useNatsConnection}, or a raw connection.
 * @param streamName - The stream to consume.
 * @param orderedOptions - Native ordered consumer options such as
 *   `deliver_policy` and `filter_subjects`.
 * @param options - `jetstream()` options, passed through unchanged.
 * @returns A consumer handle for {@link useNatsConsumerMessages}.
 */
export function useOrderedNatsConsumer(
  connection: ScopedNatsConnection | NatsConnection,
  streamName: string,
  orderedOptions: Partial<OrderedConsumerOptions> = {},
  options: JetStreamOptions = {},
): Operation<ScopedNatsConsumer> {
  return resource(function* (provide) {
    const client = natsJetStream(connection, options);
    const consumer = yield* acquireWithDiscard(
      () => client.consumers.get(streamName, orderedOptions),
      deleteDiscardedConsumer,
    );
    yield* ensure(function* () {
      try {
        yield* call(() => consumer.delete());
      } catch (thrown) {
        if (
          !isJetStreamApiCode(thrown, JetStreamApiCodes.ConsumerNotFound) &&
          !isErrorOfKind(thrown, connectionGoneErrors)
        ) {
          throw toError(thrown);
        }
      }
    });
    const handle = createScopedConsumer(consumer);
    orderedConsumers.set(handle, { used: false });
    yield* provide(handle);
  });
}

// @nats-io/jetstream allows one consume() per ordered consumer, even after
// the first one closes.
function claimOrderedConsumer(
  consumer: Consumer | ScopedNatsConsumer,
  options: StreamConsumeOptions,
): void {
  const ordered = orderedConsumers.get(consumer as ScopedNatsConsumer);
  if (!ordered) {
    return;
  }
  assert(
    !ordered.used,
    "an ordered consumer supports one message subscription; call useOrderedNatsConsumer() again for each subscription",
  );
  assert(!options.bind, "bind is not supported for ordered consumers");
  ordered.used = true;
}

interface TrackedMessages {
  messages: ConsumerMessages;
  iterator: AsyncIterator<JsMsg, void>;
  closePromise?: Promise<void>;
  returnPromise?: Promise<void>;
  nextStarted: boolean;
  iteratorError?: Error;
  released: boolean;
}

function closeDiscardedMessages(messages: ConsumerMessages): void {
  const iterator = messages[Symbol.asyncIterator]();
  const closed = messages.close().catch(() => {});
  Promise.resolve(iterator.next())
    .catch(() => {})
    .then(() => iterator.return?.())
    .catch(() => {})
    .then(() => closed);
}

// NATS close reasons resolved by close() are delivery state, not failures.
function startClose(tracked: TrackedMessages): Promise<void> {
  if (!tracked.closePromise) {
    tracked.closePromise = tracked.messages.close().then(() => undefined);
    // Release awaits it later; a rejection before then is not unhandled.
    tracked.closePromise.catch(() => {});
  }
  return tracked.closePromise;
}

// @nats-io/jetstream queues the close() completion onto the message iterator,
// so close() settles only once something drives next().
function startPrimingNext(tracked: TrackedMessages): Promise<void> | undefined {
  if (tracked.nextStarted) {
    return undefined;
  }
  tracked.nextStarted = true;
  return Promise.resolve(tracked.iterator.next()).then(
    () => undefined,
    () => undefined,
  );
}

function startReturn(tracked: TrackedMessages): Promise<void> | undefined {
  if (!tracked.returnPromise && tracked.iterator.return) {
    tracked.returnPromise = Promise.resolve()
      .then(() => tracked.iterator.return?.())
      .then(() => undefined);
  }
  return tracked.returnPromise;
}

function* releaseMessages(tracked: TrackedMessages): Operation<void> {
  if (tracked.released) {
    return;
  }
  tracked.released = true;
  let failure: Error | undefined;
  const closing = startClose(tracked);
  const priming = startPrimingNext(tracked);
  if (priming) {
    yield* call(() => priming);
  }
  try {
    const returning = startReturn(tracked);
    if (returning) {
      yield* call(() => returning);
    }
  } catch (thrown) {
    if (!tracked.iteratorError) {
      failure = toError(thrown);
    }
  }
  try {
    yield* call(() => closing);
  } catch (thrown) {
    failure ??= toError(thrown);
  }
  if (failure) {
    throw failure;
  }
}

function createSubscription(
  tracked: TrackedMessages,
): Subscription<JsMsg, void> {
  return {
    *next() {
      if (tracked.released) {
        return { done: true, value: undefined };
      }
      tracked.nextStarted = true;
      let settled = false;
      const pending = Promise.resolve(tracked.iterator.next()).then(
        (result) => {
          settled = true;
          return result;
        },
        (thrown) => {
          settled = true;
          tracked.iteratorError = toError(thrown);
          throw tracked.iteratorError;
        },
      );
      pending.catch(() => {});
      try {
        return yield* call(() => pending);
      } finally {
        if (!settled) {
          startClose(tracked)
            .catch(() => {})
            .then(() => startReturn(tracked))
            .catch(() => {});
        }
      }
    },
  };
}

/**
 * Stream messages from a JetStream consumer for the life of the consuming
 * scope.
 *
 * The stream can be subscribed to many times; each subscription calls
 * `consumer.consume()` once. A durable consumer resumes from its server-side
 * cursor. A consumer from {@link useOrderedNatsConsumer} allows only one
 * subscription. Leaving the scope closes
 * the underlying `ConsumerMessages` and returns its iterator; errors from that
 * cleanup fail the scope. Halting a pending `next()` also closes the
 * underlying messages, because an async iterator's `next()` cannot be
 * abandoned on its own: do not race a single `next()` against a timeout and
 * expect the stream to survive.
 *
 * Acknowledgement is the caller's job. Messages from a durable consumer with
 * an explicit ack policy must be acked (`msg.ack()`, `msg.nak()`,
 * `msg.term()`), or the server redelivers them after `ack_wait`. Messages
 * from {@link useOrderedNatsConsumer} need no ack.
 *
 * @param consumer - A handle from {@link getNatsConsumer} or
 *   {@link useOrderedNatsConsumer}, or a raw consumer.
 * @param options - Native `consume()` options, excluding `callback`.
 * @returns A stream of JetStream messages.
 */
export function useNatsConsumerMessages(
  consumer: Consumer | ScopedNatsConsumer,
  options: StreamConsumeOptions = {},
): Stream<JsMsg, void> {
  return resource(function* (provide) {
    assert(
      (options as ConsumeOptions).callback === undefined,
      "callback consumers cannot be adapted as streams",
    );
    claimOrderedConsumer(consumer, options);
    const raw = unwrapConsumer(consumer);
    const messages = yield* acquireWithDiscard(
      () => raw.consume(options),
      closeDiscardedMessages,
    );
    const tracked: TrackedMessages = {
      messages,
      iterator: messages[Symbol.asyncIterator](),
      nextStarted: false,
      released: false,
    };
    yield* ensure(() => releaseMessages(tracked));
    yield* provide(createSubscription(tracked));
  });
}
