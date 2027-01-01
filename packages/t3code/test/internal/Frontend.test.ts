import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { serveFrontend } from "../../src/internal/Frontend.ts";

const HOST = "127.0.0.1";
const INSTANCE = "x-t3code-desktop-frontend";

const freePort = Effect.callback<number>((resume) => {
  const server = net.createServer();
  server.listen(0, HOST, () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resume(Effect.succeed(port)));
  });
});

const open = (port: number, path: string) =>
  Effect.callback<http.IncomingMessage, Error>((resume) => {
    http
      .get({ host: HOST, port, path, agent: false, headers: { [INSTANCE]: "a".repeat(32) } })
      .on("response", (response) => resume(Effect.succeed(response)))
      .on("error", (error) => resume(Effect.fail(error)));
  });

/** Resolves once the server ends the answer, which for the watch path is a restart. */
const text = (response: http.IncomingMessage) =>
  Effect.tryPromise(async () => {
    let body = "";
    for await (const chunk of response) body += chunk;
    return body;
  });

test("serves files, and restarts once per index.html renamed into place", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "frontend-" });
    const directory = path.join(home, "client");
    const index = path.join(directory, "index.html");
    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(index, "one");
    const port = yield* freePort;
    yield* serveFrontend({ host: HOST, port, directory, keyFile: path.join(home, "key.pem") });

    const page = yield* open(port, "/");
    assert.equal(page.statusCode, 200);
    assert.equal(yield* text(page), "one");
    for (const missing of ["/missing.js", "/%2e%2e%2fkey.pem", "/%E0%A4%A", "/%00"]) {
      const response = yield* open(port, missing);
      assert.equal(response.statusCode, 404, missing);
      yield* text(response);
    }

    const before = yield* open(port, "/@t3code/desktop-frontend");
    yield* fs.writeFileString(`${index}.next`, "two");
    yield* fs.rename(`${index}.next`, index);
    yield* text(before).pipe(Effect.timeout("5 seconds"));

    const after = yield* open(port, "/");
    assert.equal(yield* text(after), "two");
    assert.notEqual(after.headers[INSTANCE], before.headers[INSTANCE]);

    // Longer than the poll, which must not report the same file again.
    yield* Effect.sleep("1 second");
    const later = yield* open(port, "/");
    yield* text(later);
    assert.equal(later.headers[INSTANCE], after.headers[INSTANCE]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));
