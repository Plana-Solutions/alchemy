import { readFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Sql } from "nanocode-ts/node";
import { Storage, failure } from "../Runtime.ts";

type Waiter = (result: Promise<WebAssembly.Module>) => void;
let compiled: WeakRef<WebAssembly.Module> | undefined;
let compiling: Set<Waiter> | undefined;

const compile = async (signal?: AbortSignal) => {
  const bytes = await readFile(new URL(import.meta.resolve("nanocode-ts/nanocode_wasm.wasm")));
  if (signal?.aborted && compiling?.size === 0) {
    // Let a new opener retry before the abandoned load's rejection is delivered.
    compiling = undefined;
    signal.throwIfAborted();
  }
  return WebAssembly.compile(bytes);
};

const loadModule = async (signal: AbortSignal) => {
  // Reusing the compiled module on Bun changes the GateLog key on reopen.
  if (process.versions.bun) return compile();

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
      active.add(resolve);
      signal.addEventListener("abort", () => active.delete(resolve), { once: true });
    });
  }

  // Publish before any promise or file hook can reenter.
  const waiters = new Set<Waiter>();
  compiling = waiters;
  const result = compile(signal);
  try {
    const module = await result;
    compiled = new WeakRef(module);
    return module;
  } finally {
    if (compiling === waiters) compiling = undefined;
    for (const resolve of waiters) resolve(result);
    waiters.clear();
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
