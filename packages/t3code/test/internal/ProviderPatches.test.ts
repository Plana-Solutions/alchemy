/**
 * Tests for ProviderPatches — validates the patch anchors against the actual
 * T3 Code 0.1.17 server source and verifies the apply/reject/overlay logic.
 *
 * Filesystem tests run against a copy of the real upstream hydration file in a
 * temp directory, so they never modify `~/t3code`.
 */

import assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  HYDRATION_FILE,
  OVERLAY_FILE,
  ProviderError,
  hydrationEdits,
  overlaySource,
  patchProviders,
} from "../../src/internal/ProviderPatches.ts";
import { acpLocalAgent, acpRegistryAgent } from "../../src/Provider.ts";

/** Read a file from the T3 0.1.17 git tag without checking it out. */
function showUpstream(relPath: string): string {
  return cp
    .execFileSync(
      "git",
      [
        "-C",
        process.env.T3_SOURCE ?? path.join(os.homedir(), "t3code"),
        "show",
        `v0.1.17:${relPath}`,
      ],
      { encoding: "utf8" },
    )
    .toString();
}

/** Write the real upstream hydration file into a fresh fake tree under `dir`. */
async function makeTree(dir: string, overrides: Record<string, string> = {}): Promise<void> {
  const file = path.join(dir, HYDRATION_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, overrides[HYDRATION_FILE] ?? showUpstream(HYDRATION_FILE), "utf8");
}

const hydrationPath = (root: string) => path.join(root, HYDRATION_FILE);
const overlayPath = (root: string) => path.join(root, OVERLAY_FILE);

const nanocodeRegistry = acpRegistryAgent({
  id: "nanocode",
  agentId: "nanocode",
  name: "Nanocode",
});
const nanocodeLocal = acpLocalAgent({
  id: "nanocode",
  name: "Nanocode",
  command: "nanocode",
  args: ["acp"],
});

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

describe("builders", () => {
  test("acpRegistryAgent: defaults and config shape", () => {
    assert.deepEqual(nanocodeRegistry, {
      id: "nanocode",
      displayName: "Nanocode",
      accentColor: undefined,
      enabled: true,
      config: { source: "registry", agentId: "nanocode", distribution: "auto" },
    });
  });

  test("acpRegistryAgent: distribution, commandPath, authMethodId, accentColor flow through", () => {
    const spec = acpRegistryAgent({
      id: "devin",
      agentId: "devin",
      distribution: "npx",
      commandPath: "/opt/devin",
      authMethodId: "api-key",
      accentColor: "#9046FF",
      enabled: false,
    });
    assert.equal(spec.enabled, false);
    assert.equal(spec.accentColor, "#9046FF");
    assert.deepEqual(spec.config, {
      source: "registry",
      agentId: "devin",
      distribution: "npx",
      commandPath: "/opt/devin",
      authMethodId: "api-key",
    });
  });

  test("acpLocalAgent: config shape and default empty args", () => {
    assert.deepEqual(acpLocalAgent({ id: "nc", command: "nanocode" }), {
      id: "nc",
      displayName: undefined,
      accentColor: undefined,
      enabled: true,
      config: { source: "local", commandPath: "nanocode", commandArgs: [] },
    });
    assert.deepEqual(nanocodeLocal.config, {
      source: "local",
      commandPath: "nanocode",
      commandArgs: ["acp"],
    });
  });

  test("builders trim whitespace", () => {
    const spec = acpRegistryAgent({
      id: "  nanocode  ",
      agentId: "  nanocode  ",
      name: "  Nanocode  ",
    });
    assert.equal(spec.id, "nanocode");
    assert.equal(spec.displayName, "Nanocode");
    assert.equal(spec.config.source === "registry" && spec.config.agentId, "nanocode");
  });
});

// ---------------------------------------------------------------------------
// overlaySource template
// ---------------------------------------------------------------------------

describe("overlaySource", () => {
  test("renders a typed ProviderInstanceConfigMap of pinned acpRegistry instances", () => {
    const text = overlaySource([nanocodeRegistry]);
    assert.ok(text.includes("import {\n  ProviderDriverKind,\n  ProviderInstanceId,"));
    assert.ok(text.includes('const ACP_REGISTRY = ProviderDriverKind.make("acpRegistry");'));
    assert.ok(
      text.includes("export const alchemyProviderInstances = (): ProviderInstanceConfigMap =>"),
    );
    assert.ok(text.includes('[ProviderInstanceId.make("nanocode")]: {'));
    assert.ok(text.includes("driver: ACP_REGISTRY,"));
    assert.ok(text.includes('displayName: "Nanocode",'));
    assert.ok(text.includes("enabled: true,"));
    assert.ok(
      text.includes('config: {"source":"registry","agentId":"nanocode","distribution":"auto"},'),
    );
    assert.ok(text.includes("} satisfies ProviderInstanceConfig,"));
  });

  test("omits displayName and accentColor when absent", () => {
    const text = overlaySource([acpLocalAgent({ id: "nc", command: "nanocode" })]);
    assert.ok(!text.includes("displayName"));
    assert.ok(!text.includes("accentColor"));
    assert.ok(
      text.includes('config: {"source":"local","commandPath":"nanocode","commandArgs":[]},'),
    );
  });
});

// ---------------------------------------------------------------------------
// Anchor existence against real upstream
// ---------------------------------------------------------------------------

describe("hydration patch anchors exist in T3 0.1.17 upstream", () => {
  let hydrationText: string;
  before(() => {
    hydrationText = showUpstream(HYDRATION_FILE);
  });

  test("every anchor appears exactly once", () => {
    for (const edit of hydrationEdits) {
      const count = hydrationText.split(edit.find).length - 1;
      assert.equal(count, 1, `anchor appeared ${count} times:\n${edit.find}`);
    }
  });

  test("the inserted loop casts to the already-imported ProviderInstanceId", () => {
    assert.ok(hydrationText.includes("ProviderInstanceId,"), "ProviderInstanceId must be imported");
    const loopEdit = hydrationEdits.find((e) => e.added.includes("alchemyProviderInstances()"));
    assert.ok(loopEdit?.added.includes("as ProviderInstanceId"));
  });
});

// ---------------------------------------------------------------------------
// patchProviders — filesystem integration
// ---------------------------------------------------------------------------

describe("patchProviders", () => {
  let tmpDir: string;
  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3code-provider-test-"));
  });
  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("writes the overlay and folds it into the hydration map", async () => {
    const root = path.join(tmpDir, "register");
    await makeTree(root);

    await patchProviders(root, [nanocodeRegistry]);

    const overlay = await fs.readFile(overlayPath(root), "utf8");
    assert.ok(overlay.includes('[ProviderInstanceId.make("nanocode")]'));
    assert.ok(
      overlay.includes('config: {"source":"registry","agentId":"nanocode","distribution":"auto"}'),
    );

    const hydration = await fs.readFile(hydrationPath(root), "utf8");
    assert.ok(
      hydration.includes('import { alchemyProviderInstances } from "./alchemyProviders.ts";'),
    );
    assert.ok(
      hydration.includes("for (const [alchemyInstanceId, alchemyInstance] of Object.entries("),
    );
    assert.ok(
      hydration.includes("merged[alchemyInstanceId as ProviderInstanceId] = alchemyInstance;"),
    );
    // The original built-in loop is preserved, and the anchor stays unique.
    assert.equal(
      hydration.split("merged[instanceId] = { driver: driver.driverKind };").length - 1,
      1,
    );
  });

  test("is idempotent — a second run leaves both files byte-identical", async () => {
    const root = path.join(tmpDir, "idempotent");
    await makeTree(root);

    await patchProviders(root, [nanocodeRegistry]);
    const overlay1 = await fs.readFile(overlayPath(root), "utf8");
    const hydration1 = await fs.readFile(hydrationPath(root), "utf8");

    await patchProviders(root, [nanocodeRegistry]);
    assert.equal(await fs.readFile(overlayPath(root), "utf8"), overlay1);
    assert.equal(await fs.readFile(hydrationPath(root), "utf8"), hydration1);
    // The import was inserted once, not twice.
    assert.equal(hydration1.split('from "./alchemyProviders.ts";').length - 1, 1);
  });

  test("replacement — rebuilding with changed options rewrites only the overlay", async () => {
    const root = path.join(tmpDir, "replace");
    await makeTree(root);

    await patchProviders(root, [nanocodeRegistry]);
    const hydrationAfterFirst = await fs.readFile(hydrationPath(root), "utf8");

    await patchProviders(root, [nanocodeLocal]);
    const overlay = await fs.readFile(overlayPath(root), "utf8");
    assert.ok(
      overlay.includes('config: {"source":"local","commandPath":"nanocode","commandArgs":["acp"]}'),
    );
    assert.ok(!overlay.includes('"source":"registry"'));
    // Hydration is a static edit; replacement does not touch it again.
    assert.equal(await fs.readFile(hydrationPath(root), "utf8"), hydrationAfterFirst);
  });

  test("removal — rebuilding without an agent drops it from the overlay", async () => {
    const root = path.join(tmpDir, "remove");
    await makeTree(root);

    await patchProviders(root, [
      nanocodeRegistry,
      acpRegistryAgent({ id: "devin", agentId: "devin" }),
    ]);
    let overlay = await fs.readFile(overlayPath(root), "utf8");
    assert.ok(overlay.includes('ProviderInstanceId.make("devin")'));

    await patchProviders(root, [nanocodeRegistry]);
    overlay = await fs.readFile(overlayPath(root), "utf8");
    assert.ok(overlay.includes('ProviderInstanceId.make("nanocode")'));
    assert.ok(!overlay.includes('ProviderInstanceId.make("devin")'));
  });

  test("empty list is a no-op — no overlay, hydration untouched", async () => {
    const root = path.join(tmpDir, "empty");
    await makeTree(root);
    const before = await fs.readFile(hydrationPath(root), "utf8");

    await patchProviders(root, []);

    await assert.rejects(() => fs.readFile(overlayPath(root), "utf8"));
    assert.equal(await fs.readFile(hydrationPath(root), "utf8"), before);
  });

  // -------------------------------------------------------------------------
  // Rejections
  // -------------------------------------------------------------------------

  test("rejects an invalid instance id", async () => {
    const root = path.join(tmpDir, "bad-id");
    await makeTree(root);
    await assert.rejects(
      () => patchProviders(root, [acpRegistryAgent({ id: "9bad", agentId: "nanocode" })]),
      (err: Error) =>
        err instanceof ProviderError && err.message.includes("must start with a letter"),
    );
    // Nothing was written before validation failed.
    await assert.rejects(() => fs.readFile(overlayPath(root), "utf8"));
  });

  test("rejects an ACP agentId that is not registry-shaped", async () => {
    const root = path.join(tmpDir, "bad-agent");
    await makeTree(root);
    await assert.rejects(
      () => patchProviders(root, [acpRegistryAgent({ id: "nanocode", agentId: "Nano Code" })]),
      (err: Error) =>
        err instanceof ProviderError && err.message.includes("invalid ACP Registry agentId"),
    );
  });

  test("rejects an empty local command", async () => {
    const root = path.join(tmpDir, "bad-command");
    await makeTree(root);
    await assert.rejects(
      () => patchProviders(root, [acpLocalAgent({ id: "nanocode", command: "   " })]),
      (err: Error) =>
        err instanceof ProviderError && err.message.includes("non-empty local command"),
    );
  });

  test("rejects duplicate ids", async () => {
    const root = path.join(tmpDir, "dup");
    await makeTree(root);
    await assert.rejects(
      () => patchProviders(root, [nanocodeRegistry, nanocodeLocal]),
      (err: Error) => err instanceof ProviderError && err.message.includes("registered twice"),
    );
  });

  test("rejects a checkout whose anchor is missing (wrong version)", async () => {
    const root = path.join(tmpDir, "bad-anchor");
    await makeTree(root, { [HYDRATION_FILE]: "// stub — anchors are gone\n" });
    await assert.rejects(
      () => patchProviders(root, [nanocodeRegistry]),
      (err: Error) => err instanceof ProviderError && err.message.includes("0 times"),
    );
  });

  test("rejects a root that is not a T3 Code source checkout", async () => {
    const root = path.join(tmpDir, "not-a-checkout");
    await fs.mkdir(root, { recursive: true });
    await assert.rejects(
      () => patchProviders(root, [nanocodeRegistry]),
      (err: Error) => err instanceof ProviderError && err.message.includes("source checkout"),
    );
  });
});
