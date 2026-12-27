import { readFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Sql } from "nanocode-ts/node";
import { Storage, failure } from "../Runtime.ts";

const compile = async () =>
  WebAssembly.compile(
    await readFile(new URL(import.meta.resolve("nanocode-ts/nanocode_wasm.wasm"))),
  );

let compiled: WeakRef<WebAssembly.Module> | undefined;
let compiling: Promise<WebAssembly.Module> | undefined;
const loadModule = async () => {
  // Reusing the compiled module on Bun changes the GateLog key on reopen.
  if (process.versions.bun) return compile();

  // Open stores keep the module alive. An expiry timer would also retain the
  // opening request's AsyncLocalStorage context after the store closes.
  const cached = compiled?.deref();
  if (cached) return cached;

  // Promise creation can itself run a synchronous Node hook that opens a store.
  // Check for a competing load after allocation and publish before resolving the file.
  const pending = Promise.withResolvers<WebAssembly.Module>();
  if (compiling) return compiling;
  compiling = pending.promise;
  try {
    pending.resolve(compile());
    const module = await compiling;
    compiled = new WeakRef(module);
    return module;
  } finally {
    compiling = undefined;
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
