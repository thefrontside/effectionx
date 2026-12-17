import { spawn as spawnChild } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureError, describe, expect, it } from "@effectionx/vitest";
import {
  AckPolicy,
  DeliverPolicy,
  JetStreamApiError,
} from "@nats-io/jetstream";
import type {
  ConsumeOptions,
  Consumer,
  ConsumerMessages,
  JsMsg,
} from "@nats-io/jetstream";
import { connect as nodeConnect } from "@nats-io/transport-node";
import type { Msg, NatsConnection } from "@nats-io/transport-node";
import {
  type Operation,
  call,
  ensure,
  resource,
  scoped,
  spawn,
  suspend,
  withResolvers,
} from "effection";
import {
  ensureDurableNatsConsumer,
  ensureNatsStream,
  getNatsConsumer,
  natsJetStream,
  natsJetStreamManager,
  useNatsConnection,
  useNatsConsumerMessages,
  useOrderedNatsConsumer,
} from "./mod.ts";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface FakeConnection {
  connection: NatsConnection;
  calls: string[];
  failWith(error: Error): void;
  // Settles closed() while isClosed() still reports an open connection.
  settleClosed(reason: Error): void;
}

function createFakeConnection(drainError?: Error): FakeConnection {
  const calls: string[] = [];
  let closed = false;
  const done = deferred<undefined | Error>();
  const finish = (reason?: Error) => {
    closed = true;
    done.resolve(reason);
  };
  const connection = {
    isClosed: () => closed,
    isDraining: () => false,
    closed: () => done.promise,
    async close() {
      calls.push("close");
      finish();
    },
    async drain() {
      calls.push("drain");
      if (drainError) {
        throw drainError;
      }
      finish();
    },
  } as unknown as NatsConnection;
  return {
    connection,
    calls,
    failWith: finish,
    settleClosed: (reason) => done.resolve(reason),
  };
}

interface FakeMessages {
  consumer: Consumer;
  calls: string[];
  returned: Promise<void>;
  push(value: string): void;
}

// Mirrors @nats-io/jetstream: close() settles only once next() or return()
// drives the iterator. The real-server tests guard against this drifting.
interface FakeConsumerOptions {
  consumed?: Promise<void>;
  returnError?: Error;
  closeError?: Error;
}

function createFakeConsumer(options: FakeConsumerOptions = {}): FakeMessages {
  const calls: string[] = [];
  const returned = deferred<void>();
  const queue: Array<IteratorResult<JsMsg, void>> = [];
  let waiter: ((result: IteratorResult<JsMsg, void>) => void) | undefined;
  let closing: (() => void) | undefined;
  const deliver = (result: IteratorResult<JsMsg, void>) => {
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(result);
    } else {
      queue.push(result);
    }
  };
  const iterator: AsyncIterator<JsMsg, void> = {
    next() {
      calls.push("next");
      if (closing) {
        const resolve = closing;
        closing = undefined;
        resolve();
        return Promise.resolve({ done: true, value: undefined });
      }
      const ready = queue.shift();
      if (ready) {
        return Promise.resolve(ready);
      }
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    async return() {
      calls.push("return");
      returned.resolve();
      closing?.();
      closing = undefined;
      if (options.returnError) {
        throw options.returnError;
      }
      return { done: true, value: undefined };
    },
  };
  const messages = {
    [Symbol.asyncIterator]: () => iterator,
    close() {
      calls.push("close");
      const closed = new Promise<void>((resolve) => {
        if (waiter) {
          closing = undefined;
          deliver({ done: true, value: undefined });
          resolve();
        } else {
          closing = resolve;
        }
      });
      const { closeError } = options;
      return closeError
        ? closed.then(() => Promise.reject(closeError))
        : closed;
    },
  } as unknown as ConsumerMessages;
  const consumer = {
    async consume() {
      calls.push("consume");
      await options.consumed;
      return messages;
    },
  } as unknown as Consumer;
  return {
    consumer,
    calls,
    returned: returned.promise,
    push: (value) =>
      deliver({ done: false, value: { string: () => value } as JsMsg }),
  };
}

interface Held<T> {
  value: T;
  release(): Operation<void>;
}

function* hold<T>(acquire: () => Operation<T>): Operation<Held<T>> {
  const acquired = withResolvers<T>();
  const task = yield* spawn(function* () {
    acquired.resolve(yield* acquire());
    yield* suspend();
  });
  return { value: yield* acquired.operation, release: () => task.halt() };
}

describe("useNatsConnection", () => {
  it("drains the connection when the scope exits", function* () {
    const fake = createFakeConnection();
    const held = yield* hold(() =>
      useNatsConnection(() => Promise.resolve(fake.connection)),
    );
    expect(fake.calls).toEqual([]);
    yield* held.release();
    expect(fake.calls).toEqual(["drain"]);
  });

  it("closes instead of draining in close mode", function* () {
    const fake = createFakeConnection();
    const held = yield* hold(() =>
      useNatsConnection(() => Promise.resolve(fake.connection), {
        release: "close",
      }),
    );
    yield* held.release();
    expect(fake.calls).toEqual(["close"]);
  });

  it("fails the owning scope when the connection closes with an error", function* () {
    const fake = createFakeConnection();
    const reason = new Error("stale connection");
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConnection(() => Promise.resolve(fake.connection));
        fake.failWith(reason);
        yield* suspend();
      }),
    );
    expect(error).toBe(reason);
    expect(fake.calls).toEqual([]);
  });

  it("releases the connection after its failed monitor is halted", function* () {
    const fake = createFakeConnection();
    const reason = new Error("transport lost");
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConnection(() => Promise.resolve(fake.connection), {
          release: "close",
        });
        fake.settleClosed(reason);
        yield* suspend();
      }),
    );
    expect(error).toBe(reason);
    expect(fake.calls).toEqual(["close"]);
  });

  it("closes a connection that arrives after the acquisition was halted", function* () {
    const fake = createFakeConnection();
    const opening = deferred<NatsConnection>();
    const started = withResolvers<void>();
    const task = yield* spawn(() =>
      useNatsConnection(() => {
        started.resolve();
        return opening.promise;
      }),
    );
    yield* started.operation;
    yield* task.halt();
    expect(fake.calls).toEqual([]);
    opening.resolve(fake.connection);
    expect(yield* call(() => fake.connection.closed())).toBeUndefined();
    expect(fake.calls).toEqual(["close"]);
  });

  it("fails with a synchronous opener error", function* () {
    const error = yield* captureError(
      scoped(() =>
        useNatsConnection(() => {
          throw new Error("bad options");
        }),
      ),
    );
    expect(error.message).toBe("bad options");
  });

  it("closes the connection and fails the scope when drain fails", function* () {
    const fake = createFakeConnection(new Error("drain failed"));
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConnection(() => Promise.resolve(fake.connection));
      }),
    );
    expect(error.message).toBe("drain failed");
    expect(fake.calls).toEqual(["drain", "close"]);
  });

  it("refuses to create a JetStream client on a closed connection", function* () {
    const fake = createFakeConnection();
    yield* call(() => fake.connection.close());
    expect(() => natsJetStream(fake.connection)).toThrow(/closed connection/);
  });
});

describe("useNatsConsumerMessages", () => {
  it("yields messages, then closes and returns the iterator on exit", function* () {
    const fake = createFakeConsumer();
    const held = yield* hold(() => useNatsConsumerMessages(fake.consumer));
    fake.push("a");
    fake.push("b");
    const first = yield* held.value.next();
    const second = yield* held.value.next();
    expect(
      [first, second].map((r) => (r.done ? "done" : r.value.string())),
    ).toEqual(["a", "b"]);
    yield* held.release();
    expect(fake.calls).toEqual(["consume", "next", "next", "close", "return"]);
  });

  it("tears down a stream whose iterator was never read", function* () {
    const fake = createFakeConsumer();
    const held = yield* hold(() => useNatsConsumerMessages(fake.consumer));
    yield* held.release();
    expect(fake.calls).toEqual(["consume", "close", "next", "return"]);
  });

  it("closes the messages when a pending next() is halted", function* () {
    const fake = createFakeConsumer();
    const held = yield* hold(() => useNatsConsumerMessages(fake.consumer));
    const reading = withResolvers<void>();
    const reader = yield* spawn(function* () {
      reading.resolve();
      yield* held.value.next();
    });
    yield* reading.operation;
    yield* reader.halt();
    expect(fake.calls).toEqual(["consume", "next", "close"]);
    yield* held.release();
    expect(fake.calls).toEqual(["consume", "next", "close", "return"]);
    expect(yield* held.value.next()).toEqual({ done: true, value: undefined });
  });

  it("closes messages that arrive after the subscription was halted", function* () {
    const consumed = deferred<void>();
    const fake = createFakeConsumer({ consumed: consumed.promise });
    const started = withResolvers<void>();
    const consumer = {
      consume(options?: ConsumeOptions) {
        started.resolve();
        return fake.consumer.consume(options);
      },
    } as Consumer;
    const task = yield* spawn(() => useNatsConsumerMessages(consumer));
    yield* started.operation;
    expect(fake.calls).toEqual(["consume"]);
    yield* task.halt();
    consumed.resolve();
    yield* call(() => fake.returned);
    expect(fake.calls).toEqual(["consume", "close", "next", "return"]);
  });

  it("fails the scope when returning the iterator fails", function* () {
    const fake = createFakeConsumer({
      returnError: new Error("return failed"),
    });
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConsumerMessages(fake.consumer);
      }),
    );
    expect(error.message).toBe("return failed");
  });

  it("fails the scope when closing the messages fails", function* () {
    const fake = createFakeConsumer({ closeError: new Error("close failed") });
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConsumerMessages(fake.consumer);
      }),
    );
    expect(error.message).toBe("close failed");
    expect(fake.calls).toEqual(["consume", "close", "next", "return"]);
  });

  it("returns the iterator without waiting for close after a halted next()", function* () {
    const fake = createFakeConsumer();
    const held = yield* hold(() => useNatsConsumerMessages(fake.consumer));
    const reading = withResolvers<void>();
    const reader = yield* spawn(function* () {
      reading.resolve();
      yield* held.value.next();
    });
    yield* reading.operation;
    yield* reader.halt();
    yield* held.release();
    expect(fake.calls).toEqual(["consume", "next", "close", "return"]);
  });

  it("rejects callback consume options", function* () {
    const fake = createFakeConsumer();
    const error = yield* captureError(
      scoped(() =>
        useNatsConsumerMessages(fake.consumer, {
          callback: (() => {}) as never,
        }),
      ),
    );
    expect(error.message).toMatch(/callback consumers/);
    expect(fake.calls).toEqual([]);
  });
});

const natsServerBin = process.env.NATS_SERVER_BIN;

interface ChildServer {
  url: string;
  directory: string;
}

function useChildServer(
  command: string,
  args: (directory: string) => string[],
): Operation<ChildServer> {
  return resource(function* (provide) {
    const directory = mkdtempSync(join(tmpdir(), "effectionx-nats-"));
    yield* ensure(() => {
      rmSync(directory, { recursive: true, force: true });
    });
    const exited = withResolvers<void>();
    const ready = withResolvers<string>();
    let log = "";
    let url: string | undefined;
    const child = spawnChild(command, args(directory), {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const onData = (chunk: Buffer) => {
      log += chunk.toString();
      url ??= log.match(/client connections on (\d+\.\d+\.\d+\.\d+:\d+)/)?.[1];
      if (url && log.includes("Server is ready")) {
        ready.resolve(`nats://${url}`);
      }
    };
    const onExit = () => {
      exited.resolve();
      ready.reject(new Error(`server exited before it was ready:\n${log}`));
    };
    const onError = (error: Error) => {
      exited.resolve();
      ready.reject(error);
    };
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
    child.on("error", onError);
    yield* ensure(function* () {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        yield* exited.operation;
      } finally {
        child.stderr?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
      }
    });
    yield* provide({ url: yield* ready.operation, directory });
  });
}

function* useNatsServer(): Operation<string> {
  const server = yield* useChildServer(natsServerBin as string, (directory) => [
    "-a",
    "127.0.0.1",
    "-p",
    "-1",
    "-js",
    "-sd",
    join(directory, "js"),
  ]);
  return server.url;
}

describe("useChildServer", () => {
  it("fails when the binary cannot be spawned", function* () {
    const missing = join(tmpdir(), "effectionx-nats-missing", "nats-server");
    const error = yield* captureError(
      scoped(() => useChildServer(missing, () => [])),
    );
    expect(error.message).toMatch(/ENOENT/);
  });

  it("fails when the process exits before it is ready", function* () {
    const error = yield* captureError(
      scoped(() =>
        useChildServer(process.execPath, () => ["-e", "process.exit(3)"]),
      ),
    );
    expect(error.message).toMatch(/exited before it was ready/);
  });

  it("kills the process and removes its directory when halted", function* () {
    const spawned = withResolvers<string>();
    const task = yield* spawn(() =>
      useChildServer(process.execPath, (dir) => {
        spawned.resolve(dir);
        return ["-e", "setInterval(() => {}, 1000)"];
      }),
    );
    const directory = yield* spawned.operation;
    yield* task.halt();
    expect(directory).not.toBe("");
    expect(existsSync(directory)).toBe(false);
  });
});

describe.runIf(natsServerBin)("against nats-server", () => {
  it("provisions a durable consumer and streams acked messages", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    const config = { subjects: ["orders.>"] };
    yield* ensureNatsStream(manager, "orders", config);
    const again = yield* ensureNatsStream(manager, "orders", {
      ...config,
      description: "updated",
    });
    expect(again.config.description).toBe("updated");
    yield* ensureDurableNatsConsumer(manager, "orders", "worker", {
      ack_policy: AckPolicy.Explicit,
    });
    yield* ensureDurableNatsConsumer(manager, "orders", "worker", {
      ack_policy: AckPolicy.Explicit,
      description: "updated",
    });
    const conflict = yield* captureError(
      ensureDurableNatsConsumer(manager, "orders", "worker", {
        ack_policy: AckPolicy.None,
      }),
    );
    expect(conflict.message).toMatch(/creation-only.*ack_policy/);

    const js = natsJetStream(connection);
    yield* call(() => js.publish("orders.1", "first"));
    yield* call(() => js.publish("orders.2", "second"));

    const consumer = yield* getNatsConsumer(connection, "orders", "worker");
    const received = yield* scoped(function* () {
      const subscription = yield* useNatsConsumerMessages(consumer);
      const seen: string[] = [];
      for (let i = 0; i < 2; i++) {
        const next = yield* subscription.next();
        if (next.done) break;
        seen.push(next.value.string());
        next.value.ack();
      }
      return seen;
    });
    expect(received).toEqual(["first", "second"]);
    const info = yield* call(() => manager.consumers.info("orders", "worker"));
    expect(info.num_ack_pending).toBe(0);
  });

  it("propagates JetStream API errors for a missing consumer", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "events", { subjects: ["events.>"] });
    const error = yield* captureError(
      getNatsConsumer(connection, "events", "missing"),
    );
    expect(error).toBeInstanceOf(JetStreamApiError);
  });

  it("deletes the ordered consumer on scope exit and skips the backlog", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "ticks", { subjects: ["ticks"] });
    const js = natsJetStream(connection);
    yield* call(() => js.publish("ticks", "old"));

    const held = yield* hold(function* () {
      const consumer = yield* useOrderedNatsConsumer(connection, "ticks", {
        deliver_policy: DeliverPolicy.New,
      });
      return yield* useNatsConsumerMessages(consumer);
    });
    const live = yield* call(() => manager.streams.info("ticks"));
    expect(live.state.consumer_count).toBe(1);

    yield* call(() => js.publish("ticks", "new"));
    const next = yield* held.value.next();
    expect(next.done ? undefined : next.value.string()).toBe("new");

    yield* held.release();
    const after = yield* call(() => manager.streams.info("ticks"));
    expect(after.state.consumer_count).toBe(0);
  });

  it("tears down after a task with a pending next() is halted", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "idle", { subjects: ["idle"] });
    const consumer = yield* useOrderedNatsConsumer(connection, "idle");
    const held = yield* hold(() => useNatsConsumerMessages(consumer));
    const reading = withResolvers<void>();
    const reader = yield* spawn(function* () {
      reading.resolve();
      yield* held.value.next();
    });
    yield* reading.operation;
    yield* reader.halt();
    yield* held.release();
    expect(yield* held.value.next()).toEqual({ done: true, value: undefined });
  });

  it("reuses a durable consumer stream across subscriptions", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "jobs", { subjects: ["jobs"] });
    yield* ensureDurableNatsConsumer(manager, "jobs", "worker", {
      ack_policy: AckPolicy.Explicit,
    });
    const js = natsJetStream(connection);
    yield* call(() => js.publish("jobs", "one"));
    yield* call(() => js.publish("jobs", "two"));
    const consumer = yield* getNatsConsumer(connection, "jobs", "worker");
    const messages = useNatsConsumerMessages(consumer, { max_messages: 1 });
    const readOne = () =>
      scoped(function* () {
        const subscription = yield* messages;
        const next = yield* subscription.next();
        if (next.done) {
          return undefined;
        }
        yield* call(() => next.value.ackAck());
        return next.value.string();
      });
    expect(yield* readOne()).toBe("one");
    expect(yield* readOne()).toBe("two");
  });

  it("allows one subscription per ordered consumer", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "feed", { subjects: ["feed"] });
    const js = natsJetStream(connection);
    yield* call(() => js.publish("feed", "first"));

    const consumer = yield* useOrderedNatsConsumer(connection, "feed");
    const invalid = yield* captureError(
      scoped(() => useNatsConsumerMessages(consumer, { bind: true })),
    );
    expect(invalid.message).toMatch(/bind/);

    const messages = useNatsConsumerMessages(consumer);
    const first = yield* scoped(function* () {
      const subscription = yield* messages;
      const next = yield* subscription.next();
      return next.done ? undefined : next.value.string();
    });
    expect(first).toBe("first");

    const sequential = yield* captureError(scoped(() => messages));
    expect(sequential.message).toMatch(/one message subscription/);

    const fresh = yield* useOrderedNatsConsumer(connection, "feed");
    const concurrent = yield* scoped(function* () {
      const subscription = yield* useNatsConsumerMessages(fresh);
      const again = yield* captureError(
        scoped(() => useNatsConsumerMessages(fresh)),
      );
      const next = yield* subscription.next();
      return {
        message: again.message,
        value: next.done ? undefined : next.value.string(),
      };
    });
    expect(concurrent.message).toMatch(/one message subscription/);
    // A fresh ordered consumer starts again at its deliver_policy.
    expect(concurrent.value).toBe("first");
  });

  it("fails the owning scope when reconnection is exhausted", function* () {
    const ready = withResolvers<string>();
    const server = yield* spawn(function* () {
      ready.resolve(yield* useNatsServer());
      yield* suspend();
    });
    const url = yield* ready.operation;
    const error = yield* captureError(
      scoped(function* () {
        yield* useNatsConnection({
          servers: url,
          maxReconnectAttempts: 1,
          reconnectTimeWait: 10,
        });
        yield* server.halt();
        yield* suspend();
      }),
    );
    expect(error.name).toBe("ConnectionError");
  });

  // nats-core resolves closed() without a reason both for close() and for a
  // server disconnect when reconnect is off, so neither fails the scope.
  it("does not fail the scope when the connection closes without a reason", function* () {
    const ready = withResolvers<string>();
    const server = yield* spawn(function* () {
      ready.resolve(yield* useNatsServer());
      yield* suspend();
    });
    const url = yield* ready.operation;
    let raw: NatsConnection | undefined;
    const connection = yield* useNatsConnection(() =>
      nodeConnect({ servers: url, reconnect: false }).then((opened) => {
        raw = opened;
        return opened;
      }),
    );
    yield* server.halt();
    const reason = yield* call(() => (raw as NatsConnection).closed());
    expect(reason).toBeUndefined();
    expect(() => natsJetStream(connection)).toThrow(/closed connection/);
  });

  it("deletes an ordered consumer whose acquisition was halted", function* () {
    const url = yield* useNatsServer();
    const connection = yield* useNatsConnection({ servers: url });
    const manager = yield* natsJetStreamManager(connection);
    yield* ensureNatsStream(manager, "feed", { subjects: ["feed"] });

    const raw = yield* call(() => nodeConnect({ servers: url }));
    yield* ensure(function* () {
      yield* call(() => raw.close());
    });
    const created = withResolvers<void>();
    const deleted = withResolvers<void>();
    let deleteReply: string | undefined;
    // Replies are routed after their request, so the inbox subscription sees
    // the delete request before the server's answer.
    raw.subscribe("$JS.API.CONSUMER.CREATE.feed.>", {
      callback: () => created.resolve(),
    });
    raw.subscribe("$JS.API.CONSUMER.DELETE.feed.>", {
      callback: (_error: unknown, msg: Msg) => {
        deleteReply = msg.reply;
      },
    });
    raw.subscribe("_INBOX.>", {
      callback: (_error: unknown, msg: Msg) => {
        if (deleteReply && msg.subject === deleteReply) {
          deleted.resolve();
        }
      },
    });
    yield* call(() => raw.flush());

    const task = yield* spawn(() => useOrderedNatsConsumer(connection, "feed"));
    yield* created.operation;
    yield* task.halt();
    yield* deleted.operation;
    const info = yield* call(() => manager.streams.info("feed"));
    expect(info.state.consumer_count).toBe(0);
  });
});
