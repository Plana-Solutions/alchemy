/**
 * Tests for WorkspacePatches — validates patch anchors against the actual
 * T3 Code 0.1.18 server source and verifies the apply/reject logic.
 *
 * Tests that touch the filesystem use a copy of the upstream source in a temp
 * directory so they never modify `~/t3code`.
 */

import assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test, before, after } from "node:test";
import { patchWorkspaces, serverPatchesFor } from "../../src/internal/WorkspacePatches.ts";
import { isolated, local, remote, shared } from "../../src/Workspace.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read a file from the T3 0.1.18 git tag without checking it out. */
function showUpstream(relPath: string): string {
  return cp
    .execFileSync(
      "git",
      [
        "-C",
        process.env.T3_SOURCE ?? path.join(os.homedir(), "t3code"),
        "show",
        `v0.1.18:${relPath}`,
      ],
      { encoding: "utf8" },
    )
    .toString();
}

/** Build a minimal fake T3 source tree under `dir` with only the server file. */
async function makeServerTree(dir: string, overrides: Record<string, string> = {}): Promise<void> {
  const serverSrc = path.join(dir, "apps", "server", "src", "orchestration-v2");
  await fs.mkdir(serverSrc, { recursive: true });
  const launchPath = path.join(serverSrc, "ThreadLaunchService.ts");
  const original =
    overrides["ThreadLaunchService.ts"] ??
    showUpstream("apps/server/src/orchestration-v2/ThreadLaunchService.ts");
  await fs.writeFile(launchPath, original, "utf8");
}

// ---------------------------------------------------------------------------
// Anchor-existence tests (against real upstream)
// ---------------------------------------------------------------------------

describe("server patch anchors exist in T3 0.1.18 upstream", () => {
  let launchServiceText: string;

  before(() => {
    launchServiceText = showUpstream("apps/server/src/orchestration-v2/ThreadLaunchService.ts");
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
});

// ---------------------------------------------------------------------------
// patchWorkspaces integration tests (temp filesystem)
// ---------------------------------------------------------------------------

describe("patchWorkspaces", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3code-workspace-test-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function launchPath(root: string): string {
    return path.join(root, "apps", "server", "src", "orchestration-v2", "ThreadLaunchService.ts");
  }

  test("isolated: patches ThreadLaunchService to inject worktree strategy", async () => {
    const root = path.join(tmpDir, "isolated-test");
    await makeServerTree(root);

    await patchWorkspaces(root, isolated("main"));

    const patched = await fs.readFile(launchPath(root), "utf8");
    assert.ok(patched.includes('"worktree"'), "should inject worktree type");
    assert.ok(patched.includes('"main"'), "should embed the baseRef");
    assert.ok(patched.includes("policyApplied"), "should introduce policyApplied");
    assert.ok(
      patched.includes('request.workspaceStrategy.type === "root"'),
      "should preserve explicit non-root choices",
    );
  });

  test("isolated with extra opts: branch and startFromOrigin are embedded", async () => {
    const root = path.join(tmpDir, "isolated-opts-test");
    await makeServerTree(root);

    await patchWorkspaces(root, isolated("main", { branch: "feat/x", startFromOrigin: true }));

    const patched = await fs.readFile(launchPath(root), "utf8");
    assert.ok(patched.includes('"feat/x"'), "should embed branch");
    assert.ok(patched.includes('"startFromOrigin":true'), "should embed startFromOrigin");
  });

  test("shared: patches ThreadLaunchService to inject existing_worktree strategy", async () => {
    const root = path.join(tmpDir, "shared-test");
    await makeServerTree(root);

    await patchWorkspaces(root, shared("/some/wt"));

    const patched = await fs.readFile(launchPath(root), "utf8");
    assert.ok(patched.includes('"existing_worktree"'), "should inject existing_worktree type");
    assert.ok(patched.includes('"/some/wt"'), "should embed the path");
    assert.ok(patched.includes("policyApplied"), "should introduce policyApplied");
  });

  test("local: no-op — file is unchanged", async () => {
    const root = path.join(tmpDir, "local-test");
    await makeServerTree(root);

    const before = await fs.readFile(launchPath(root), "utf8");
    await patchWorkspaces(root, local());
    const after = await fs.readFile(launchPath(root), "utf8");

    assert.equal(after, before, "local policy should not modify the file");
  });

  test("remote: no-op — file is unchanged", async () => {
    const root = path.join(tmpDir, "remote-test");
    await makeServerTree(root);

    const before = await fs.readFile(launchPath(root), "utf8");
    await patchWorkspaces(root, remote("env-1"));
    const after = await fs.readFile(launchPath(root), "utf8");

    assert.equal(after, before, "remote policy should not modify the file");
  });

  test("throws when anchor is missing (wrong version)", async () => {
    const root = path.join(tmpDir, "bad-anchor-test");
    await makeServerTree(root, {
      "ThreadLaunchService.ts": "// stub — anchor is gone\n",
    });

    await assert.rejects(
      () => patchWorkspaces(root, isolated("main")),
      (err: Error) => {
        assert.ok(err.message.includes("workspace-policy-isolated"), "error names the patch id");
        assert.ok(err.message.includes("0 times"), "error reports the count");
        return true;
      },
    );
  });

  test("throws for shared when anchor is missing", async () => {
    const root = path.join(tmpDir, "bad-anchor-shared-test");
    await makeServerTree(root, { "ThreadLaunchService.ts": "// stub\n" });

    await assert.rejects(
      () => patchWorkspaces(root, shared("/wt")),
      (err: Error) => {
        assert.ok(err.message.includes("workspace-policy-shared"), "error names the patch id");
        return true;
      },
    );
  });
});
