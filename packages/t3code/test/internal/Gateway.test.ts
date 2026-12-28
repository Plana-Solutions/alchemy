import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { serveGateway } from "../../src/internal/Gateway.ts";

const host = "127.0.0.1";
const portOf = (server: http.Server) => (server.address() as net.AddressInfo).port;

test(
  "disconnecting an HTTP client closes its pending program probe",
  { timeout: 10_000 },
  async (t) => {
    const session = http.createServer((_, response) => {
      response.end(JSON.stringify({ authenticated: true, sessionId: "test" }));
    });
    session.listen(0, host);
    await once(session, "listening");
    t.after(() => {
      session.close();
    });

    // Keep the program connection pending without depending on the OS listen backlog.
    const gateway = http.createServer();
    const probe = new net.Socket();
    const started = Promise.withResolvers<void>();
    t.mock.method(http, "createServer", () => gateway);
    t.mock.method(net, "connect", (port: number) => {
      assert.equal(port, 0);
      started.resolve();
      return probe;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      probe.destroy();
    });

    const scope = Scope.makeUnsafe();
    t.after(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    await Effect.runPromise(
      Scope.provide(
        serveGateway({
          name: undefined,
          host,
          port: 0,
          t3Port: portOf(session),
          programPort: 0,
          token: "test",
        }),
        scope,
      ),
    );
    const peerClosed = new Promise<void>((resolve) => {
      gateway.once("connection", (peer) => peer.once("close", () => resolve()));
    });
    const request = http.get({ host, port: portOf(gateway), path: "/_x/api/ping" });
    // Destroying the request before a response makes Node report a socket hangup.
    request.on("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "ECONNRESET"));
    await started.promise;
    assert.equal(probe.destroyed, false);
    request.destroy();
    await peerClosed;
    assert.equal(probe.destroyed, true);
  },
);
