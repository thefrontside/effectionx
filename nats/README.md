# nats

Scope-bound NATS connections, JetStream stream and consumer provisioning, and
JetStream consumer messages as Effection streams.

---

Every connection, ordered consumer and message stream belongs to the scope
that created it. Leaving the scope drains the connection, deletes the
ordered consumer and closes the message iterator. If a scope is halted while
any of these are still being acquired, a late result is closed or deleted
instead of leaking.

```ts
import { each, main } from "effection";
import { AckPolicy } from "@nats-io/jetstream";
import {
  ensureDurableNatsConsumer,
  ensureNatsStream,
  getNatsConsumer,
  natsJetStreamManager,
  useNatsConnection,
  useNatsConsumerMessages,
} from "@effectionx/nats";

await main(function* () {
  const connection = yield* useNatsConnection({ servers: "nats://127.0.0.1:4222" });
  const manager = yield* natsJetStreamManager(connection);
  yield* ensureNatsStream(manager, "orders", { subjects: ["orders.>"] });
  yield* ensureDurableNatsConsumer(manager, "orders", "worker", {
    ack_policy: AckPolicy.Explicit,
  });

  const consumer = yield* getNatsConsumer(connection, "orders", "worker");
  for (const message of yield* each(useNatsConsumerMessages(consumer))) {
    console.log(message.subject, message.string());
    message.ack();
    yield* each.next();
  }
});
```

## Ownership

- `useNatsConnection(options | open, { release })` opens a connection and
  returns an opaque handle. On scope exit it is drained (`release: "drain"`,
  the default) or closed (`release: "close"`). If the connection closes with
  an error, the owning scope fails with that error. Running out of reconnect
  attempts is such an error (`ConnectionError`). A close without a reason
  does not fail the scope: `@nats-io/nats-core` reports both an explicit
  `close()` and, with `reconnect: false`, a server disconnect that way. Later
  calls on the handle then throw because the connection is closed.
- `ensureNatsStream()` and `ensureDurableNatsConsumer()` create or update
  durable server state. Nothing is deleted when the scope exits. Changing a
  creation-only consumer property such as `ack_policy` throws.
- `getNatsConsumer()` looks up an existing consumer and does not own it.
- `useOrderedNatsConsumer()` creates an ephemeral ordered consumer and
  deletes it on scope exit. If the consumer or connection is already gone,
  the server expires it after `inactive_threshold`.
- `useNatsConsumerMessages()` calls `consume()` once for each subscription
  and closes it on scope exit. Halting a pending `next()` closes the whole
  stream. A stream from a durable consumer can be subscribed to again and
  resumes from the server-side cursor.
- An ordered consumer allows one message subscription, because
  `@nats-io/jetstream` refuses a second `consume()` on it. A second
  subscription throws. Call `useOrderedNatsConsumer()` again for each read;
  the new consumer starts at `deliver_policy` and does not continue where the
  previous one stopped. Ordered consumers reject `bind: true`. You can
  retry without that option on the same unused handle.

Messages from a durable consumer with an explicit ack policy must be acked,
nacked or terminated by the caller, or the server redelivers them after
`ack_wait`. Ordered consumers do not need acks.

Configuration objects are passed to `@nats-io/jetstream` unchanged, so they
use the native snake_case keys.

## Limitations

- On Effection 3, an error thrown while one of these resources starts (a
  failed connect, a rejected consumer lookup, a second ordered subscription)
  fails the calling scope rather than only the `yield*`. Wrap the call in
  `scoped()` to catch it there. Effection 4 throws it to the caller.

- An ordered consumer that the library is recreating (after a heartbeat loss
  or sequence gap) when its scope exits may be left on the server. It expires
  after `inactive_threshold`.
- `ensureDurableNatsConsumer()` compares creation-only properties with
  strict equality against the server's config, so a value the server
  normalises (such as an `opt_start_time` string) can be reported as a
  conflict.
- `ensureNatsStream()` and `ensureDurableNatsConsumer()` are not atomic. Two
  processes provisioning the same name at once can see a
  "consumer already exists" or "stream name already in use" error; retry the
  call.

## Tests

The tests that need a broker run only when `NATS_SERVER_BIN` points to a
`nats-server` binary. Each test starts its own server on a loopback port with
temporary storage:

```sh
GOBIN=/tmp/nats-bin go install github.com/nats-io/nats-server/v2@v2.11.4
NATS_SERVER_BIN=/tmp/nats-bin/nats-server pnpm vitest run nats
```

## Credit

Adapted from `src/nats.ts` in Ivan Kozik's
[effectiony](https://github.com/ludios/effectiony/blob/d29fe223f5d6e22d7b495e1cefa14f51df9442ae/src/nats.ts)
at revision `d29fe223f5d6e22d7b495e1cefa14f51df9442ae`. See [LICENSE.md](./LICENSE.md).
