import { readFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Sql } from "nanocode-ts/node";
import { Storage, failure } from "../Runtime.ts";

type Waiter = (result: Promise<WebAssembly.Module>) => void;
interface Load {
  waiters: Set<Waiter>;
  onAbort?: () => void;
}
let compiled: WeakRef<WebAssembly.Module> | undefined;
let compiling: Load | undefined;

const wasm = () => new URL(import.meta.resolve("nanocode-ts/nanocode_wasm.wasm"));

const compile = async (load: Load) => {
  const controller = new AbortController();
  const cancelIfIdle = () => {
    if (load.onAbort && compiling === load && load.waiters.size === 0) {
      // A replacement must never join a read that is about to reject.
      compiling = undefined;
      controller.abort();
    }
  };
  // Only the last cancellation needs a check. A synchronous replacement can still join.
  load.onAbort = () => queueMicrotask(cancelIfIdle);
  try {
    if (load.waiters.size === 0) load.onAbort();
    const bytes = await readFile(wasm(), { signal: controller.signal });
    cancelIfIdle();
    controller.signal.throwIfAborted();
    return WebAssembly.compile(bytes);
  } finally {
    load.onAbort = undefined;
  }
};

// Keep completion callbacks outside the calling request's closure.
const startLoad = (load: Load) => {
  // A promise hook may have cancelled the first caller during registration.
  if (load.waiters.size === 0) {
    compiling = undefined;
    return;
  }
  const result = compile(load);
  const settle = () => {
    if (compiling === load) compiling = undefined;
    for (const resolve of load.waiters) resolve(result);
    load.waiters.clear();
  };
  void result.then((module) => {
    compiled = new WeakRef(module);
    settle();
  }, settle);
};

const loadModule = async (signal: AbortSignal) => {
  // Reusing the compiled module on Bun changes the GateLog key on reopen.
  if (process.versions.bun) return WebAssembly.compile(await readFile(wasm()));

  // Open stores keep the module alive. An expiry timer would also retain the
  // opening request's AsyncLocalStorage context after the store closes.
  const cached = compiled?.deref();
  if (cached) return cached;

  // Let same-turn cancellations settle before the first live caller starts I/O.
  // An existing load must be joined immediately, even if it is about to fail.
  if (!compiling) {
    await Promise.resolve();
    signal.throwIfAborted();
  }

  // Publish before creating any promise that could reenter. Even the first
  // caller must be able to detach its Effect fiber while compilation continues.
  const starting = compiling === undefined;
  const load: Load = (compiling ??= { waiters: new Set<Waiter>() });
  const pending = new Promise<WebAssembly.Module>((resolve) => {
    signal.throwIfAborted();
    const finish: Waiter = (result) => {
      signal.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => {
      load.waiters.delete(finish);
      if (load.waiters.size === 0) load.onAbort?.();
    };
    load.waiters.add(finish);
    signal.addEventListener("abort", cancel, { once: true });
  });
  if (starting) startLoad(load);
  return pending;
};

/**
 * Keep sessions in a SQLite file owned by one Node process. Pass `:memory:` for tests.
 *
 * **Example:** Store sessions across restarts
 * ```ts
 * const Live = Nanocode.HarnessLive.pipe(Layer.provide(SqliteStorage("./agents.sqlite")))
 * ```
 *
 * @layer
 * @provides Nanocode.Storage
 */
export const SqliteStorage = (path: string) =>
  Layer.effect(
    Storage,
    Effect.gen(function* () {
      const module = yield* Effect.tryPromise({ try: loadModule, catch: failure });
      const sql = yield* Effect.acquireRelease(
        Effect.try({ try: () => Sql.open(path), catch: failure }),
        (db) => Effect.sync(() => db.close()),
      );
      return { module: () => module, sql: { ...sql, sole_writer: true } };
    }),
  );
