import type { Socket } from "node:net";
import { createConnection, createServer } from "node:net";
import { describe, it } from "@effectionx/vitest";
import {
  type Operation,
  type Stream,
  createContext,
  createSignal,
  each,
  ensure,
  resource,
  scoped,
  spawn,
  suspend,
  withResolvers,
} from "effection";
import { expect } from "expect";
import { WebSocket } from "ws";

import {
  type WsClose,
  type WsConnection,
  type WsMessage,
  type WsServer,
  forward,
  heartbeat,
  serve,
  useConnection,
  useWebSocketServer,
} from "./mod.ts";

const Probe = createContext<string>("@effectionx/ws/test-probe", "default");

function portOf(server: WsServer): number {
  let address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error(`expected an AddressInfo, got ${String(address)}`);
  }
  return address.port;
}

function useClient(port: number, autoPong = true): Operation<WsConnection> {
  return useConnection(new WebSocket(`ws://127.0.0.1:${port}`, { autoPong }));
}

function* collect(
  connection: WsConnection,
): Operation<{ messages: WsMessage[]; close: WsClose }> {
  let subscription = yield* connection;
  let messages: WsMessage[] = [];
  let next = yield* subscription.next();
  while (!next.done) {
    messages.push(next.value);
    next = yield* subscription.next();
  }
  return { messages, close: next.value };
}

function* echo(connection: WsConnection): Operation<void> {
  for (let message of yield* each(connection)) {
    yield* connection.send(message.data, { binary: message.isBinary });
    yield* each.next();
  }
}

describe("@effectionx/ws", () => {
  it("echoes text and binary frames through serve()", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    yield* spawn(() => serve(server, echo));

    let client = yield* useClient(portOf(server));
    let subscription = yield* client;

    yield* client.send("hello");
    let text = yield* subscription.next();
    expect(text.done).toBe(false);
    expect((text.value as WsMessage).isBinary).toBe(false);
    expect(String((text.value as WsMessage).data)).toEqual("hello");

    yield* client.send(Buffer.from([0, 1, 2, 255]));
    let binary = yield* subscription.next();
    expect((binary.value as WsMessage).isBinary).toBe(true);
    expect([...((binary.value as WsMessage).data as Buffer)]).toEqual([
      0, 1, 2, 255,
    ]);
  });

  it("closes a client with the connection's code when the handler returns", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    yield* spawn(() =>
      serve(server, function* () {}, {
        connection: { closeCode: 4000, closeReason: "done" },
      }),
    );

    let client = yield* useClient(portOf(server));
    let { close } = yield* collect(client);
    expect(close.code).toEqual(4000);
    expect(close.reason.toString()).toEqual("done");
  });

  it("closes live clients with the shutdown code when the server scope exits", function* () {
    let port = withResolvers<number>();
    let connected = withResolvers<void>();
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({
        port: 0,
        host: "127.0.0.1",
        shutdownCode: 4001,
        shutdownReason: "bye",
      });
      port.resolve(portOf(server));
      yield* serve(server, function* () {
        connected.resolve();
        yield* suspend();
      });
    });

    let client = yield* useClient(yield* port.operation);
    yield* connected.operation;
    yield* serverTask.halt();

    let { close } = yield* collect(client);
    expect(close.code).toEqual(4001);
    expect(close.reason.toString()).toEqual("bye");
  });

  it("closes clients that were accepted but never handed to a connection", function* () {
    let port = withResolvers<number>();
    let accepted = withResolvers<void>();
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
      port.resolve(portOf(server));
      let subscription = yield* server;
      yield* subscription.next();
      accepted.resolve();
      yield* suspend();
    });

    let client = yield* useClient(yield* port.operation);
    yield* accepted.operation;
    yield* serverTask.halt();

    let { close } = yield* collect(client);
    expect(close.code).toEqual(1001);
  });

  it("terminates peers that ignore the close handshake after the timeout", function* () {
    let port = withResolvers<number>();
    let connected = withResolvers<WebSocket>();
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({
        port: 0,
        host: "127.0.0.1",
        shutdownTimeout: 10,
      });
      port.resolve(portOf(server));
      // Each connection waits out its own closeTimeout before the server
      // sweep runs, so both bounds apply to a peer that never answers.
      yield* serve(
        server,
        function* (connection) {
          connected.resolve(connection.socket);
          yield* suspend();
        },
        { connection: { closeTimeout: 10 } },
      );
    });

    // A raw socket whose close frame never gets answered: pausing the client
    // stops it from reading the server's close frame.
    let raw = new WebSocket(`ws://127.0.0.1:${yield* port.operation}`);
    yield* useConnection(raw);
    let serverSide = yield* connected.operation;
    raw.pause();

    yield* serverTask.halt();
    expect(serverSide.readyState).toEqual(WebSocket.CLOSED);
    raw.resume();
  });

  it("isolates a failing handler and reports it to onError", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let errors: unknown[] = [];
    let reported = withResolvers<void>();
    let first = true;
    yield* spawn(() =>
      serve(
        server,
        function* (connection) {
          if (first) {
            first = false;
            throw new Error("boom");
          }
          yield* echo(connection);
        },
        {
          onError: (error) => {
            errors.push(error);
            reported.resolve();
          },
        },
      ),
    );

    let failed = yield* useClient(portOf(server));
    let { close } = yield* collect(failed);
    expect(close.code).toEqual(1000);
    // The client can see the close before the server reports the failure.
    yield* reported.operation;
    expect(errors).toEqual([new Error("boom")]);

    let healthy = yield* useClient(portOf(server));
    let subscription = yield* healthy;
    yield* healthy.send("still serving");
    let next = yield* subscription.next();
    expect(String((next.value as WsMessage).data)).toEqual("still serving");
    expect(errors).toEqual([new Error("boom")]);
  });

  it("fails with the connection error when the client handshake fails", function* () {
    let port = yield* closedPort();
    let error: unknown;
    try {
      yield* scoped(() => useClient(port));
    } catch (e) {
      error = e;
    }
    expect((error as NodeJS.ErrnoException).code).toEqual("ECONNREFUSED");
  });

  it("terminates a client socket halted during the handshake", function* () {
    let { port, connected } = yield* useSilentListener();
    let raw = new WebSocket(`ws://127.0.0.1:${port}`);
    let task = yield* spawn(() => useConnection(raw));
    yield* connected;
    yield* task.halt();
    expect(raw.readyState).toEqual(WebSocket.CLOSED);
    expect(raw.listenerCount("error")).toEqual(0);
    expect(raw.listenerCount("close")).toEqual(0);
    expect(raw.listenerCount("open")).toEqual(0);
  });

  it("fails startup with EADDRINUSE and does not leak the server", function* () {
    let first = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let error: unknown;
    try {
      yield* scoped(() =>
        useWebSocketServer({ port: portOf(first), host: "127.0.0.1" }),
      );
    } catch (e) {
      error = e;
    }
    expect((error as NodeJS.ErrnoException).code).toEqual("EADDRINUSE");
  });

  it("removes every listener it registered when the connection scope exits", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    yield* spawn(() => serve(server, echo));
    let raw = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
    let before = raw
      .eventNames()
      .map((name) => [name, raw.listenerCount(name)]);
    yield* scoped(function* () {
      let connection = yield* useConnection(raw);
      yield* spawn(() => heartbeat(connection, { period: 60_000 }));
      yield* spawn(() => forward(createSignal<string, never>(), connection));
      yield* connection.send("ping");
    });
    expect(raw.readyState).toEqual(WebSocket.CLOSED);
    expect(
      raw.eventNames().map((name) => [name, raw.listenerCount(name)]),
    ).toEqual(before);
  });

  it("forwards a shared signal to every client, preserving binary frames", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let hub = createSignal<Buffer, never>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        let forwarding = yield* spawn(() => forward(hub, connection));
        // The write completes on I/O, after the forwarder has subscribed.
        yield* connection.send("ready");
        yield* forwarding;
      }),
    );

    let a = yield* useClient(portOf(server));
    let b = yield* useClient(portOf(server));
    let subA = yield* a;
    let subB = yield* b;
    for (let sub of [subA, subB]) {
      let next = yield* sub.next();
      expect(String((next.value as WsMessage).data)).toEqual("ready");
    }

    hub.send(Buffer.from([9, 8, 7]));

    for (let sub of [subA, subB]) {
      let next = yield* sub.next();
      let message = next.value as WsMessage;
      expect(message.isBinary).toBe(true);
      expect([...(message.data as Buffer)]).toEqual([9, 8, 7]);
    }
  });

  it("stops forwarding when the peer disconnects even if the source is quiet", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let finished = withResolvers<void>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        yield* forward(createSignal<string, never>(), connection);
        finished.resolve();
      }),
    );
    yield* scoped(function* () {
      yield* useClient(portOf(server));
    });
    yield* finished.operation;
  });

  it("heartbeat terminates a peer that never pongs and keeps a responsive one", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let closes: number[] = [];
    let silentClosed = withResolvers<void>();
    yield* spawn(() =>
      serve(server, function* (connection, request) {
        let silent = request.url === "/silent";
        let beat = yield* spawn(() => heartbeat(connection, { period: 20 }));
        if (silent) {
          let { close } = yield* collect(connection);
          closes.push(close.code);
          silentClosed.resolve();
        } else {
          yield* beat;
        }
      }),
    );

    let silent = yield* useConnection(
      new WebSocket(`ws://127.0.0.1:${portOf(server)}/silent`, {
        autoPong: false,
      }),
    );
    let responsive = yield* useClient(portOf(server));
    yield* silentClosed.operation;
    expect(closes).toEqual([1006]);
    let { close } = yield* collect(silent);
    expect(close.code).toEqual(1006);
    expect(responsive.readyState).toEqual(WebSocket.OPEN);
  });

  it("reports a real socket error to onError, closes that client and keeps serving", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let reported = withResolvers<unknown>();
    yield* spawn(() =>
      serve(server, echo, { onError: (error) => reported.resolve(error) }),
    );
    let bad = yield* useClient(portOf(server));
    // An unmasked client frame is a protocol error on the server side.
    rawSocketOf(bad.socket).write(Buffer.from([0x81, 0x00]));
    let { close } = yield* collect(bad);
    expect(close.code).toEqual(1002);
    let error = yield* reported.operation;
    expect((error as { code?: string }).code).toEqual("WS_ERR_EXPECTED_MASK");

    let healthy = yield* useClient(portOf(server));
    let subscription = yield* healthy;
    yield* healthy.send("still serving");
    let next = yield* subscription.next();
    expect(String((next.value as WsMessage).data)).toEqual("still serving");
  });

  it("closes the client after an error even though the failed watcher is halted", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let errors: unknown[] = [];
    let reported = withResolvers<void>();
    let first = true;
    yield* spawn(() =>
      serve(
        server,
        function* (connection) {
          if (first) {
            first = false;
            connection.socket.emit("error", new Error("injected"));
            yield* suspend();
          }
          yield* echo(connection);
        },
        {
          onError: (error) => {
            errors.push(error);
            reported.resolve();
          },
          connection: { closeCode: 4002 },
        },
      ),
    );
    let client = yield* useClient(portOf(server));
    let { close } = yield* collect(client);
    expect(close.code).toEqual(4002);
    yield* reported.operation;
    expect(errors).toEqual([new Error("injected")]);

    let healthy = yield* useClient(portOf(server));
    let subscription = yield* healthy;
    yield* healthy.send("still serving");
    let next = yield* subscription.next();
    expect(String((next.value as WsMessage).data)).toEqual("still serving");
    expect(errors).toEqual([new Error("injected")]);
  });

  it("reports a client that fails while the server shuts down, without failing the server's owner", function* () {
    let errors: unknown[] = [];
    let outcome: unknown = "ok";
    try {
      yield* scoped(function* () {
        let server = yield* useWebSocketServer({
          port: 0,
          host: "127.0.0.1",
          shutdownTimeout: 50,
        });
        yield* spawn(() =>
          serve(
            server,
            function* (connection) {
              connection.socket.emit("error", new Error("injected"));
              yield* suspend();
            },
            {
              onError: (error) => errors.push(error),
              connection: { closeCode: 4002, closeTimeout: 5000 },
            },
          ),
        );
        // A raw TCP peer that completes the upgrade and never answers the
        // close frame pins the failed client inside its close wait while
        // this scope exits.
        let raw = createConnection(portOf(server), "127.0.0.1");
        let closeFrame = withResolvers<void>();
        let seen = Buffer.alloc(0);
        let onData = (chunk: Buffer) => {
          seen = Buffer.concat([seen, chunk]);
          let end = seen.indexOf("\r\n\r\n");
          if (end >= 0 && seen[end + 4] === 0x88) {
            closeFrame.resolve();
          }
        };
        raw.on("data", onData);
        yield* ensure(() => {
          raw.off("data", onData);
          raw.destroy();
        });
        raw.write(
          "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
        yield* closeFrame.operation;
      });
    } catch (error) {
      outcome = error;
    }
    expect({ outcome, errors }).toEqual({
      outcome: "ok",
      errors: [new Error("injected")],
    });
  });

  it("finishes the handler's cleanup before serve() halts, even if the handler ignores the close", function* () {
    let server = yield* useWebSocketServer({
      port: 0,
      host: "127.0.0.1",
      shutdownTimeout: 50,
    });
    let errors: unknown[] = [];
    let cleaned = false;
    let entered = withResolvers<WebSocket>();
    let serving = yield* spawn(() =>
      serve(
        server,
        function* (connection) {
          yield* ensure(() => {
            cleaned = true;
          });
          entered.resolve(connection.socket);
          yield* suspend();
        },
        { onError: (error) => errors.push(error) },
      ),
    );
    yield* useClient(portOf(server));
    let socket = yield* entered.operation;
    yield* serving.halt();
    expect({
      cleaned,
      errors,
      listeners: socket
        .eventNames()
        .map((name) => [name, socket.listenerCount(name)]),
    }).toEqual({
      cleaned: true,
      errors: [],
      // `ws` client tracking's own listener, removed only with the server.
      listeners: [["close", 1]],
    });
  });

  it("runs handlers outside the context of serve(), in an isolated root", function* () {
    yield* Probe.set("serve");
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let seen = withResolvers<string>();
    yield* spawn(() =>
      serve(server, function* () {
        seen.resolve(yield* Probe.expect());
        yield* suspend();
      }),
    );
    yield* useClient(portOf(server));
    // A documented limitation: isolating client failures on Effection 3
    // needs a root task, which starts from the default context.
    expect(yield* seen.operation).toEqual("default");
  });

  it("closeClients bounds only the clients it covered and gives later clients their own deadline", function* () {
    let server = yield* useWebSocketServer({
      port: 0,
      host: "127.0.0.1",
      shutdownTimeout: 300,
    });
    let accept = yield* server;
    let early = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
    yield* useConnection(early);
    early.pause();
    let earlySide = (yield* accept.next()).value.socket;

    server.closeClients();

    let late = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
    yield* useConnection(late);
    late.pause();
    let lateSide = (yield* accept.next()).value.socket;
    // The late client must be tracked while the early deadline is pending.
    expect(earlySide.readyState).toEqual(WebSocket.CLOSING);

    if (earlySide.readyState !== WebSocket.CLOSED) {
      yield* closeOf(earlySide);
    }
    expect(lateSide.readyState).toEqual(WebSocket.OPEN);

    server.closeClients();
    if (lateSide.readyState !== WebSocket.CLOSED) {
      yield* closeOf(lateSide);
    }
    expect(lateSide.readyState).toEqual(WebSocket.CLOSED);
    early.resume();
    late.resume();
  });

  it("holds frames and the close that arrive before a socket is claimed", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let accept = yield* server;
    yield* scoped(function* () {
      let client = yield* useClient(portOf(server));
      yield* client.send("one");
      yield* client.send(Buffer.from([1, 2]));
      yield* client.send("three");
    });
    // The client's close handshake completed, so the server has read every
    // frame and the close before the accept loop looks at the socket.
    let { value } = yield* accept.next();
    let socket = value.socket;
    let result = yield* scoped(function* () {
      return yield* collect(yield* useConnection(socket));
    });
    expect(result.messages.map((m) => [String(m.data), m.isBinary])).toEqual([
      ["one", false],
      [String(Buffer.from([1, 2])), true],
      ["three", false],
    ]);
    expect(result.close.code).toEqual(1000);
    expect(listenersOf(socket)).toEqual(SERVER_OWN);
  });

  it("hands held frames over without loss or duplication while the socket stays open", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let accept = yield* server;
    let client = yield* useClient(portOf(server));
    let pong = withResolvers<void>();
    let onPong = () => pong.resolve();
    client.socket.on("pong", onPong);
    try {
      yield* client.send("early");
      // The server answers the ping only after reading "early".
      yield* client.ping();
      yield* pong.operation;
    } finally {
      client.socket.off("pong", onPong);
    }

    let { value } = yield* accept.next();
    let socket = value.socket;
    yield* scoped(function* () {
      let connection = yield* useConnection(socket);
      let subscription = yield* connection;
      let first = yield* subscription.next();
      expect(String((first.value as WsMessage).data)).toEqual("early");
      yield* client.send("late");
      let second = yield* subscription.next();
      expect(String((second.value as WsMessage).data)).toEqual("late");
    });
    expect(listenersOf(socket)).toEqual(SERVER_OWN);
  });

  it("survives a socket error before the socket is claimed and reports it on claim", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let accept = yield* server;
    let client = yield* useClient(portOf(server));
    rawSocketOf(client.socket).write(Buffer.from([0x81, 0x00]));
    let { close } = yield* collect(client);
    expect(close.code).toEqual(1002);

    let { value } = yield* accept.next();
    let error: unknown;
    try {
      yield* scoped(() => useConnection(value.socket));
    } catch (e) {
      error = e;
    }
    expect((error as { code?: string }).code).toEqual("WS_ERR_EXPECTED_MASK");
    expect(listenersOf(value.socket)).toEqual(SERVER_OWN);
  });

  it("releases never-claimed sockets when the server scope exits", function* () {
    let port = withResolvers<number>();
    let accepted = withResolvers<WebSocket>();
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
      port.resolve(portOf(server));
      let accept = yield* server;
      let { value } = yield* accept.next();
      accepted.resolve(value.socket);
      yield* suspend();
    });
    let client = yield* useClient(yield* port.operation);
    yield* client.send("never read");
    let socket = yield* accepted.operation;
    yield* serverTask.halt();
    expect(socket.readyState).toEqual(WebSocket.CLOSED);
    expect(listenersOf(socket)).toEqual(SERVER_OWN);
    let { close } = yield* collect(client);
    expect(close.code).toEqual(1001);
  });

  it("bounds the whole client close phase with shutdownTimeout", function* () {
    let port = withResolvers<number>();
    let sockets: WebSocket[] = [];
    let ready = withResolvers<void>();
    let clients = 3;
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({
        port: 0,
        host: "127.0.0.1",
        shutdownTimeout: 20,
        shutdownCode: 4003,
      });
      port.resolve(portOf(server));
      yield* serve(
        server,
        function* (connection) {
          sockets.push(connection.socket);
          if (sockets.length === clients) {
            ready.resolve();
          }
          yield* suspend();
        },
        // Far beyond the test timeout: only shutdownTimeout can end this.
        { connection: { closeTimeout: 600_000 } },
      );
    });
    let p = yield* port.operation;
    let raws: WebSocket[] = [];
    for (let i = 0; i < clients; i++) {
      let raw = new WebSocket(`ws://127.0.0.1:${p}`);
      yield* useConnection(raw);
      raws.push(raw);
    }
    yield* ready.operation;
    for (let raw of raws) {
      raw.pause();
    }
    yield* serverTask.halt();
    expect(sockets.map((s) => s.readyState)).toEqual([
      WebSocket.CLOSED,
      WebSocket.CLOSED,
      WebSocket.CLOSED,
    ]);
    for (let raw of raws) {
      raw.resume();
    }
  });

  it("forward drops items past highWaterMark in drop mode", function* () {
    let client = yield* forwardWithBufferedAmount("drop", [
      [0, "below"],
      [HIGH_WATER_MARK, "at"],
      [HIGH_WATER_MARK + 1, "above"],
      [0, "recovered"],
    ]);
    let subscription = yield* client;
    let received: string[] = [];
    for (let i = 0; i < 4; i++) {
      let next = yield* subscription.next();
      received.push(String((next.value as WsMessage).data));
    }
    expect(received).toEqual(["below", "at", "recovered", "end"]);
  });

  it("forward closes the peer with 1013 past highWaterMark in close mode", function* () {
    let client = yield* forwardWithBufferedAmount("close", [
      [0, "below"],
      [HIGH_WATER_MARK, "at"],
      [HIGH_WATER_MARK + 1, "above"],
      [0, "after"],
    ]);
    let { messages, close } = yield* collect(client);
    expect(messages.map((m) => String(m.data))).toEqual(["below", "at"]);
    expect(close.code).toEqual(1013);
  });

  it("heartbeat stops as soon as the socket closes and removes its pong listener", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let stopped = withResolvers<number>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        yield* heartbeat(connection, { period: 600_000 });
        stopped.resolve(connection.socket.listenerCount("pong"));
      }),
    );
    yield* scoped(function* () {
      yield* useClient(portOf(server));
    });
    expect(yield* stopped.operation).toEqual(0);
  });

  it("rejects close codes and reasons that ws cannot send", function* () {
    expect(() => useConnection({} as WebSocket, { closeCode: 1005 })).toThrow(
      /closeCode/,
    );
    expect(() =>
      useConnection({} as WebSocket, { closeReason: "x".repeat(124) }),
    ).toThrow(/closeReason/);
    expect(() => useWebSocketServer({ port: 0, shutdownCode: 999 })).toThrow(
      /shutdownCode/,
    );
    expect(() =>
      useWebSocketServer({ port: 0, shutdownReason: "é".repeat(62) }),
    ).toThrow(/shutdownReason/);
  });

  it("rejects clientTracking: false and nonsense timing options", function* () {
    expect(() =>
      useWebSocketServer({ port: 0, clientTracking: false } as never),
    ).toThrow(/clientTracking/);
    expect(() => useWebSocketServer({ port: 0, shutdownTimeout: -1 })).toThrow(
      /shutdownTimeout/,
    );
    expect(() =>
      useConnection({} as WebSocket, { closeTimeout: Number.NaN }),
    ).toThrow(/closeTimeout/);
  });
});

function* closedPort(): Operation<number> {
  return yield* scoped(function* () {
    let { port } = yield* useSilentListener();
    return port;
  });
}

// A TCP listener that accepts connections but never answers the HTTP upgrade.
function useSilentListener(): Operation<{
  port: number;
  connected: Operation<void>;
}> {
  return resource(function* (provide) {
    let server = createServer();
    let connected = withResolvers<void>();
    let listening = withResolvers<void>();
    let closed = withResolvers<void>();
    let onConnection = () => connected.resolve();
    let onListening = () => listening.resolve();
    server.on("connection", onConnection);
    server.on("listening", onListening);
    yield* ensure(function* () {
      try {
        server.close(() => closed.resolve());
        yield* closed.operation;
      } finally {
        server.off("connection", onConnection);
        server.off("listening", onListening);
      }
    });
    server.listen(0, "127.0.0.1");
    yield* listening.operation;
    let address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected an AddressInfo");
    }
    yield* provide({ port: address.port, connected: connected.operation });
  });
}

const HIGH_WATER_MARK = 10;

// The `close` listener `ws` adds to server-side sockets for client tracking.
const SERVER_OWN = { close: 1 };

function closeOf(socket: WebSocket): Operation<void> {
  return resource(function* (provide) {
    let closed = withResolvers<void>();
    let onClose = () => closed.resolve();
    socket.on("close", onClose);
    yield* ensure(() => {
      socket.off("close", onClose);
    });
    if (socket.readyState === WebSocket.CLOSED) {
      closed.resolve();
    }
    yield* closed.operation;
    yield* provide();
  });
}

function rawSocketOf(socket: WebSocket): Socket {
  return (socket as unknown as { _socket: Socket })._socket;
}

function listenersOf(socket: WebSocket): Record<string, number> {
  let counts: Record<string, number> = {};
  for (let name of ["message", "error", "close", "pong"]) {
    let count = socket.listenerCount(name);
    if (count > 0) {
      counts[name] = count;
    }
  }
  return counts;
}

// Forwards `items` over a real connection whose `bufferedAmount` reads as the
// amount paired with each item at the moment forward() takes it, so the
// threshold check does not depend on how much the OS lets a socket buffer.
function* forwardWithBufferedAmount(
  mode: "drop" | "close",
  items: [bufferedAmount: number, payload: string][],
): Operation<WsConnection> {
  let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
  let bufferedAmount = 0;
  let source: Stream<string, void> = {
    *[Symbol.iterator]() {
      let queue = [...items];
      return {
        *next(): Operation<IteratorResult<string, void>> {
          let item = queue.shift();
          if (item === undefined) {
            return { done: true, value: undefined };
          }
          bufferedAmount = item[0];
          return { done: false, value: item[1] };
        },
      };
    },
  };
  yield* spawn(() =>
    serve(server, function* (connection) {
      let adapted: WsConnection = Object.create(connection, {
        bufferedAmount: { get: () => bufferedAmount },
      });
      yield* forward(source, adapted, {
        mode,
        highWaterMark: HIGH_WATER_MARK,
      });
      if (mode === "drop") {
        connection.socket.send("end");
      }
      yield* suspend();
    }),
  );
  return yield* useClient(portOf(server));
}
