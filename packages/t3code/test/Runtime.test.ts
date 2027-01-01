import assert from "node:assert/strict";
import { test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { RUNTIME_TARGET, RUNTIME_VERSION } from "../src/internal/Releases.ts";
import { prepare } from "../src/internal/Runtime.ts";
import { readRuntime, RuntimeError } from "../src/Runtime.ts";

const sha256 = "a".repeat(64);
const runtime = { target: RUNTIME_TARGET, version: RUNTIME_VERSION, sha256 };
const archive = `t3-${RUNTIME_VERSION}-${RUNTIME_TARGET}-${sha256}.tar.gz`;

const TestLayer = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const run = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices | HttpClient.HttpClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(TestLayer)));

test("moving an archive and manifest together preserves the reference", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "moved-" });
        const file = path.join(directory, "runtime.json");
        yield* fs.writeFileString(file, JSON.stringify({ ...runtime, archive }));
        const loaded = yield* readRuntime(file);
        assert.deepEqual(loaded, { ...runtime, archive: path.join(directory, archive) });
        for (const change of [
          { archive: "../" + archive },
          { target: "linux-arm64" },
          { version: "unknown" },
          { sha256: "b".repeat(64) },
        ]) {
          yield* fs.writeFileString(file, JSON.stringify({ ...runtime, archive, ...change }));
          const error = yield* Effect.flip(readRuntime(file));
          assert.ok(error instanceof RuntimeError);
          assert.match(error.message, /Invalid T3 runtime manifest/);
        }
        const missing = yield* Effect.flip(readRuntime(path.join(directory, "missing.json")));
        assert.equal(missing._tag, "PlatformError");
      }),
    ),
  ));

test(
  "a corrupted runtime cannot populate the release cache",
  { skip: process.platform !== "linux" || process.arch !== "x64" },
  () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const app = yield* fs.makeTempDirectoryScoped({ prefix: "corrupted-" });
          yield* fs.writeFileString(
            path.join(app, "app.json"),
            JSON.stringify({ runtime, version: runtime.version, brand: null }),
          );
          yield* fs.writeFileString(path.join(app, "runtime.tar.gz"), "wrong contents");
          const releases = path.join(app, "releases");
          const error = yield* Effect.flip(prepare(app, releases));
          assert.match(error.message, /SHA-256 verification/);
          assert.deepEqual(yield* fs.readDirectory(releases), []);
        }),
      ),
    ),
);
