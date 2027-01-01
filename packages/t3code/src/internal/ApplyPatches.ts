import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { rolldown } from "rolldown";
import type { ProviderSpec } from "../Provider.ts";
import { RuntimeError } from "../Runtime.ts";
import type { WorkspacePolicy } from "../Workspace.ts";
import { configureDrivers, validateDrivers, type BuiltIn } from "./BuiltIns.ts";
import { patchClient } from "./PatchClient.ts";
import { patchProviders, validateProviders } from "./ProviderPatches.ts";
import { patchWorkspaces } from "./WorkspacePatches.ts";

export interface PatchOptions {
  /** Apply the web client edits and overlay (default: true). */
  readonly client?: boolean;
  /** Module default-exporting a ServerExtension. */
  readonly server?: string;
  /** Named ACP instances registered when the server starts. */
  readonly providers?: readonly ProviderSpec[];
  /** Remove these native drivers from the server and matching client. */
  readonly exclude?: readonly BuiltIn[];
  /** Default strategy for root launches. Explicit worktrees take precedence. */
  readonly workspaces?: Exclude<WorkspacePolicy, { type: "remote" }>;
}

/**
 * Bundle `entry` and wire its `start`/`stop` lifecycle hook into T3's server
 * startup.
 */
export const extendServer = Effect.fn("T3Code.extendServer")(function* (
  root: string,
  entry: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, "apps/server/src");
  const startupFile = path.join(directory, "serverStartup.ts");
  const hasStartupFile = yield* fs.exists(startupFile);
  const file = hasStartupFile ? startupFile : path.join(directory, "server.ts");
  const source = yield* fs.readFileString(file);
  const anchor = hasStartupFile
    ? "    return layerApplication.pipe("
    : "    yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });";
  if (source.split(anchor).length !== 2) {
    return yield* new RuntimeError({ message: "T3 server startup anchor changed" });
  }
  const input = path.resolve(entry);
  const outputFile = path.join(directory, "alchemy-extension.mjs");
  yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => rolldown({ input, platform: "node" }),
      catch: (cause) =>
        new RuntimeError({ message: `Could not bundle server extension: ${String(cause)}` }),
    }),
    (extension) =>
      Effect.tryPromise({
        try: () =>
          extension.write({
            file: outputFile,
            format: "esm",
            codeSplitting: false,
          }),
        catch: (cause) =>
          new RuntimeError({ message: `Could not write server extension: ${String(cause)}` }),
      }),
    (extension) => Effect.promise(() => extension.close()).pipe(Effect.ignore),
  );
  const startup = `
    yield* Effect.acquireRelease(
      Effect.promise(() => Promise.resolve(extension.start({ home: config.baseDir, version: packageJson.version }))),
      (stop) => typeof stop === "function" ? Effect.promise(() => Promise.resolve(stop())) : Effect.void,
    );`;
  const replacement = hasStartupFile ? `${startup.trimStart()}\n${anchor}` : anchor + startup;
  yield* fs.writeFileString(
    file,
    'import extension from "./alchemy-extension.mjs";\n' +
      source.replace(anchor, () => replacement),
  );
});

/**
 * Validate `PatchOptions` before cloning upstream source or writing files.
 */
export const validatePatchOptions = Effect.fnUntraced(function* (options: PatchOptions = {}) {
  if (options.providers?.length && options.exclude?.includes("acpRegistry")) {
    return yield* new RuntimeError({ message: "ACP providers require the acpRegistry driver" });
  }
  yield* validateDrivers(options.exclude ?? [], options.providers ?? []);
  yield* validateProviders(options.providers ?? []);
});

/**
 * Apply the SDK's client, driver, provider, workspace, and server-extension
 * transforms to a T3 Code source checkout at `root`. Shared by `buildRuntime`
 * and `scripts/check-upstream.ts` so both exercise the exact same code paths.
 */
export const applyAllPatches = Effect.fn("T3Code.applyAllPatches")(function* (
  root: string,
  options: PatchOptions = {},
) {
  const path = yield* Path.Path;
  yield* validatePatchOptions(options);
  if (options.client !== false) {
    yield* patchClient(path.join(root, "apps/web"));
  }
  yield* configureDrivers(root, options.exclude ?? [], options.providers ?? []);
  yield* patchProviders(root, options.providers ?? []);
  if (options.workspaces) yield* patchWorkspaces(root, options.workspaces);
  if (options.server) yield* extendServer(root, options.server);
});
