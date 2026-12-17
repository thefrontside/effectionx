import type { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type EventEmitterLike, once } from "@effectionx/node/events";
import {
  type Operation,
  type Stream,
  type Subscription,
  type Task,
  call,
  createQueue,
  each,
  ensure,
  race,
  resource,
  run,
  scoped,
  sleep,
  spawn,
  withResolvers,
} from "effection";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData, ServerOptions } from "ws";

/** Any payload accepted by `WebSocket#send`. */
export type SendData = Parameters<WebSocket["send"]>[0];

/** One inbound WebSocket message. */
export interface WsMessage {
  /**
   * Raw payload, shaped by the socket's `binaryType`: a `Buffer` with the
   * default `"nodebuffer"` (for text and binary frames alike), an
   * `ArrayBuffer` with `"arraybuffer"`, and a `Buffer[]` of the received
   * fragments with `"fragments"`.
   */
  data: RawData;
  /** `true` for binary frames; text frames arrive with `false`. */
  isBinary: boolean;
}

/** How a connection ended; the close value of a {@link WsConnection} stream. */
export interface WsClose {
  /** RFC 6455 status code (1000 normal, 1001 going away, 1006 abnormal, ...). */
  code: number;
  /** Close reason sent by the peer; an empty `Buffer` when none was given. */
  reason: Buffer;
}

/**
 * A live `ws` socket bound to the current scope. As a stream it yields inbound
 * messages until the socket closes, then completes with a {@link WsClose}.
 * There is no close method: the socket is closed when the owning scope exits.
 * Only one subscription is supported, because the connection owns a single
 * message buffer that starts filling as soon as the resource initializes.
 *
 * That buffer has no limit: every message the peer sends is kept until it is
 * read, as are messages a server socket receives before it is claimed. `ws`
 * `maxPayload` bounds a single message, not how many are kept, so a handler
 * that stops reading lets one peer grow the process's memory.
 */
export interface WsConnection extends Stream<WsMessage, WsClose> {
  /** The underlying `ws` socket. */
  socket: WebSocket;
  /** Current `WebSocket.readyState` (CONNECTING=0, OPEN=1, CLOSING=2, CLOSED=3). */
  readonly readyState: number;
  /** Bytes queued by `send()` but not yet written to the OS. */
  readonly bufferedAmount: number;
  /** Negotiated subprotocol; an empty string when none. */
  readonly protocol: string;
  /**
   * Send a frame. Completes once `ws` has written the frame out, and fails if
   * the write fails or the socket is not open.
   *
   * @param data - payload to send
   * @param options - `ws` send options (`binary`, `compress`, `fin`, `mask`)
   */
  send(
    data: SendData,
    options?: Parameters<WebSocket["send"]>[1],
  ): Operation<void>;
  /**
   * Send a ping frame. Completes once the frame is written out.
   *
   * @param data - optional ping payload
   */
  ping(data?: Buffer): Operation<void>;
}

/** Options for {@link useConnection}. */
export interface ConnectionOptions {
  /** Close code sent when the owning scope exits. Default `1000`. */
  closeCode?: number;
  /** Close reason sent when the owning scope exits. Default `"resource released"`. */
  closeReason?: string;
  /**
   * Milliseconds to wait for the close handshake before `terminate()`.
   * Default `3000`, at most `2147483647`.
   */
  closeTimeout?: number;
}

/**
 * A newly accepted, already open server-side socket and its upgrade request.
 * Until it is wrapped with {@link useConnection} its only owner is the server
 * resource, which closes it at shutdown.
 */
export interface WsConnectionRequest {
  /** The accepted socket; wrap it with {@link useConnection} in the task that owns it. */
  socket: WebSocket;
  /** The HTTP upgrade request. */
  request: IncomingMessage;
}

/**
 * A `ws` server bound to the current scope. As a stream it yields one
 * {@link WsConnectionRequest} per accepted client and never completes. Only
 * one subscription (accept loop) is supported.
 */
export interface WsServer extends Stream<WsConnectionRequest, never> {
  /** The underlying `WebSocketServer`. */
  webSocketServer: WebSocketServer;
  /**
   * Bound address of the underlying HTTP server. Delegates to `ws`, which
   * throws in `noServer` mode.
   */
  address(): AddressInfo | string | null;
  /**
   * Close every open tracked client with `shutdownCode`/`shutdownReason`
   * and start a `shutdownTimeout` deadline, after which the clients this call
   * covered are terminated. Sockets that are already closing are not sent a
   * close frame. Synchronous and idempotent: a client covered by an earlier
   * call keeps that deadline, and clients accepted since then get their own.
   * {@link serve} calls this as it unwinds; a manual accept loop
   * should call it in its own `finally` to give clients the shutdown code
   * instead of each connection's `closeCode`.
   */
  closeClients(): void;
}

/**
 * Options for {@link useWebSocketServer}: every `ws` server option except
 * `clientTracking`, which must stay enabled because shutdown enumerates
 * `wss.clients`, plus the shutdown policy.
 */
export interface WsServerOptions extends Omit<ServerOptions, "clientTracking"> {
  /**
   * Milliseconds, counted from the moment clients are told to close, after
   * which every client still connected is terminated. Applies to all clients
   * together and overrides each connection's longer `closeTimeout` during
   * shutdown. Default `3000`, at most `2147483647`.
   */
  shutdownTimeout?: number;
  /** Close code sent to open clients on teardown. Default `1001`. */
  shutdownCode?: number;
  /** Close reason sent to open clients on teardown. Default `"server shutting down"`. */
  shutdownReason?: string;
}

/** Options for {@link forward}. */
export interface ForwardOptions<T> {
  /**
   * Convert a stream item into wire data. Default: the item itself. `ws`
   * picks the frame type from the encoded value: a `string` is sent as a
   * text frame, and so is a `number`, which `ws` converts with `toString()`
   * (`42` arrives as the text `"42"`). Anything else (`Buffer`,
   * `ArrayBuffer`, typed array) is sent as a binary frame.
   */
  encode?: (item: T) => SendData;
  /**
   * Slow-peer policy.
   *
   * - `"await"` (default) waits for each frame to be written. A slow peer
   *   only slows its own forwarder, but a multicast source keeps queueing
   *   items for it without bound.
   * - `"drop"` never waits and discards items while `bufferedAmount` exceeds
   *   `highWaterMark`.
   * - `"close"` never waits and closes the peer with 1013 once
   *   `bufferedAmount` exceeds `highWaterMark`.
   *
   * In `"drop"` and `"close"` modes a failed write is not reported by
   * `forward()`; the socket's own `error`/`close` reaches the connection
   * resource and ends forwarding. Items are sent while `bufferedAmount` is
   * at or below `highWaterMark`.
   */
  mode?: "await" | "drop" | "close";
  /** Byte threshold for the `"drop"` and `"close"` modes. Default 1 MiB. */
  highWaterMark?: number;
}

/** Options for {@link serve}. */
export interface ServeOptions {
  /** Passed to each client's {@link useConnection}. */
  connection?: ConnectionOptions;
  /**
   * Called when a client task fails. The client is closed regardless and the
   * server keeps serving. An exception thrown by this callback is reported
   * with `console.error` and otherwise ignored. Default: errors are discarded.
   */
  onError?: (error: unknown, request: IncomingMessage) => void;
}

/** Options for {@link heartbeat}. */
export interface HeartbeatOptions {
  /**
   * Milliseconds allowed for each ping to be written, and then for its pong
   * to arrive. A peer is terminated if a ping is not written within one
   * period or no pong arrives within one period after the write. Default
   * `30000`, at most `2147483647`.
   */
  period?: number;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`@effectionx/ws: ${message}`);
  }
}

// Mirrors `ws`'s own check, which throws from `close()` for other codes.
function isValidCloseCode(code: number): boolean {
  return (
    (code >= 1000 &&
      code <= 1014 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006) ||
    (code >= 3000 && code <= 4999)
  );
}

function assertCloseFrame(name: string, code: number, reason: string): void {
  assert(
    Number.isInteger(code) && isValidCloseCode(code),
    `${name}Code must be a sendable close code (got ${code})`,
  );
  assert(
    Buffer.byteLength(reason) <= 123,
    `${name}Reason must fit in 123 UTF-8 bytes (got ${Buffer.byteLength(reason)})`,
  );
}

// Don't relax this bound: Node runs a timer with a longer delay after 1 ms,
// so an oversized timeout would expire almost at once.
const MAX_DELAY = 2_147_483_647;

function assertDelay(name: string, delay: number, allowZero: boolean): void {
  assert(
    Number.isFinite(delay) && (allowZero ? delay >= 0 : delay > 0),
    `${name} must be a ${allowZero ? "non-negative" : "positive"} number of milliseconds (got ${delay})`,
  );
  assert(
    delay <= MAX_DELAY,
    `${name} must be at most ${MAX_DELAY} milliseconds, the longest delay a Node timer supports (got ${delay})`,
  );
}

function normalizeConnectionOptions(
  options: ConnectionOptions = {},
): Required<ConnectionOptions> {
  let {
    closeCode = 1000,
    closeReason = "resource released",
    closeTimeout = 3_000,
  } = options;
  assertCloseFrame("close", closeCode, closeReason);
  assertDelay("closeTimeout", closeTimeout, true);
  return { closeCode, closeReason, closeTimeout };
}

// Teardown must not throw before the socket is closed, so a frame `ws`
// rejects falls back to `terminate()`.
function closeOrTerminate(
  socket: WebSocket,
  code: number,
  reason: string,
): void {
  try {
    socket.close(code, reason);
  } catch {
    socket.terminate();
  }
}

/** Traffic a server socket received before {@link useConnection} claimed it. */
interface Held {
  messages: WsMessage[];
  close?: WsClose;
  error?: Error;
  /** Detach the hold and forget the record. Idempotent. */
  release(): void;
}

const held = new WeakMap<WebSocket, Held>();

/** How {@link serve} ends admission on the server whose accept loop it owns. */
const stopAccepting = new WeakMap<WebSocketServer, () => void>();

// Installed synchronously on `connection`, so the socket is never without an
// `error` listener and frames that arrive before it is claimed keep their order.
function hold(socket: WebSocket, unclaimed: Set<Held>): Held {
  let owner: Set<Held> | undefined = unclaimed;
  let onMessage = (data: RawData, isBinary: boolean) => {
    record.messages.push({ data, isBinary });
  };
  let onError = (error: Error) => {
    record.error ??= error;
  };
  // Let go at `close`, after which `ws` emits nothing: the record `held`
  // keeps for a late claim must not pin the server through `unclaimed`.
  let onClose = (code: number, reason: Buffer) => {
    record.close = { code, reason };
    detach();
  };
  let detach = () => {
    socket.off("message", onMessage);
    socket.off("error", onError);
    socket.off("close", onClose);
    owner?.delete(record);
    owner = undefined;
  };
  let record: Held = {
    messages: [],
    release() {
      detach();
      held.delete(socket);
    },
  };
  socket.on("message", onMessage);
  socket.on("error", onError);
  socket.on("close", onClose);
  held.set(socket, record);
  unclaimed.add(record);
  return record;
}

function ignoreError(): void {}

/**
 * The first `error` of an emitter, recorded by a listener attached
 * synchronously so that an emission before any task is waiting is neither
 * missed nor an unhandled `error` that kills the process.
 */
interface FirstError {
  listener: (error: Error) => void;
  operation: Operation<never>;
}

function firstError(): FirstError {
  let error = withResolvers<Error>();
  return {
    listener: (e) => error.resolve(e),
    operation: call(function* (): Operation<never> {
      throw yield* error.operation;
    }),
  };
}

/**
 * `ws` sockets and servers are both `EventEmitter`s and `EventTarget`s, and
 * `@effectionx/node/events` prefers the `EventTarget` side, which wraps
 * arguments in an `Event`. This view hides `addEventListener` so listeners
 * receive the Node argument tuples (`isBinary`, close `reason`, errors).
 */
function emitter(target: EventEmitter): EventEmitterLike {
  return {
    on: (event, listener) => {
      target.on(event, listener);
    },
    off: (event, listener) => {
      target.off(event, listener);
    },
  };
}

function flushed(
  start: (done: (error?: Error) => void) => void,
): Operation<void> {
  return call(function* () {
    let written = withResolvers<void>();
    try {
      start((error) => (error ? written.reject(error) : written.resolve()));
    } catch (error) {
      written.reject(error as Error);
    }
    yield* written.operation;
  });
}

function singleSubscription<T, R>(
  next: () => Operation<IteratorResult<T, R>>,
  message: string,
): Stream<T, R> {
  let subscribed = false;
  let subscription: Subscription<T, R> = { next };
  return {
    *[Symbol.iterator]() {
      assert(!subscribed, message);
      subscribed = true;
      return subscription;
    },
  };
}

/**
 * Wrap a `ws` socket in a scope-bound {@link WsConnection}.
 *
 * Accepts server-side sockets, which are already open, and client-side
 * sockets, which are awaited until `open`. If the handshake fails the
 * operation throws the socket's error; if the caller is halted during the
 * handshake the socket is terminated. (On Effection 3 a failed resource
 * initialization fails the caller's scope; wrap the call in `scoped()` to
 * catch it.) Inbound messages are buffered from the moment this resource
 * initializes; for a socket accepted by {@link useWebSocketServer}, from the
 * moment the server accepted it, and an `error` the socket emitted before
 * being claimed is thrown here. A socket `error` after opening fails the
 * owning scope. When the owning scope exits, the socket is closed with
 * `closeCode`/`closeReason` and terminated if the close handshake has not
 * finished within `closeTimeout`.
 *
 * @param socket - a `ws` socket in the CONNECTING or OPEN state
 * @param options - close code, reason and timeout used at teardown
 * @returns the open connection
 */
export function useConnection(
  socket: WebSocket,
  options: ConnectionOptions = {},
): Operation<WsConnection> {
  let { closeCode, closeReason, closeTimeout } =
    normalizeConnectionOptions(options);
  return resource(function* (provide) {
    let events = emitter(socket);
    let messages = createQueue<WsMessage, WsClose>();
    let closed = withResolvers<WsClose>();
    let watcher: Task<void> | undefined;
    let onMessage = (data: RawData, isBinary: boolean) => {
      messages.add({ data, isBinary });
    };
    let onClose = (code: number, reason: Buffer) => {
      let info = { code, reason };
      messages.close(info);
      closed.resolve(info);
    };
    // Handing over from the server's hold and attaching these listeners is
    // one synchronous step, so no frame is lost or delivered twice.
    let early = held.get(socket);
    early?.release();
    let failure = firstError();
    socket.on("error", failure.listener);
    socket.on("message", onMessage);
    socket.on("close", onClose);
    if (early) {
      for (let message of early.messages) {
        messages.add(message);
      }
      if (early.close) {
        onClose(early.close.code, early.close.reason);
      }
    }

    yield* ensure(function* () {
      try {
        // Errors during the close handshake (e.g. a peer reset) are not
        // application failures, so stop the watcher before closing. On
        // Effection 3, halting a watcher that already failed rethrows its
        // error, which must not skip the close below.
        if (watcher) {
          try {
            yield* watcher.halt();
          } catch {}
        }
        if (socket.readyState === WebSocket.CLOSED) {
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          closeOrTerminate(socket, closeCode, closeReason);
        } else if (socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        }
        yield* race([
          closed.operation,
          call(function* () {
            yield* sleep(closeTimeout);
            socket.terminate();
            return yield* closed.operation;
          }),
        ]);
      } finally {
        socket.off("error", failure.listener);
        socket.off("message", onMessage);
        socket.off("close", onClose);
      }
    });

    if (early?.error) {
      throw early.error;
    }
    if (socket.readyState === WebSocket.CONNECTING) {
      yield* race([once(events, "open"), failure.operation]);
    }
    // A held server socket may have closed before it was claimed; its
    // stream then replays what arrived and completes with that close.
    assert(
      socket.readyState === WebSocket.OPEN || early !== undefined,
      `socket must be open to provide a connection (readyState=${socket.readyState})`,
    );

    watcher = yield* spawn(() => failure.operation);

    let stream = singleSubscription(
      () => messages.next(),
      "a WsConnection has one message buffer and supports a single subscription",
    );

    yield* provide({
      socket,
      get readyState() {
        return socket.readyState;
      },
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
      get protocol() {
        return socket.protocol;
      },
      send: (data, sendOptions) =>
        flushed((done) => socket.send(data, sendOptions ?? {}, done)),
      ping: (data) => flushed((done) => socket.ping(data, undefined, done)),
      [Symbol.iterator]: stream[Symbol.iterator],
    });
  });
}

/**
 * Ping the peer once per `period` and `terminate()` it when it stops
 * answering, adapting the algorithm in the `ws` README. Each ping gets one
 * period to be written out, so a peer that stops reading while frames are
 * queued is caught too, and then one full period after the write for its
 * pong. A pong that arrives before the write completes counts. Run it
 * alongside the read loop:
 *
 * ```ts
 * yield* spawn(() => heartbeat(connection, { period: 30_000 }));
 * ```
 *
 * Termination reaches the read loop as a stream close with code 1006. It
 * returns as soon as the socket closes, including while a ping is being
 * written, without waiting out the period.
 *
 * @param connection - the connection to monitor
 * @param options - ping period
 * @returns an operation that runs until the socket closes or the peer is
 *   terminated
 */
export function heartbeat(
  connection: WsConnection,
  options: HeartbeatOptions = {},
): Operation<void> {
  let { period = 30_000 } = options;
  assertDelay("heartbeat period", period, false);
  return call(function* () {
    let socket = connection.socket;
    let events = emitter(socket);
    let alive = true;
    let onPong = () => {
      alive = true;
    };
    let elapsed = call(function* () {
      yield* sleep(period);
      return "elapsed" as const;
    });
    let closed = call(function* () {
      yield* once(events, "close");
      return "closed" as const;
    });
    let ping = call(function* () {
      try {
        yield* connection.ping();
        return "written" as const;
      } catch {
        // The socket died mid-ping; its connection resource reports that.
        return "failed" as const;
      }
    });
    socket.on("pong", onPong);
    try {
      while (socket.readyState === WebSocket.OPEN) {
        alive = false;
        let write = yield* race([ping, elapsed, closed]);
        if (write === "elapsed") {
          socket.terminate();
          return;
        }
        if (write !== "written" || socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if ((yield* race([elapsed, closed])) === "closed") {
          return;
        }
        if (!alive) {
          socket.terminate();
          return;
        }
      }
    } finally {
      socket.off("pong", onPong);
    }
  });
}

/**
 * Send every item of `source` to `connection` until the source completes, the
 * peer disconnects, or, in `"close"` mode, the peer falls too far behind.
 *
 * To broadcast, run one `forward()` per client over the same Signal or
 * Channel: each subscriber gets its own queue, so a slow client only slows
 * itself. A plain Stream is not multicast; forwarding it to several clients
 * re-runs its upstream work once per subscription.
 *
 * @param source - the stream to transmit
 * @param connection - the destination peer
 * @param options - encoding and slow-peer policy
 * @returns an operation that completes when the source ends or the peer is gone
 */
export function forward<T>(
  source: Stream<T, unknown>,
  connection: WsConnection,
  options: ForwardOptions<T> = {},
): Operation<void> {
  let {
    encode = (item: T) => item as unknown as SendData,
    mode = "await",
    highWaterMark = 1 << 20,
  } = options;
  assert(highWaterMark > 0, "highWaterMark must be positive");
  let pump = call(function* () {
    for (let item of yield* each(source)) {
      if (connection.readyState !== WebSocket.OPEN) {
        return;
      }
      if (mode === "await") {
        yield* connection.send(encode(item));
      } else if (connection.bufferedAmount <= highWaterMark) {
        connection.socket.send(encode(item), ignoreError);
      } else if (mode === "close") {
        connection.socket.close(1013, "backpressure limit exceeded");
        return;
      }
      yield* each.next();
    }
  });
  return call(function* () {
    if (connection.readyState !== WebSocket.OPEN) {
      return;
    }
    // Racing `close` rather than relying on sends failing means a forwarder
    // over a quiet source still stops as soon as the peer leaves.
    yield* race([once(emitter(connection.socket), "close"), pump]);
  });
}

/**
 * Accept clients forever, running `handler` in its own task for each one.
 *
 * The accept loop waits until the new task has wrapped its socket with
 * {@link useConnection} before accepting the next client, so every accepted
 * socket always has an owner. A failing handler, or a socket error on its
 * connection, closes that client and is reported to `onError`; the server
 * keeps serving. A returning handler closes its client with the connection's
 * `closeCode`. When `serve()` unwinds it first calls
 * {@link WsServer.closeClients}, so on whole-server shutdown clients see the
 * server's `shutdownCode`.
 *
 * `serve()` is the server's only accept loop, so when it unwinds, even if
 * halted while the server's scope lives on, the server stops accepting: a
 * server on its own `port` stops listening, `ws` stops handling upgrades
 * from an external `server`, and `handleUpgrade` answers 503. Connected
 * clients are closed with `shutdownCode` as above. To serve again, create a
 * new server.
 *
 * `connection` options are validated and copied when `serve()` is called,
 * so invalid values throw here rather than failing each client, and later
 * changes to the object have no effect.
 *
 * Each handler runs in an isolated root task so its failure cannot reach
 * the server scope; halting `serve()` still halts it and waits for its
 * cleanup. Context values set around `serve()` are not visible to the
 * handler; pass what it needs through its closure.
 *
 * @param server - the accept stream from {@link useWebSocketServer}
 * @param handler - per-client operation; the client is closed when it returns
 * @param options - connection options and error observer
 * @returns an operation that runs until the surrounding scope exits
 */
export function serve(
  server: WsServer,
  handler: (
    connection: WsConnection,
    request: IncomingMessage,
  ) => Operation<void>,
  options: ServeOptions = {},
): Operation<never> {
  let { onError = () => {} } = options;
  let connectionOptions = normalizeConnectionOptions(options.connection);
  return call(function* (): Operation<never> {
    let accept = yield* server;
    try {
      while (true) {
        let {
          value: { socket, request },
        } = yield* accept.next();
        let claimed = withResolvers<void>();
        let reported = false;
        let report = (error: unknown) => {
          if (reported) {
            return;
          }
          reported = true;
          try {
            onError(error, request);
          } catch (observerError) {
            console.error(
              "@effectionx/ws: serve() onError callback threw",
              observerError,
            );
          }
        };
        // Each client runs in its own root task so its failure can never
        // reach the server scope. On Effection 3, halting a scope that is
        // already failing rethrows the failure from the halt, past any
        // catch inside it, and a `createScope(parent)` child carries that
        // failure into the parent's teardown. The wrapper owns the root task:
        // it halts it on cancellation and reports whatever that halt throws.
        // The client task does not inherit context from the server scope.
        yield* spawn(function* () {
          let client: Task<void> | undefined;
          let settled = false;
          yield* ensure(function* () {
            claimed.resolve();
            if (client && !settled) {
              try {
                yield* client.halt();
              } catch (error) {
                report(error);
              }
            }
          });
          client = run(function* () {
            try {
              yield* scoped(function* () {
                let connection = yield* useConnection(
                  socket,
                  connectionOptions,
                );
                claimed.resolve();
                yield* handler(connection, request);
              });
            } catch (error) {
              report(error);
            } finally {
              claimed.resolve();
            }
          });
          try {
            yield* client;
          } catch (error) {
            report(error);
          }
          // Not in a `finally`: a halted wrapper unwinds through it while the
          // client is still running.
          settled = true;
        });
        yield* claimed.operation;
      }
    } finally {
      // The accept stream allows one subscription, so a client admitted
      // after this loop is gone would wait in the queue with no owner.
      stopAccepting.get(server.webSocketServer)?.();
      // Child tasks are destroyed after this body unwinds, so this is the
      // only point where the server's shutdown code can reach clients before
      // each connection closes with its own `closeCode`.
      server.closeClients();
    }
  });
}

/**
 * Run a `ws` `WebSocketServer` as a scope-bound resource.
 *
 * With `port`, initialization completes once the internal HTTP server is
 * listening and throws on startup failures such as `EADDRINUSE`. Accepted
 * connections are queued until the accept loop reads them. On scope exit
 * the server stops accepting, closes every open client with
 * `shutdownCode`/`shutdownReason`, terminates clients that have not closed
 * within `shutdownTimeout`, and waits for the server's `close` event.
 * Each accepted socket's messages, close and `error` are held from the moment
 * of acceptance until {@link useConnection} claims it. A server
 * `error` after startup fails the owning scope. When {@link serve} unwinds,
 * the server stops accepting before its scope exits.
 *
 * With an external `server` or `noServer`, `ws` never closes your HTTP
 * server; own it as a separate resource created before this one.
 *
 * ```ts
 * let server = yield* useWebSocketServer({ port: 8080 });
 * yield* serve(server, function* (connection) {
 *   for (let message of yield* each(connection)) {
 *     yield* connection.send(message.data, { binary: message.isBinary });
 *     yield* each.next();
 *   }
 * });
 * ```
 *
 * @param options - `ws` server options plus shutdown policy
 * @returns the accept stream
 */
export function useWebSocketServer(
  options: WsServerOptions,
): Operation<WsServer> {
  let {
    shutdownTimeout = 3_000,
    shutdownCode = 1001,
    shutdownReason = "server shutting down",
    ...serverOptions
  } = options;
  assertCloseFrame("shutdown", shutdownCode, shutdownReason);
  assert(
    (serverOptions as ServerOptions).clientTracking !== false,
    "clientTracking must stay enabled: shutdown enumerates wss.clients",
  );
  assertDelay("shutdownTimeout", shutdownTimeout, true);
  return resource(function* (provide) {
    // Keep this after the spread: an explicit `clientTracking: undefined`
    // overrides the `ws` default and leaves `wss.clients` undefined, so
    // shutdown would throw before closing the server.
    let wss = new WebSocketServer({ ...serverOptions, clientTracking: true });
    let events = emitter(wss);
    let pending = createQueue<WsConnectionRequest, never>();
    let closed = withResolvers<void>();
    let watcher: Task<void> | undefined;
    let unclaimed = new Set<Held>();
    let deadlines = new Set<ReturnType<typeof setTimeout>>();
    let covered = new WeakSet<WebSocket>();
    let accepting = true;
    let onConnection = (socket: WebSocket, request: IncomingMessage) => {
      hold(socket, unclaimed);
      pending.add({ socket, request });
    };
    // Detaching and closing happen in one synchronous step, and `ws`
    // rejects upgrades that complete after close(), so no client can be
    // accepted unseen. Existing clients are left to `closeClients`.
    let stopAcceptingClients = () => {
      if (!accepting) {
        return;
      }
      accepting = false;
      wss.off("connection", onConnection);
      wss.close();
    };
    let onClose = () => closed.resolve();
    // Each call bounds only the clients it saw, so a client accepted after
    // an earlier call keeps its own full shutdownTimeout.
    let closeClients = () => {
      let sockets: WebSocket[] = [];
      for (let socket of wss.clients) {
        if (covered.has(socket)) {
          continue;
        }
        covered.add(socket);
        sockets.push(socket);
        if (socket.readyState === WebSocket.OPEN) {
          closeOrTerminate(socket, shutdownCode, shutdownReason);
        }
      }
      if (sockets.length === 0) {
        return;
      }
      let deadline = setTimeout(() => {
        deadlines.delete(deadline);
        for (let socket of sockets) {
          socket.terminate();
        }
      }, shutdownTimeout);
      deadlines.add(deadline);
    };
    let failure = firstError();
    wss.on("error", failure.listener);
    wss.on("connection", onConnection);
    wss.on("close", onClose);

    yield* ensure(function* () {
      try {
        if (watcher) {
          try {
            yield* watcher.halt();
          } catch {}
        }
        stopAcceptingClients();
        // Covers sockets accepted but never handed to a connection task.
        closeClients();
        yield* closed.operation;
        // The server's `close` can precede its clients' (an owned HTTP server
        // does not count upgraded sockets); the deadline bounds this wait.
        for (let socket of wss.clients) {
          if (socket.readyState !== WebSocket.CLOSED) {
            yield* once(emitter(socket), "close");
          }
        }
      } finally {
        for (let deadline of deadlines) {
          clearTimeout(deadline);
        }
        for (let record of unclaimed) {
          record.release();
        }
        wss.off("error", failure.listener);
        wss.off("close", onClose);
      }
    });

    if (serverOptions.port !== undefined) {
      yield* race([once(events, "listening"), failure.operation]);
    }

    watcher = yield* spawn(() => failure.operation);

    let stream = singleSubscription(
      () => pending.next(),
      "a WsServer has one accept buffer and supports a single accept loop",
    );

    let server: WsServer = {
      webSocketServer: wss,
      address: () => wss.address(),
      closeClients,
      [Symbol.iterator]: stream[Symbol.iterator],
    };
    stopAccepting.set(wss, stopAcceptingClients);
    yield* provide(server);
  });
}
