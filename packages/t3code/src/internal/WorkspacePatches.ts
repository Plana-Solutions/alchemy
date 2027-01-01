import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RuntimeError } from "../Runtime.ts";
import type { WorkspacePolicy } from "../Workspace.ts";

/** A validated text edit to a file under `apps/server/src`. */
export interface ServerPatch {
  readonly id: string;
  /** Why the server needs changing here. */
  readonly why: string;
  readonly edits: ReadonlyArray<{
    /** Relative to `apps/server/src`. */
    readonly file: string;
    /** Text that must appear exactly once; replaced by {@link replace}. */
    readonly find: string;
    readonly replace: string;
  }>;
}

/**
 * Anchor: the Scratch-normalisation block inside
 * `ThreadLaunchService.launch` as it appears in T3 Code 0.1.17.
 *
 * Verified against
 * `git -C ~/t3code show v0.1.17:apps/server/src/orchestration-v2/ThreadLaunchService.ts`.
 */
const LAUNCH_FILE = "orchestration-v2/ThreadLaunchService.ts";

const SCRATCH_NORMALIZE_FIND = `      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;`;

/** Builds the replacement block that applies `strategy` to non-Scratch root launches. */
function injectPolicyReplace(strategyLiteral: string): string {
  return `      // Scratch has no Git repository. Keep Scratch projects in their own folder
      // even when a product sets a default workspace policy, and preserve explicit
      // non-root choices from callers.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "root"
          ? (yield* managedFolders.isScratchProject(request.projectId))
            ? request
            : { ...request, workspaceStrategy: ${strategyLiteral} }
          : request.workspaceStrategy.type === "worktree" &&
              (yield* managedFolders.isScratchProject(request.projectId))
            ? { ...request, workspaceStrategy: { type: "root" } }
            : request;`;
}

/**
 * Returns the server-side {@link ServerPatch} array for the given workspace
 * policy, or an empty array when no server patches are required (`local` and
 * `remote` policies use the default T3 launch behaviour).
 */
export function serverPatchesFor(policy: WorkspacePolicy): ReadonlyArray<ServerPatch> {
  switch (policy.type) {
    case "isolated": {
      const strategy: Record<string, unknown> = { type: "worktree", baseRef: policy.baseRef };
      if (policy.branch !== undefined) strategy.branch = policy.branch;
      if (policy.startFromOrigin !== undefined) strategy.startFromOrigin = policy.startFromOrigin;
      return [
        {
          id: "workspace-policy-isolated",
          why: `Route non-Scratch root launches to a fresh worktree from "${policy.baseRef}", bypassing per-project settings. Remove when T3 Code accepts a server-wide default workspace strategy for root thread launches.`,
          edits: [
            {
              file: LAUNCH_FILE,
              find: SCRATCH_NORMALIZE_FIND,
              replace: injectPolicyReplace(JSON.stringify(strategy)),
            },
          ],
        },
      ];
    }
    case "shared":
      return [
        {
          id: "workspace-policy-shared",
          why: `Route non-Scratch root launches to the shared worktree at "${policy.path}", bypassing per-project settings. Remove when T3 Code accepts a server-wide default workspace strategy for root thread launches.`,
          edits: [
            {
              file: LAUNCH_FILE,
              find: SCRATCH_NORMALIZE_FIND,
              replace: injectPolicyReplace(
                JSON.stringify({ type: "existing_worktree", worktreePath: policy.path }),
              ),
            },
          ],
        },
      ];
    case "local":
    case "remote":
      // `local`: root is already the T3 default — no patch needed.
      // `remote`: the client targets the linked environment; the remote
      //   server manages its own workspace and needs no patch here.
      return [];
  }
}

/**
 * Applies server-side source patches to the T3 Code source tree at `root` so
 * that the compiled server routes new threads according to `policy`.
 *
 * Each patch's `find` text must appear exactly once in the target file, or the
 * Effect fails with {@link RuntimeError}. This ensures the patches are compatible
 * with the installed T3 Code version.
 *
 * - `local` policy: no-op — the T3 default is already `{ type: "root" }`.
 * - `shared` policy: overrides non-Scratch `root` launches to the existing worktree at
 *   `policy.path`; explicit non-root choices from the caller are preserved.
 * - `isolated` policy: overrides non-Scratch `root` launches to a fresh worktree from
 *   `policy.baseRef`; threads wake concurrently as each worktree finishes.
 * - `remote` policy: no-op — the remote environment manages its own workspace.
 *
 * @param root Path to the T3 Code source tree (the directory containing `apps/`).
 * @param policy The workspace policy to enforce.
 */
export const patchWorkspaces = Effect.fn("T3Code.patchWorkspaces")(function* (
  root: string,
  policy: WorkspacePolicy,
) {
  const patches = serverPatchesFor(policy);
  if (patches.length === 0) return;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSrc = path.resolve(root, "apps", "server", "src");
  for (const patch of patches) {
    for (const edit of patch.edits) {
      const file = path.join(serverSrc, edit.file);
      const text = yield* fs.readFileString(file);
      const count = text.split(edit.find).length - 1;
      if (count !== 1) {
        return yield* new RuntimeError({
          message: `${patch.id}: apps/server/src/${edit.file} has the anchor ${count} times:\n${edit.find}`,
        });
      }
      yield* fs.writeFileString(
        file,
        text.replace(edit.find, () => edit.replace),
      );
    }
  }
});
