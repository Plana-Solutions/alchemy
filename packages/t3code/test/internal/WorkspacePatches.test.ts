/**
 * Tests for WorkspacePatches — validates patch anchors against the actual
 * T3 Code 0.1.17 server source and verifies the apply/reject logic.
 *
 * Tests that touch the filesystem use a copy of the upstream source in a temp
 * directory so they never modify `~/t3code`.
 */

import assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { describe, test, before, after } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RUNTIME_VERSION } from "../../src/internal/Releases.ts";
import { patchWorkspaces, serverPatchesFor } from "../../src/internal/WorkspacePatches.ts";
import { isolated, local, remote, shared } from "../../src/Workspace.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const upstreamCheckout = process.env.T3_SOURCE ?? nodePath.join(os.homedir(), "t3code");
const hasUpstreamCheckout = fsSync.existsSync(nodePath.join(upstreamCheckout, ".git"));

const FALLBACK_LAUNCH_SOURCE = `const launch = Effect.fn("ThreadLaunchService.launch")(function* (request) {
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;
      return input;
});
`;

/** Read a file from the pinned T3 git tag without checking it out. */
const showUpstream = Effect.fn(function* (relPath: string) {
  const path = yield* Path.Path;
  const source = yield* Config.String("T3_SOURCE").pipe(
    Config.orElse(() =>
      Config.String("HOME").pipe(Config.map((home) => path.join(home, "t3code"))),
    ),
  );
  return yield* Effect.sync(() =>
    cp.execFileSync("git", ["-C", source, "show", `v${RUNTIME_VERSION}:${relPath}`], {
      encoding: "utf8",
    }),
  );
});

/** Build a minimal fake T3 source tree under `dir` with only the server file. */
const makeServerTree = Effect.fn(function* (dir: string, overrides: Record<string, string> = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSrc = path.join(dir, "apps", "server", "src", "orchestration-v2");
  yield* fs.makeDirectory(serverSrc, { recursive: true });
  const original =
    overrides["ThreadLaunchService.ts"] ??
    (hasUpstreamCheckout
      ? yield* showUpstream("apps/server/src/orchestration-v2/ThreadLaunchService.ts")
      : FALLBACK_LAUNCH_SOURCE);
  yield* fs.writeFileString(path.join(serverSrc, "ThreadLaunchService.ts"), original);
});

/** Execute the generated launch-strategy block directly to verify runtime semantics. */
function evaluatePatchedLaunch(
  replaceText: string,
  request: { readonly projectId: string; readonly workspaceStrategy: Record<string, unknown> },
  isScratch: boolean,
) {
  const jsBody = replaceText
    .replaceAll(": ThreadLaunchInput", "")
    .replaceAll("yield* managedFolders.isScratchProject(request.projectId)", "isScratch");
  const fn = new Function("request", "isScratch", `${jsBody}\nreturn input;`) as (
    req: typeof request,
    scratch: boolean,
  ) => typeof request;
  return fn(request, isScratch);
}

// ---------------------------------------------------------------------------
// Anchor-existence tests (against real upstream)
// ---------------------------------------------------------------------------

describe("server patch anchors exist in T3 upstream", { skip: !hasUpstreamCheckout }, () => {
  let launchServiceText: string;

  before(async () => {
    launchServiceText = await run(
      showUpstream("apps/server/src/orchestration-v2/ThreadLaunchService.ts"),
    );
  });

  test("isolated policy anchor appears exactly once", () => {
    const patches = serverPatchesFor(isolated("main"));
    assert.equal(patches.length, 1);
    for (const patch of patches) {
      for (const edit of patch.edits) {
        const count = launchServiceText.split(edit.find).length - 1;
        assert.equal(count, 1, `patch ${patch.id}: anchor appeared ${count} times in ${edit.file}`);
      }
    }
  });

  test("shared policy anchor appears exactly once", () => {
    const patches = serverPatchesFor(shared("/wt"));
    assert.equal(patches.length, 1);
    for (const patch of patches) {
      for (const edit of patch.edits) {
        const count = launchServiceText.split(edit.find).length - 1;
        assert.equal(count, 1, `patch ${patch.id}: anchor appeared ${count} times`);
      }
    }
  });

  test("local policy produces no patches (root is already the default)", () => {
    assert.equal(serverPatchesFor(local()).length, 0);
  });

  test("remote policy produces no patches (remote manages its own workspace)", () => {
    assert.equal(serverPatchesFor(remote("env-1")).length, 0);
  });
});

// ---------------------------------------------------------------------------
// serverPatchesFor shape tests
// ---------------------------------------------------------------------------

describe("serverPatchesFor", () => {
  test("isolated yields one patch targeting ThreadLaunchService.ts", () => {
    const patches = serverPatchesFor(isolated("main"));
    assert.equal(patches.length, 1);
    assert.equal(patches[0]!.id, "workspace-policy-isolated");
    assert.ok(patches[0]!.edits.every((e) => e.file === "orchestration-v2/ThreadLaunchService.ts"));
  });

  test("isolated replace contains the baseRef", () => {
    const patches = serverPatchesFor(isolated("main"));
    const replaceText = patches[0]!.edits[0]!.replace;
    assert.ok(replaceText.includes('"main"'), "replace should embed the baseRef");
    assert.ok(replaceText.includes('"worktree"'), "replace should use worktree type");
  });

  test("isolated with branch and startFromOrigin embeds both", () => {
    const patches = serverPatchesFor(isolated("v2", { branch: "feat/x", startFromOrigin: true }));
    const replaceText = patches[0]!.edits[0]!.replace;
    assert.ok(replaceText.includes('"feat/x"'), "replace should embed branch");
    assert.ok(
      replaceText.includes('"startFromOrigin":true'),
      "replace should embed startFromOrigin",
    );
  });

  test("isolated with only baseRef does not embed branch or startFromOrigin", () => {
    const patches = serverPatchesFor(isolated("main"));
    const replaceText = patches[0]!.edits[0]!.replace;
    assert.ok(!replaceText.includes('"branch"'), "should not include branch key");
    assert.ok(!replaceText.includes('"startFromOrigin"'), "should not include startFromOrigin key");
  });

  test("shared yields one patch targeting ThreadLaunchService.ts", () => {
    const patches = serverPatchesFor(shared("/some/wt"));
    assert.equal(patches.length, 1);
    assert.equal(patches[0]!.id, "workspace-policy-shared");
    assert.ok(patches[0]!.edits.every((e) => e.file === "orchestration-v2/ThreadLaunchService.ts"));
  });

  test("shared replace contains the path and existing_worktree type", () => {
    const patches = serverPatchesFor(shared("/some/wt"));
    const replaceText = patches[0]!.edits[0]!.replace;
    assert.ok(replaceText.includes('"/some/wt"'), "replace should embed the path");
    assert.ok(
      replaceText.includes('"existing_worktree"'),
      "replace should use existing_worktree type",
    );
  });

  test("local yields no patches", () => {
    assert.deepEqual(serverPatchesFor(local()), []);
  });

  test("remote yields no patches", () => {
    assert.deepEqual(serverPatchesFor(remote("env")), []);
  });

  test("isolated replace preserves explicit non-root choices", () => {
    // The replacement must keep the `request.workspaceStrategy.type === "root"` guard.
    const replaceText = serverPatchesFor(isolated("main"))[0]!.edits[0]!.replace;
    assert.ok(
      replaceText.includes('request.workspaceStrategy.type === "root"'),
      "must preserve explicit non-root choices",
    );
  });

  test("shared replace preserves explicit non-root choices", () => {
    const replaceText = serverPatchesFor(shared("/wt"))[0]!.edits[0]!.replace;
    assert.ok(
      replaceText.includes('request.workspaceStrategy.type === "root"'),
      "must preserve explicit non-root choices",
    );
  });

  test("shared policy keeps Scratch projects in their own root folder while routing non-Scratch root launches to existing_worktree", () => {
    const replaceText = serverPatchesFor(shared("/shared/wt"))[0]!.edits[0]!.replace;
    const scratchRoot = evaluatePatchedLaunch(
      replaceText,
      { projectId: "scratch-1", workspaceStrategy: { type: "root" } },
      true,
    );
    assert.deepEqual(scratchRoot.workspaceStrategy, { type: "root" });

    const repoRoot = evaluatePatchedLaunch(
      replaceText,
      { projectId: "repo-1", workspaceStrategy: { type: "root" } },
      false,
    );
    assert.deepEqual(repoRoot.workspaceStrategy, {
      type: "existing_worktree",
      worktreePath: "/shared/wt",
    });

    const explicitWorktree = evaluatePatchedLaunch(
      replaceText,
      { projectId: "repo-1", workspaceStrategy: { type: "worktree", baseRef: "dev" } },
      false,
    );
    assert.deepEqual(explicitWorktree.workspaceStrategy, { type: "worktree", baseRef: "dev" });

    const scratchWorktree = evaluatePatchedLaunch(
      replaceText,
      { projectId: "scratch-1", workspaceStrategy: { type: "worktree", baseRef: "dev" } },
      true,
    );
    assert.deepEqual(scratchWorktree.workspaceStrategy, { type: "root" });
  });

  test("isolated policy keeps Scratch projects in their own root folder while routing non-Scratch root launches to worktree", () => {
    const replaceText = serverPatchesFor(isolated("main"))[0]!.edits[0]!.replace;
    const scratchRoot = evaluatePatchedLaunch(
      replaceText,
      { projectId: "scratch-1", workspaceStrategy: { type: "root" } },
      true,
    );
    assert.deepEqual(scratchRoot.workspaceStrategy, { type: "root" });

    const repoRoot = evaluatePatchedLaunch(
      replaceText,
      { projectId: "repo-1", workspaceStrategy: { type: "root" } },
      false,
    );
    assert.deepEqual(repoRoot.workspaceStrategy, { type: "worktree", baseRef: "main" });

    const explicitExisting = evaluatePatchedLaunch(
      replaceText,
      { projectId: "repo-1", workspaceStrategy: { type: "existing_worktree", worktreePath: "/x" } },
      false,
    );
    assert.deepEqual(explicitExisting.workspaceStrategy, {
      type: "existing_worktree",
      worktreePath: "/x",
    });
  });
});

// ---------------------------------------------------------------------------
// patchWorkspaces integration tests (temp filesystem)
// ---------------------------------------------------------------------------

describe("patchWorkspaces", () => {
  let tmpDir: string;

  before(() =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        tmpDir = yield* fs.makeTempDirectory({ prefix: "t3code-workspace-test-" });
      }),
    ),
  );

  after(() =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(tmpDir, { recursive: true, force: true });
      }),
    ),
  );

  function launchPath(path: Path.Path, root: string): string {
    return path.join(root, "apps", "server", "src", "orchestration-v2", "ThreadLaunchService.ts");
  }

  test("isolated: patches ThreadLaunchService to inject worktree strategy", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "isolated-test");
        yield* makeServerTree(root);

        yield* Effect.promise(() => patchWorkspaces(root, isolated("main")));

        const patched = yield* fs.readFileString(launchPath(path, root));
        assert.ok(patched.includes('"worktree"'), "should inject worktree type");
        assert.ok(patched.includes('"main"'), "should embed the baseRef");
        assert.ok(
          patched.includes("managedFolders.isScratchProject(request.projectId)"),
          "should guard Scratch projects",
        );
        assert.ok(
          patched.includes('request.workspaceStrategy.type === "root"'),
          "should preserve explicit non-root choices",
        );
      }),
    ));

  test("isolated with extra opts: branch and startFromOrigin are embedded", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "isolated-opts-test");
        yield* makeServerTree(root);

        yield* Effect.promise(() =>
          patchWorkspaces(root, isolated("main", { branch: "feat/x", startFromOrigin: true })),
        );

        const patched = yield* fs.readFileString(launchPath(path, root));
        assert.ok(patched.includes('"feat/x"'), "should embed branch");
        assert.ok(patched.includes('"startFromOrigin":true'), "should embed startFromOrigin");
      }),
    ));

  test("shared: patches ThreadLaunchService to inject existing_worktree strategy", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "shared-test");
        yield* makeServerTree(root);

        yield* Effect.promise(() => patchWorkspaces(root, shared("/some/wt")));

        const patched = yield* fs.readFileString(launchPath(path, root));
        assert.ok(patched.includes('"existing_worktree"'), "should inject existing_worktree type");
        assert.ok(patched.includes('"/some/wt"'), "should embed the path");
        assert.ok(
          patched.includes("managedFolders.isScratchProject(request.projectId)"),
          "should guard Scratch projects",
        );
      }),
    ));

  test("local: no-op — file is unchanged", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "local-test");
        yield* makeServerTree(root);

        const before = yield* fs.readFileString(launchPath(path, root));
        yield* Effect.promise(() => patchWorkspaces(root, local()));
        const after = yield* fs.readFileString(launchPath(path, root));

        assert.equal(after, before, "local policy should not modify the file");
      }),
    ));

  test("remote: no-op — file is unchanged", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "remote-test");
        yield* makeServerTree(root);

        const before = yield* fs.readFileString(launchPath(path, root));
        yield* Effect.promise(() => patchWorkspaces(root, remote("env-1")));
        const after = yield* fs.readFileString(launchPath(path, root));

        assert.equal(after, before, "remote policy should not modify the file");
      }),
    ));

  test("throws when anchor is missing (wrong version)", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-anchor-test");
        yield* makeServerTree(root, {
          "ThreadLaunchService.ts": "// stub — anchor is gone\n",
        });

        yield* Effect.promise(() =>
          assert.rejects(
            () => patchWorkspaces(root, isolated("main")),
            (err: Error) => {
              assert.ok(
                err.message.includes("workspace-policy-isolated"),
                "error names the patch id",
              );
              assert.ok(err.message.includes("0 times"), "error reports the count");
              return true;
            },
          ),
        );
      }),
    ));

  test("throws for shared when anchor is missing", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-anchor-shared-test");
        yield* makeServerTree(root, { "ThreadLaunchService.ts": "// stub\n" });

        yield* Effect.promise(() =>
          assert.rejects(
            () => patchWorkspaces(root, shared("/wt")),
            (err: Error) => {
              assert.ok(
                err.message.includes("workspace-policy-shared"),
                "error names the patch id",
              );
              return true;
            },
          ),
        );
      }),
    ));
});
