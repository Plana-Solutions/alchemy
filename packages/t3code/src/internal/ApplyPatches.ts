import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { rolldown } from "rolldown";
import type { ProviderSpec } from "../Provider.ts";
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
export async function extendServer(root: string, entry: string): Promise<void> {
  const directory = path.join(root, "apps/server/src");
  const file = path.join(directory, "server.ts");
  const source = await fs.readFile(file, "utf8");
  const anchor =
    "    yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });";
  if (source.split(anchor).length !== 2) throw new Error("T3 server startup anchor changed");
  const extension = await rolldown({ input: path.resolve(entry), platform: "node" });
  try {
    await extension.write({
      file: path.join(directory, "alchemy-extension.mjs"),
      format: "esm",
      codeSplitting: false,
    });
  } finally {
    await extension.close();
  }
  const startup = `
    yield* Effect.acquireRelease(
      Effect.promise(() => extension.start({ home: config.baseDir, version: packageJson.version })),
      (stop) => typeof stop === "function" ? Effect.promise(stop) : Effect.void,
    );`;
  await fs.writeFile(
    file,
    'import extension from "./alchemy-extension.mjs";\n' +
      source.replace(anchor, () => anchor + startup),
  );
}

/**
 * Validate `PatchOptions` before cloning upstream source or writing files.
 */
export function validatePatchOptions(options: PatchOptions = {}): void {
  if (options.providers?.length && options.exclude?.includes("acpRegistry")) {
    throw new Error("ACP providers require the acpRegistry driver");
  }
  validateDrivers(options.exclude ?? [], options.providers ?? []);
  validateProviders(options.providers ?? []);
}

/**
 * Apply the SDK's client, driver, provider, workspace, and server-extension
 * transforms to a T3 Code source checkout at `root`. Shared by `buildRuntime`
 * and `scripts/check-upstream.ts` so both exercise the exact same code paths.
 */
export async function applyAllPatches(root: string, options: PatchOptions = {}): Promise<void> {
  validatePatchOptions(options);
  if (options.client !== false) {
    await Effect.runPromise(
      patchClient(path.join(root, "apps/web")).pipe(Effect.provide(NodeServices.layer)),
    );
  }
  await configureDrivers(root, options.exclude ?? [], options.providers ?? []);
  await patchProviders(root, options.providers ?? []);
  if (options.workspaces) await patchWorkspaces(root, options.workspaces);
  if (options.server) await extendServer(root, options.server);
}
