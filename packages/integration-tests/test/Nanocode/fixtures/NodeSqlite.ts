import { strict as assert } from "node:assert";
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
try {
  const first = await open();
  const second = await nested[0]!;
  assert.ok(Result.isFailure(first) && Result.isFailure(second));
  assert.equal(first.failure.cause, failure);
  assert.equal(second.failure.cause, failure);

  const retry = await open();
  const joined = await nested[1]!;
  assert.ok(Result.isSuccess(retry) && Result.isSuccess(joined));
  assert.equal(retry.success, joined.success);
  assert.equal(attempts, 2);
} finally {
  hook.deregister();
}
