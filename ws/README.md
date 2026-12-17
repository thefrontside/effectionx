# ws

Scope-bound WebSocket servers and connections for the Node
[`ws`](https://github.com/websockets/ws) library, with an accept loop,
heartbeats and stream forwarding.

---

This package wraps `ws` sockets and servers in Effection resources. A server
or connection lives exactly as long as the scope that created it: leaving the
scope closes clients with a proper close code, waits a bounded time for the
close handshake and terminates peers that do not cooperate. For a
platform-`WebSocket` client, see `@effectionx/websocket`.

```ts
import { each, main } from "effection";
import { serve, useWebSocketServer } from "@effectionx/ws";

await main(function* () {
  let server = yield* useWebSocketServer({ port: 8080 });

  yield* serve(server, function* (connection) {
    for (let message of yield* each(connection)) {
      yield* connection.send(message.data, { binary: message.isBinary });
      yield* each.next();
    }
  });
});
```

- `useWebSocketServer(options)` starts a `WebSocketServer`, failing on startup
  errors such as `EADDRINUSE`, and yields a stream of accepted sockets.
- `serve(server, handler)` runs `handler` in its own task per client. A
  failing handler closes only its client and is reported to `onError`.
  Halting `serve()` halts every handler and waits for its cleanup, and stops
  the server accepting new clients, since a server has only one accept loop.
  Each handler runs in an isolated root task, so it does not see context
  values set around `serve()`; pass what it needs through the handler's
  closure.
- `useConnection(socket)` wraps a server-side or client-side socket as a
  stream of `{ data, isBinary }` messages with a `send()` that waits for the
  write to finish. Client sockets are awaited until open, and the handshake
  error is thrown if it fails. Inbound messages are buffered without limit
  until read, so a handler should keep reading its connection.
- `heartbeat(connection, { period })` pings the peer and terminates it if a
  ping cannot be written within a period, or no pong arrives within a period
  of the write.
- `forward(source, connection, { mode })` sends a stream to a peer. Forward a
  shared Signal or Channel from each client task to broadcast.

`ws` is a peer dependency, so install it next to this package.

## Credit

Adapted from `src/ws.ts` in Ivan Kozik's
[effectiony](https://github.com/ludios/effectiony/blob/d29fe223f5d6e22d7b495e1cefa14f51df9442ae/src/ws.ts)
at revision `d29fe223f5d6e22d7b495e1cefa14f51df9442ae`. See [LICENSE.md](./LICENSE.md).
