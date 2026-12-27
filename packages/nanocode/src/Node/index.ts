import { readFile } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Sql } from "nanocode-ts/node";
import { Storage, failure } from "../Runtime.ts";

const compile = async () =>
  WebAssembly.compile(
    await readFile(new URL(import.meta.resolve("nanocode-ts/nanocode_wasm.wasm"))),
  );

let compiled: Promise<WebAssembly.Module> | WeakRef<WebAssembly.Module> | undefined;
let idle: NodeJS.Timeout | undefined;
const loadModule = async () => {
  // Reusing the compiled module on Bun changes the GateLog key on reopen.
  if (process.versions.bun) return compile();
  if (compiled instanceof WeakRef) {
    const module = compiled.deref();
    compiled = module && Promise.resolve(module);
  }
  const module = await (compiled ??= compile().catch((error) => {
    compiled = undefined;
    throw error;
  }));

  // Keep short bursts warm across GC. After five idle seconds only open stores
  // need to keep the module alive.
  clearTimeout(idle);
  idle = setTimeout(() => {
    compiled = new WeakRef(module);
    idle = undefined;
  }, 5_000).unref();
  return module;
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
