import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isolated,
  local,
  remote,
  shared,
  toWorkspaceStrategy,
  type IsolatedPolicy,
  type LocalPolicy,
  type RemotePolicy,
  type SharedPolicy,
  type WorkspacePolicy,
  type WorkspaceStrategy,
} from "../src/Workspace.ts";

describe("workspace policy factories", () => {
  test("local() returns a LocalPolicy", () => {
    const p: LocalPolicy = local() as LocalPolicy;
    assert.equal(p.type, "local");
  });

  test("shared() returns a SharedPolicy with the given path", () => {
    const p: SharedPolicy = shared("/repo/wt") as SharedPolicy;
    assert.equal(p.type, "shared");
    assert.equal(p.path, "/repo/wt");
  });

  test("isolated() with only baseRef", () => {
    const p: IsolatedPolicy = isolated("main") as IsolatedPolicy;
    assert.equal(p.type, "isolated");
    assert.equal(p.baseRef, "main");
    assert.equal(p.branch, undefined);
    assert.equal(p.startFromOrigin, undefined);
  });

  test("isolated() with branch and startFromOrigin", () => {
    const p: IsolatedPolicy = isolated("main", {
      branch: "feat/x",
      startFromOrigin: true,
    }) as IsolatedPolicy;
    assert.equal(p.type, "isolated");
    assert.equal(p.baseRef, "main");
    assert.equal(p.branch, "feat/x");
    assert.equal(p.startFromOrigin, true);
  });

  test("isolated() with partial opts: branch only", () => {
    const p: IsolatedPolicy = isolated("v2", { branch: "hotfix/y" }) as IsolatedPolicy;
    assert.equal(p.branch, "hotfix/y");
    assert.equal(p.startFromOrigin, undefined);
  });

  test("isolated() with partial opts: startFromOrigin only", () => {
    const p: IsolatedPolicy = isolated("v2", { startFromOrigin: false }) as IsolatedPolicy;
    assert.equal(p.branch, undefined);
    assert.equal(p.startFromOrigin, false);
  });

  test("remote() returns a RemotePolicy with the given environmentId", () => {
    const p: RemotePolicy = remote("env-123") as RemotePolicy;
    assert.equal(p.type, "remote");
    assert.equal(p.environmentId, "env-123");
  });
});

describe("toWorkspaceStrategy", () => {
  test("local maps to { type: 'root' }", () => {
    const s: WorkspaceStrategy = toWorkspaceStrategy(local())!;
    assert.deepEqual(s, { type: "root" });
  });

  test("shared maps to existing_worktree with worktreePath", () => {
    const s = toWorkspaceStrategy(shared("/some/wt")) as Extract<
      WorkspaceStrategy,
      { type: "existing_worktree" }
    >;
    assert.equal(s.type, "existing_worktree");
    assert.equal(s.worktreePath, "/some/wt");
  });

  test("isolated maps to worktree with baseRef", () => {
    const s = toWorkspaceStrategy(isolated("main")) as Extract<
      WorkspaceStrategy,
      { type: "worktree" }
    >;
    assert.equal(s.type, "worktree");
    assert.equal(s.baseRef, "main");
    assert.equal(s.branch, undefined);
    assert.equal(s.startFromOrigin, undefined);
  });

  test("isolated with opts propagates branch and startFromOrigin", () => {
    const s = toWorkspaceStrategy(
      isolated("main", { branch: "feat/z", startFromOrigin: true }),
    ) as Extract<WorkspaceStrategy, { type: "worktree" }>;
    assert.equal(s.branch, "feat/z");
    assert.equal(s.startFromOrigin, true);
  });

  test("remote returns undefined", () => {
    assert.equal(toWorkspaceStrategy(remote("env-abc")), undefined);
  });

  test("all four policy types are exhaustively handled (no compile error)", () => {
    const policies: WorkspacePolicy[] = [local(), shared("/wt"), isolated("main"), remote("env")];
    for (const p of policies) {
      const s = toWorkspaceStrategy(p);
      if (p.type === "remote") {
        assert.equal(s, undefined);
      } else {
        assert.ok(s !== undefined);
        assert.ok(typeof s.type === "string");
      }
    }
  });
});
