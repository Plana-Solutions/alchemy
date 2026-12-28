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

const compile = async (load: Load, signal: AbortSignal) => {
  // The initiating caller can leave while another store still needs the read.
  const controller = new AbortController();
  const idle = () => signal.aborted && load.waiters.size === 0;
  const cancelIfIdle = () => {
    if (load.onAbort && compiling === load && idle()) {
      // A replacement must never join a read that is about to reject.
      compiling = undefined;
      controller.abort();
    }
  };
  // Only the last cancellation needs a check. A synchronous replacement can still join.
  load.onAbort = () => {
    if (idle()) queueMicrotask(cancelIfIdle);
  };
  signal.addEventListener("abort", load.onAbort);
  try {
    if (signal.aborted) load.onAbort();
    const bytes = await readFile(wasm(), { signal: controller.signal });
    cancelIfIdle();
    controller.signal.throwIfAborted();
    return WebAssembly.compile(bytes);
  } finally {
    signal.removeEventListener("abort", load.onAbort);
    load.onAbort = undefined;
  }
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

  // A reaction on the shared promise would retain a cancelled request until
  // compilation finishes. Give each waiter a detachable promise instead.
  const active = compiling;
  if (active) {
    return new Promise<WebAssembly.Module>((resolve) => {
      // Promise creation can reenter before its executor runs.
      signal.throwIfAborted();
      const finish: Waiter = (result) => {
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      const cancel = () => {
        active.waiters.delete(finish);
        active.onAbort?.();
      };
      active.waiters.add(finish);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  // Publish before any promise or file hook can reenter.
  const load: Load = { waiters: new Set() };
  compiling = load;
  const result = compile(load, signal);
  try {
    const module = await result;
    compiled = new WeakRef(module);
    return module;
  } finally {
    if (compiling === load) compiling = undefined;
    for (const resolve of load.waiters) resolve(result);
    load.waiters.clear();
  }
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
