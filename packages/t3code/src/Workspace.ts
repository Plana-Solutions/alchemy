import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import type { Client } from "./Client.ts";

/** Thread uses the project root checkout. No worktree is created. */
export interface LocalPolicy {
  readonly type: "local";
}

/**
 * Thread uses a specific existing worktree at `path`. Threads sharing the
 * same `path` see each other's uncommitted changes.
 */
export interface SharedPolicy {
  readonly type: "shared";
  /** Absolute path of the existing worktree the thread should run in. */
  readonly path: string;
}

/**
 * Thread gets its own fresh git worktree. T3 Code checks it out from
 * `baseRef` on the branch derived by T3 or the supplied `branch`.
 */
export interface IsolatedPolicy {
  readonly type: "isolated";
  /** The git ref (branch or commit) the worktree checks out from. */
  readonly baseRef: string;
  /** Fixed branch name for the worktree. T3 Code generates one when absent. */
  readonly branch?: string | undefined;
  /**
   * Check out from the remote tracking ref rather than the local one.
   * Useful when the local `baseRef` is behind the remote.
   * @default false
   */
  readonly startFromOrigin?: boolean | undefined;
}

/** Select a server through Workspace.router. */
export interface RemotePolicy {
  readonly type: "remote";
  /**
   * The key the product uses to wake or attach to a server.
   */
  readonly environmentId: string;
}

/** How a thread's working directory is set up. */
export type WorkspacePolicy = LocalPolicy | SharedPolicy | IsolatedPolicy | RemotePolicy;

/** Thread uses the project root checkout. */
export const local = (): LocalPolicy => ({ type: "local" });

/**
 * Thread uses a specific existing worktree at `path`. All threads with the
 * same path share the directory and see each other's uncommitted changes.
 */
export const shared = (path: string): SharedPolicy => ({ type: "shared", path });

/**
 * Thread gets its own fresh git worktree checked out from `baseRef`.
 */
export const isolated = (
  baseRef: string,
  opts?: { readonly branch?: string; readonly startFromOrigin?: boolean },
): IsolatedPolicy => ({
  type: "isolated",
  baseRef,
  ...(opts?.branch !== undefined ? { branch: opts.branch } : {}),
  ...(opts?.startFromOrigin !== undefined ? { startFromOrigin: opts.startFromOrigin } : {}),
});

/** Select a server through Workspace.router. */
export const remote = (environmentId: string): RemotePolicy => ({
  type: "remote",
  environmentId,
});

/**
 * The T3 Code 0.1.17 wire `workspaceStrategy` for `orchestration.launchThread`.
 *
 * Returns `undefined` for `remote` policies: a remote thread's workspace is
 * determined by the target environment, not by this call.
 */
export type WorkspaceStrategy =
  | { readonly type: "root" }
  | { readonly type: "existing_worktree"; readonly worktreePath: string }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string;
      readonly startFromOrigin?: boolean;
    };

/**
 * Converts a {@link WorkspacePolicy} to the wire `workspaceStrategy` for
 * `orchestration.launchThread`. Returns `undefined` for `remote` policies.
 */
export function toWorkspaceStrategy(policy: WorkspacePolicy): WorkspaceStrategy | undefined {
  switch (policy.type) {
    case "local":
      return { type: "root" };
    case "shared":
      return { type: "existing_worktree", worktreePath: policy.path };
    case "isolated":
      return {
        type: "worktree",
        baseRef: policy.baseRef,
        ...(policy.branch !== undefined ? { branch: policy.branch } : {}),
        ...(policy.startFromOrigin !== undefined
          ? { startFromOrigin: policy.startFromOrigin }
          : {}),
      };
    case "remote":
      return undefined;
  }
}

/**
 * Share a scoped server connection for concurrent users of one workspace.
 * The product's acquire effect wakes or provisions the server and registers
 * its release action. Keep the scope open through the last turn that needs it.
 * Use a distinct environment ID for each isolated workspace.
 */
export const router = <E, R>(
  acquire: (environmentId: string) => Effect.Effect<Client["Service"], E, R>,
  options?: { readonly idleTimeToLive?: Duration.Input },
) =>
  Effect.map(
    RcMap.make({ lookup: acquire, idleTimeToLive: options?.idleTimeToLive }),
    (servers) => ({
      open: (workspace: RemotePolicy) => RcMap.get(servers, workspace.environmentId),
    }),
  );
