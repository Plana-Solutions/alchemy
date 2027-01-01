/**
 * Serves the product's client to T3 Code's desktop app, as the address of
 * View > Use Custom Frontend. The app takes one only from a server that signs
 * its answers, as T3 Code's own Vite plugin does. This speaks the same protocol:
 * `apps/web/vite/desktopFrontend.ts` and `packages/shared/src/devProxy.ts`.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { RuntimeError } from "./Runtime.ts";

const INSTANCE_HEADER = "x-t3code-desktop-frontend";
const KEY_HEADER = "x-t3code-frontend-key";
const PROOF_HEADER = "x-t3code-frontend-proof";
const WATCH_PATH = "/@t3code/desktop-frontend";
/** The desktop app gives up on a connection that is silent for 45 seconds. */
const HEARTBEAT_MS = 15_000;

/** Kept between runs, because the desktop app asks again about a server with another key. */
const readKey = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) {
    const pem = yield* Effect.sync(() =>
      crypto.generateKeyPairSync("ml-dsa-44").privateKey.export({ format: "pem", type: "pkcs8" }),
    );
    yield* fs.writeFileString(file, pem.toString(), { mode: 0o600 });
  }
  const pem = yield* fs.readFileString(file);
  return yield* Effect.try({
    try: () => {
      const key = crypto.createPrivateKey(pem);
      const publicKey = crypto
        .createPublicKey(key)
        .export({ format: "der", type: "spki" })
        .toString("base64url");
      return { key, publicKey };
    },
    catch: (cause) =>
      new RuntimeError({ message: `Can't use the key in ${file}: ${String(cause)}` }),
  });
});

/** What people compare with the desktop app's question before they trust another machine. */
const fingerprintOf = (publicKey: string) =>
  crypto
    .createHash("sha256")
    .update(publicKey)
    .digest("hex")
    .slice(0, 24)
    .replace(/.{4}(?=.)/g, "$& ");

/**
 * Runs `restart` each time another `index.html` is in place. LocalAppProvider
 * publishes a UI build by renaming `index.html.next` over it.
 */
const watchIndex = Effect.fnUntraced(function* (index: string, restart: Effect.Effect<void>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // `undefined` while the file is missing during a rebuild.
  const version = fs.stat(index).pipe(
    Effect.map(({ ino, mtime, size }) =>
      [Option.getOrUndefined(ino), Option.getOrUndefined(mtime)?.getTime(), size].join(":"),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  let last = yield* version;
  const check = Effect.gen(function* () {
    const current = yield* version;
    if (current === undefined || current === last) return;
    last = current;
    yield* restart;
  });
  const renames = fs.watch(path.dirname(index)).pipe(
    Stream.filter((event) => event._tag !== "Update" && path.basename(event.path) === "index.html"),
    // Not every filesystem has notifications, and Node throws where it can't
    // watch, which is a defect here. The poll goes on without them.
    Stream.catchCause(() => Stream.empty),
  );
  // Both can report the same replacement. One stream runs their checks in turn,
  // so each compares with what the one before it saw.
  yield* Stream.merge(renames, Stream.tick("300 millis")).pipe(
    Stream.runForEach(() => check),
    Effect.forkScoped,
  );
});

/** Serves `directory` until the scope closes. A new `index.html` in it reloads the desktop app. */
export const serveFrontend = Effect.fn(function* (options: {
  readonly host: string;
  readonly port: number;
  readonly directory: string;
  readonly keyFile: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(options.directory);
  const index = path.join(root, "index.html");
  const { key, publicKey } = yield* readKey(options.keyFile);
  const run = yield* FiberSet.makeRuntime();
  const watchers = new Set<http.ServerResponse>();
  let instance = yield* Effect.sync(() => crypto.randomUUID());

  // Without the last four, which JSON then turns into `null`, it only proves itself.
  const sign = (
    challenge: string,
    instance: string,
    ...answer: [] | [url: string, status: number, type: string, digest: string]
  ) => {
    const [url, status, type, digest] = answer;
    const proof = ["t3code-frontend-v1", challenge, instance, url, status, type, digest];
    return crypto.sign(null, Buffer.from(JSON.stringify(proof)), key).toString("base64url");
  };

  const read = Effect.fnUntraced(
    function* (url: string) {
      const pathname = yield* Effect.try(() =>
        decodeURIComponent(new URL(url, "http://frontend").pathname),
      );
      const target = path.resolve(root, `.${pathname}`);
      const file = target === root ? index : target;
      if (!file.startsWith(root + path.sep)) return undefined;
      return { file, body: yield* fs.readFile(file) };
    },
    Effect.orElseSucceed(() => undefined),
  );

  const answer = Effect.fnUntraced(function* (
    response: http.ServerResponse,
    challenge: string,
    instance: string,
    url: string,
  ) {
    const found = yield* read(url);
    yield* Effect.sync(() => {
      const status = found ? 200 : 404;
      const type = found
        ? Option.getOrElse(Mime.getType(found.file), () => "application/octet-stream")
        : "text/plain";
      const body = found?.body ?? new Uint8Array();
      const digest = crypto.createHash("sha256").update(body).digest("hex");
      response.writeHead(status, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        [PROOF_HEADER]: sign(challenge, instance, url, status, type, digest),
      });
      response.end(body);
    });
  });

  const server = yield* Effect.sync(() =>
    http.createServer((request, response) => {
      const challenge = request.headers[INSTANCE_HEADER];
      const url = request.url ?? "/";
      if (
        request.method !== "GET" ||
        typeof challenge !== "string" ||
        !/^[a-f0-9]{32}$/.test(challenge)
      ) {
        return void response.writeHead(404).end("This address is for T3 Code's desktop app.\n");
      }
      response.setHeader(INSTANCE_HEADER, instance);
      if (url === WATCH_PATH) {
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store, no-transform",
          [KEY_HEADER]: publicKey,
          [PROOF_HEADER]: sign(challenge, instance),
        });
        response.write(": connected\n\n");
        watchers.add(response);
        const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
        response.on("close", () => {
          clearInterval(heartbeat);
          watchers.delete(response);
        });
        return;
      }
      // Signed with the instance in the header, though a restart can come during the read.
      run(answer(response, challenge, instance, url));
    }),
  );

  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(options.port, options.host, () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  // Without its connection the desktop app looks for the server again, and
  // reloads when it finds another instance.
  yield* watchIndex(
    index,
    Effect.sync(() => {
      instance = crypto.randomUUID();
      for (const watcher of watchers) watcher.end();
    }),
  );
  const fingerprint = yield* Effect.sync(() => fingerprintOf(publicKey));
  return { fingerprint };
});
