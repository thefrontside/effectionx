import type { Socket } from "node:net";
import { createConnection, createServer } from "node:net";
import { describe, it } from "@effectionx/vitest";
import {
  type Operation,
  type Stream,
  type Subscription,
  call,
  createContext,
  createSignal,
  each,
  ensure,
  race,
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
  type WsConnectionRequest,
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

  it("terminates a peer that ignores the close handshake after closeTimeout, with the server still up", function* () {
    let server = yield* useWebSocketServer({
      port: 0,
      host: "127.0.0.1",
      // Far beyond the test timeout: only closeTimeout can end the close wait.
      shutdownTimeout: 600_000,
    });
    let accept = yield* server;
    let socket = yield* connectPaused(server, accept);
    yield* scoped(function* () {
      yield* useConnection(socket, { closeTimeout: 10 });
    });
    expect(socket.readyState).toEqual(WebSocket.CLOSED);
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

  it("fails startup with EADDRINUSE", function* () {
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

  it("heartbeat terminates a peer that never pongs and keeps pinging a responsive one", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let closes: number[] = [];
    let silentClosed = withResolvers<void>();
    yield* spawn(() =>
      serve(server, function* (connection, request) {
        let silent = request.url === "/silent";
        // The responsive peer's longer period leaves its pong a wide margin
        // on a loaded runner.
        let period = silent ? 20 : 100;
        let beat = yield* spawn(() => heartbeat(connection, { period }));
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
    // Any second ping follows a full period that ended with a pong.
    expect(yield* receivePings(responsive.socket, 2)).toEqual(2);
    expect(responsive.readyState).toEqual(WebSocket.OPEN);
  });

  it("heartbeat terminates a peer whose ping is not written within a period", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let stopped = withResolvers<number>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        // Stands in for a ping queued behind frames a peer stopped reading.
        let stalled: WsConnection = Object.create(connection, {
          ping: { value: () => suspend() },
        });
        yield* heartbeat(stalled, { period: 20 });
        stopped.resolve(connection.socket.listenerCount("pong"));
      }),
    );
    let client = yield* useClient(portOf(server));
    let { close } = yield* collect(client);
    expect(close.code).toEqual(1006);
    expect(yield* stopped.operation).toEqual(0);
  });

  it("heartbeat returns when the socket closes while a ping is being written", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let pinging = withResolvers<void>();
    let stopped = withResolvers<number>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        let stalled: WsConnection = Object.create(connection, {
          ping: {
            value: () =>
              call(function* () {
                pinging.resolve();
                yield* suspend();
              }),
          },
        });
        // Far beyond the test timeout: only the close can end the heartbeat.
        yield* heartbeat(stalled, { period: 600_000 });
        stopped.resolve(connection.socket.listenerCount("pong"));
      }),
    );
    yield* scoped(function* () {
      yield* useClient(portOf(server));
      yield* pinging.operation;
    });
    expect(yield* stopped.operation).toEqual(0);
  });

  it("heartbeat counts a pong that arrives before the ping write completes", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let thirdPing = withResolvers<void>();
    yield* spawn(() =>
      serve(server, function* (connection) {
        let pings = 0;
        let early: WsConnection = Object.create(connection, {
          ping: {
            value: () =>
              call(function* () {
                pings++;
                if (pings === 3) {
                  thirdPing.resolve();
                }
                connection.socket.emit("pong", Buffer.alloc(0));
                yield* connection.ping();
              }),
          },
        });
        yield* heartbeat(early, { period: 20 });
      }),
    );
    // Never answers pings, so only the early pongs keep it connected.
    let client = yield* useClient(portOf(server), false);
    let outcome = yield* race([
      call(function* () {
        yield* thirdPing.operation;
        return "pinged three times";
      }),
      call(function* () {
        let { close } = yield* collect(client);
        return `closed with ${close.code}`;
      }),
    ]);
    expect(outcome).toEqual("pinged three times");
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

  it("closeClients' deadline leaves clients accepted after the call open", function* () {
    let server = yield* useWebSocketServer({
      port: 0,
      host: "127.0.0.1",
      shutdownTimeout: SHUTDOWN_DEADLINE,
    });
    let accept = yield* server;
    let early = yield* connectPaused(server, accept);
    let first = closeClientsWithManualDeadline(server);
    let late = yield* connectPaused(server, accept);
    expect([early.readyState, late.readyState]).toEqual([
      WebSocket.CLOSING,
      WebSocket.OPEN,
    ]);

    first.fire();
    yield* closeOf(early);
    expect(late.readyState).toEqual(WebSocket.OPEN);
  });

  it("overlapping closeClients calls keep each client's original deadline", function* () {
    let server = yield* useWebSocketServer({
      port: 0,
      host: "127.0.0.1",
      shutdownTimeout: SHUTDOWN_DEADLINE,
    });
    let accept = yield* server;
    let early = yield* connectPaused(server, accept);
    let first = closeClientsWithManualDeadline(server);
    let late = yield* connectPaused(server, accept);
    let second = closeClientsWithManualDeadline(server);
    expect({
      firstCleared: first.cleared,
      states: [early.readyState, late.readyState],
    }).toEqual({
      firstCleared: false,
      states: [WebSocket.CLOSING, WebSocket.CLOSING],
    });

    first.fire();
    yield* closeOf(early);
    expect(late.readyState).toEqual(WebSocket.CLOSING);

    second.fire();
    yield* closeOf(late);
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
    let { value } = yield* accept.next();
    let socket = value.socket;
    yield* closeOf(socket);
    // The hold lets go at close, before anything claims the socket.
    expect(listenersOf(socket)).toEqual(SERVER_OWN);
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

  it("rejects timer delays longer than a Node timer supports", function* () {
    let tooLong = 2_147_483_648;
    expect(() =>
      useConnection({} as WebSocket, { closeTimeout: tooLong }),
    ).toThrow(/closeTimeout must be at most 2147483647 milliseconds/);
    expect(() =>
      useWebSocketServer({ port: 0, shutdownTimeout: tooLong }),
    ).toThrow(/shutdownTimeout must be at most 2147483647 milliseconds/);
    expect(() => heartbeat({} as WsConnection, { period: tooLong })).toThrow(
      /heartbeat period must be at most 2147483647 milliseconds/,
    );
    expect(() =>
      serve({} as WsServer, function* () {}, {
        connection: { closeTimeout: tooLong },
      }),
    ).toThrow(/closeTimeout must be at most 2147483647 milliseconds/);

    let longest = 2_147_483_647;
    useConnection({} as WebSocket, { closeTimeout: longest });
    useWebSocketServer({ port: 0, shutdownTimeout: longest });
    heartbeat({} as WsConnection, { period: longest });
  });

  it("rejects invalid connection options when serve() is called", function* () {
    let server = {} as WsServer;
    expect(() =>
      serve(server, function* () {}, { connection: { closeCode: 1005 } }),
    ).toThrow(/closeCode/);
    expect(() =>
      serve(server, function* () {}, {
        connection: { closeReason: "x".repeat(124) },
      }),
    ).toThrow(/closeReason/);
    expect(() =>
      serve(server, function* () {}, { connection: { closeTimeout: -1 } }),
    ).toThrow(/closeTimeout/);
  });

  it("closes clients with the connection options serve() was called with", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let connection = { closeCode: 4000, closeReason: "done" };
    let serving = serve(server, function* () {}, { connection });
    connection.closeCode = 1005;
    connection.closeReason = "changed";
    yield* spawn(() => serving);

    let { close } = yield* collect(yield* useClient(portOf(server)));
    expect([close.code, close.reason.toString()]).toEqual([4000, "done"]);
  });

  it("keeps client tracking on when clientTracking is passed as undefined", function* () {
    let port = withResolvers<number>();
    let accepted = withResolvers<void>();
    let serverTask = yield* spawn(function* () {
      let server = yield* useWebSocketServer({
        port: 0,
        host: "127.0.0.1",
        clientTracking: undefined,
      } as never);
      port.resolve(portOf(server));
      let accept = yield* server;
      yield* accept.next();
      accepted.resolve();
      yield* suspend();
    });

    let client = yield* useClient(yield* port.operation);
    yield* accepted.operation;
    yield* serverTask.halt();
    let { close } = yield* collect(client);
    expect(close.code).toEqual(1001);
  });

  it("stops accepting clients once serve() unwinds, even while the server scope lives on", function* () {
    let server = yield* useWebSocketServer({ port: 0, host: "127.0.0.1" });
    let port = portOf(server);
    let wrapped: WsServer = Object.create(server);
    let serving = yield* spawn(() => serve(wrapped, echo));
    let client = yield* useClient(port);

    yield* serving.halt();
    let { close } = yield* collect(client);
    expect(close.code).toEqual(1001);

    let error: unknown;
    try {
      yield* scoped(() => useClient(port));
    } catch (e) {
      error = e;
    }
    expect((error as NodeJS.ErrnoException).code).toEqual("ECONNREFUSED");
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
    let sockets = new Set<Socket>();
    let connected = withResolvers<void>();
    let listening = withResolvers<void>();
    let closed = withResolvers<void>();
    let onConnection = (socket: Socket) => {
      sockets.add(socket);
      connected.resolve();
    };
    let onListening = () => listening.resolve();
    server.on("connection", onConnection);
    server.on("listening", onListening);
    yield* ensure(function* () {
      try {
        // Destroy first: `close()` does not call back while an accepted
        // connection is still open.
        for (let socket of sockets) {
          socket.destroy();
        }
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
  return scoped(function* () {
    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }
    let closed = withResolvers<void>();
    let onClose = () => closed.resolve();
    socket.on("close", onClose);
    yield* ensure(() => {
      socket.off("close", onClose);
    });
    yield* closed.operation;
  });
}

function receivePings(socket: WebSocket, count: number): Operation<number> {
  return scoped(function* () {
    if (socket.readyState === WebSocket.CLOSED) {
      return 0;
    }
    let received = 0;
    let done = withResolvers<number>();
    let onPing = () => {
      received++;
      if (received === count) {
        done.resolve(received);
      }
    };
    let onClose = () => done.resolve(received);
    socket.on("ping", onPing);
    socket.on("close", onClose);
    yield* ensure(() => {
      socket.off("ping", onPing);
      socket.off("close", onClose);
    });
    return yield* done.operation;
  });
}

// Connects a client that stops reading, so it never answers a close frame,
// and returns the server's side of it. The client resumes when the calling
// scope exits.
function* connectPaused(
  server: WsServer,
  accept: Subscription<WsConnectionRequest, never>,
): Operation<WebSocket> {
  let raw = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
  yield* useConnection(raw);
  raw.pause();
  yield* ensure(() => {
    raw.resume();
  });
  return (yield* accept.next()).value.socket;
}

// Unique, so that no other timer is mistaken for a shutdown deadline.
const SHUTDOWN_DEADLINE = 654_321;

interface ManualDeadline {
  readonly cleared: boolean;
  fire(): void;
}

const manualDeadlines = new WeakSet<object>();
const clearedDeadlines = new WeakSet<object>();

// Calls `server.closeClients()` with its `SHUTDOWN_DEADLINE` timer captured
// instead of scheduled, so the test decides when that deadline passes. The
// timer globals are swapped only for the synchronous call.
function closeClientsWithManualDeadline(server: WsServer): ManualDeadline {
  let realSetTimeout = globalThis.setTimeout;
  let realClearTimeout = globalThis.clearTimeout;
  let scheduled: ManualDeadline | undefined;
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== SHUTDOWN_DEADLINE) {
      return realSetTimeout(callback, delay, ...args);
    }
    let deadline: ManualDeadline = {
      get cleared() {
        return clearedDeadlines.has(deadline);
      },
      fire() {
        if (!clearedDeadlines.has(deadline)) {
          callback(...args);
        }
      },
    };
    manualDeadlines.add(deadline);
    scheduled = deadline;
    return deadline;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: object) => {
    if (handle && manualDeadlines.has(handle)) {
      clearedDeadlines.add(handle);
    } else {
      realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
    }
  }) as typeof clearTimeout;
  try {
    server.closeClients();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  if (!scheduled) {
    throw new Error("closeClients() scheduled no shutdown deadline");
  }
  return scheduled;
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
