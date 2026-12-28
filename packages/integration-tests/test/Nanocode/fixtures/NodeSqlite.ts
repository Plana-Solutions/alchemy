import { strict as assert } from "node:assert";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import { SqliteStorage } from "@alchemy.run/nanocode/Node";
import { Storage } from "@alchemy.run/nanocode/Runtime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";

const acquire = () =>
  Effect.map(Storage, (store) => store.module()).pipe(
    Effect.provide(SqliteStorage(":memory:")),
    Effect.result,
  );
const open = (signal?: AbortSignal) => Effect.runPromise(acquire(), { signal });

// Cancelling a waiter must release its request even while the first load is pending.
const context = new AsyncLocalStorage<object>();
async function cancelWaiter() {
  const request = {};
  const controller = new AbortController();
  const waiting = context.run(request, () => open(controller.signal));
  controller.abort();
  await assert.rejects(waiting);
  return new WeakRef(request);
}

const readFile = fs.readFile;
const bytes = Promise.withResolvers<Uint8Array>();
const reads: Array<AbortSignal | undefined> = [];
Object.assign(fs, {
  readFile: (_url: URL, options?: { signal: AbortSignal }) => {
    reads.push(options?.signal);
    return bytes.promise;
  },
});
syncBuiltinESMExports();
const compile = WebAssembly.compile;
let compiles = 0;
const started = Promise.withResolvers<void>();
const pending = Promise.withResolvers<WebAssembly.Module>();
WebAssembly.compile = () => {
  compiles++;
  started.resolve();
  return pending.promise;
};
async function handoff() {
  const first = Effect.runFork(acquire());
  await Promise.resolve();
  assert.equal(reads.length, 2);
  bytes.resolve(new Uint8Array());
  await started.promise;
  const loading = open();
  await Effect.runPromise(Fiber.interrupt(first));
  return { loading, interruptedFiber: new WeakRef(first) };
}
try {
  // A caller interrupted before the first microtask should never start a read.
  const immediate = await cancelWaiter();
  assert.equal(reads.length, 0);

  // Stop a pending read only after the last caller leaves.
  const controller = new AbortController();
  const abandoned = open(controller.signal);
  await Promise.resolve();
  const other = new AbortController();
  const joined = open(other.signal);
  controller.abort();
  await assert.rejects(abandoned);
  assert.ok(!reads[0]?.aborted);
  other.abort();
  await assert.rejects(joined);
  assert.equal(reads[0]?.aborted, true, "last caller should abort the read");
  assert.equal(reads.length, 1);

  // Even if the old read delivers bytes, only the replacement may compile.
  const { loading, interruptedFiber } = await handoff();
  const cancelled = await cancelWaiter();
  for (let i = 0; i < 5; i++) {
    await setImmediate();
    globalThis.gc!();
  }
  assert.equal(immediate.deref(), undefined);
  assert.equal(cancelled.deref(), undefined);
  assert.ok(!interruptedFiber.deref(), "compilation retained the interrupted initiator");
  assert.equal(reads.length, 2);
  assert.equal(compiles, 1);

  // Exercise an already aborted join and retain the next waiter's Effect signal.
  const Controller = globalThis.AbortController;
  const signals: AbortSignal[] = [];
  const reason = new Error("cancelled before joining");
  globalThis.AbortController = class extends Controller {
    constructor() {
      super();
      if (signals.length === 0) this.abort(reason);
      signals.push(this.signal);
    }
  };
  let interrupted: ReturnType<typeof open>;
  let waiter: ReturnType<typeof open>;
  try {
    interrupted = open();
    waiter = open();
  } finally {
    globalThis.AbortController = Controller;
  }
  const listeners = () => signals.flatMap((signal) => getEventListeners(signal, "abort"));
  assert.ok(listeners().length > 0);
  pending.reject(new WebAssembly.CompileError("synthetic compilation failure"));
  assert.ok(Result.isFailure(await loading));
  assert.ok(Result.isFailure(await waiter));
  assert.equal(listeners().length, 0, "settled waiters must remove abort listeners");
  const result = await interrupted;
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.cause, reason);
} finally {
  WebAssembly.compile = compile;
  Object.assign(fs, { readFile });
  syncBuiltinESMExports();
}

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
