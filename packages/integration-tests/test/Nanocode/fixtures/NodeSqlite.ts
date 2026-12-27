import { strict as assert } from "node:assert";
import { createHook } from "node:async_hooks";
import { registerHooks } from "node:module";
import { SqliteStorage } from "@alchemy.run/nanocode/Node";
import { Storage } from "@alchemy.run/nanocode/Runtime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

const open = () =>
  Effect.runPromise(
    Effect.map(Storage, (store) => store.module()).pipe(
      Effect.provide(SqliteStorage(":memory:")),
      Effect.result,
    ),
  );

// A synchronous loader hook can open another store before the first read starts.
const failure = new Error("synthetic WASM resolution failure");
const nested: ReturnType<typeof open>[] = [];
let attempts = 0;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "nanocode-ts/nanocode_wasm.wasm") {
      const attempt = ++attempts;
      if (attempt <= 2) nested.push(open());
      if (attempt === 1) throw failure;
    }
    return next(specifier, context);
  },
});
// Even resolving a promise can synchronously open another store.
let armed = true;
let early: ReturnType<typeof open> | undefined;
const onPromise = createHook({
  promiseResolve() {
    if (!armed) return;
    armed = false;
    early = open();
  },
});
try {
  onPromise.enable();
  const first = await open();
  assert.ok(early);
  for (const result of [first, await early, await nested[0]!]) {
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.cause, failure);
  }

  const retry = await open();
  const joined = await nested[1]!;
  assert.ok(Result.isSuccess(retry) && Result.isSuccess(joined));
  assert.equal(retry.success, joined.success);
  assert.equal(attempts, 2);
} finally {
  onPromise.disable();
  hook.deregister();
}
