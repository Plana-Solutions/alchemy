import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { RUNTIME_TARGET, RUNTIME_VERSION } from "./internal/Releases.ts";

/** Failed to load, verify, or prepare a T3 Code runtime. */
export class RuntimeError extends Data.TaggedError("T3Code.RuntimeError")<{
  readonly message: string;
}> {}

/** A trusted, locally built T3 distribution. The digest identifies the entire
 * archive, including the matching web client and native dependencies. */
export interface Runtime {
  readonly version: typeof RUNTIME_VERSION;
  readonly target: typeof RUNTIME_TARGET;
  readonly archive: string;
  readonly sha256: string;
}

/** Compiled into the server. Startup runs once after T3 acquires its home.
 * Returning a finalizer ties cleanup to the server's Effect scope. */
export interface ServerExtension {
  readonly start: (server: {
    readonly home: string;
    readonly version: typeof RUNTIME_VERSION;
  }) => Promise<void | (() => void | Promise<void>)>;
}

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const RuntimeManifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(RUNTIME_VERSION),
    target: Schema.Literal(RUNTIME_TARGET),
    sha256: Sha256Hex,
    archive: Schema.String,
  }),
);

/** Resolve an archive beside a trusted build manifest, including after moving
 * the pair to another machine. The App checks the archive against the digest. */
export const readRuntime = Effect.fn("T3Code.readRuntime")(function* (manifest: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs.readFileString(manifest);
  const data = yield* Schema.decodeEffect(RuntimeManifest)(content).pipe(
    Effect.mapError(() => new RuntimeError({ message: "Invalid T3 runtime manifest" })),
  );
  if (data.archive !== `t3-${RUNTIME_VERSION}-${RUNTIME_TARGET}-${data.sha256}.tar.gz`) {
    return yield* new RuntimeError({ message: "Invalid T3 runtime manifest" });
  }
  return {
    version: data.version,
    target: data.target,
    sha256: data.sha256,
    archive: path.resolve(path.dirname(manifest), data.archive),
  } satisfies Runtime;
});
