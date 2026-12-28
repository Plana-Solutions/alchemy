import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { prepare } from "../src/internal/Runtime.ts";
import { readRuntime } from "../src/Runtime.ts";

const sha256 = "a".repeat(64);
const runtime = { target: "linux-x64", version: "0.1.18", sha256 };
const archive = `t3-0.1.18-linux-x64-${sha256}.tar.gz`;

test("moving an archive and manifest together preserves the reference", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "moved-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.json");
  await fs.writeFile(file, JSON.stringify({ ...runtime, archive }));
  assert.deepEqual(await readRuntime(file), { ...runtime, archive: path.join(directory, archive) });
  for (const change of [
    { archive: "../" + archive },
    { target: "linux-arm64" },
    { version: "unknown" },
    { sha256: "b".repeat(64) },
  ]) {
    await fs.writeFile(file, JSON.stringify({ ...runtime, archive, ...change }));
    await assert.rejects(readRuntime(file), /Invalid T3 runtime manifest/);
  }
});

test(
  "a corrupted runtime cannot populate the release cache",
  { skip: process.platform !== "linux" || process.arch !== "x64" },
  async (t) => {
    const app = await fs.mkdtemp(path.join(os.tmpdir(), "corrupted-"));
    t.after(() => fs.rm(app, { recursive: true, force: true }));
    await fs.writeFile(
      path.join(app, "app.json"),
      JSON.stringify({ runtime, version: runtime.version, brand: null }),
    );
    await fs.writeFile(path.join(app, "runtime.tar.gz"), "wrong contents");
    const releases = path.join(app, "releases");
    const error = await Effect.runPromise(
      prepare(app, releases).pipe(Effect.flip, Effect.provide(NodeServices.layer)),
    );
    assert.match(error.message, /SHA-256 verification/);
    assert.deepEqual(await fs.readdir(releases), []);
  },
);
