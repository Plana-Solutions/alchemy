import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Configure only the disposable Foreman copy. The startup log distinguishes a
 * custom executable from the official release with the same version. */
export const useRuntimeProbe = Effect.fn(function* (project: string, manifest: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(project, "src", "Foreman.ts");
  const log = path.join(project, "extension.log");
  const source = yield* fs.readFileString(file);
  const withImport = `import * as NodeServices from "@effect/platform-node/NodeServices";\n${source}`;
  yield* fs.writeFileString(
    file,
    withImport.replace(
      "    brand:",
      () =>
        `    runtime: await Effect.runPromise(
      T3Code.readRuntime(${JSON.stringify(path.resolve(manifest))}).pipe(
        Effect.provide(NodeServices.layer),
      ),
    ),
    agentEnv: { T3_RUNTIME_PROBE: ${JSON.stringify(log)} },
    brand:`,
    ),
  );
  return log;
});
