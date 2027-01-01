/**
 * Tests for ProviderPatches — validates the patch anchors against the actual
 * T3 Code 0.1.17 server source and verifies the apply/reject/overlay logic.
 *
 * Filesystem tests run against a copy of the real upstream hydration file in a
 * temp directory, so they never modify `~/t3code`.
 */

import assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { after, before, describe, test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  HYDRATION_FILE,
  OVERLAY_FILE,
  ProviderError,
  hydrationEdits,
  overlaySource,
  patchProviders,
} from "../../src/internal/ProviderPatches.ts";
import { RUNTIME_VERSION } from "../../src/internal/Releases.ts";
import { acpLocalAgent, acpRegistryAgent } from "../../src/Provider.ts";

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const upstreamCheckout = process.env.T3_SOURCE ?? nodePath.join(os.homedir(), "t3code");
const hasUpstreamCheckout = fsSync.existsSync(nodePath.join(upstreamCheckout, ".git"));

const FALLBACK_HYDRATION_SOURCE = `import { ProviderInstanceId, type ProviderInstanceConfigMap } from "@t3tools/contracts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "./builtInDrivers.ts";

export function deriveProviderInstanceConfigMap(merged: Record<string, any>): ProviderInstanceConfigMap {
  for (const driver of BUILT_IN_DRIVERS) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) continue;
    merged[instanceId] = { driver: driver.driverKind };
  }
  return merged as ProviderInstanceConfigMap;
}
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

/** Write the upstream hydration file into a fresh fake tree under `dir`. */
const makeTree = Effect.fn(function* (dir: string, overrides: Record<string, string> = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, HYDRATION_FILE);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(
    file,
    overrides[HYDRATION_FILE] ??
      (hasUpstreamCheckout ? yield* showUpstream(HYDRATION_FILE) : FALLBACK_HYDRATION_SOURCE),
  );
});

const hydrationPath = (path: Path.Path, root: string) => path.join(root, HYDRATION_FILE);
const overlayPath = (path: Path.Path, root: string) => path.join(root, OVERLAY_FILE);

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

describe("hydration patch anchors exist in T3 upstream", { skip: !hasUpstreamCheckout }, () => {
  let hydrationText: string;
  before(async () => {
    hydrationText = await run(showUpstream(HYDRATION_FILE));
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
  before(() =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        tmpDir = yield* fs.makeTempDirectory({ prefix: "t3code-provider-test-" });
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

  test("writes the overlay and folds it into the hydration map", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "register");
        yield* makeTree(root);

        yield* Effect.promise(() => patchProviders(root, [nanocodeRegistry]));

        const overlay = yield* fs.readFileString(overlayPath(path, root));
        assert.ok(overlay.includes('[ProviderInstanceId.make("nanocode")]'));
        assert.ok(
          overlay.includes(
            'config: {"source":"registry","agentId":"nanocode","distribution":"auto"}',
          ),
        );

        const hydration = yield* fs.readFileString(hydrationPath(path, root));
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
      }),
    ));

  test("is idempotent — a second run leaves both files byte-identical", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "idempotent");
        yield* makeTree(root);

        yield* Effect.promise(() => patchProviders(root, [nanocodeRegistry]));
        const overlay1 = yield* fs.readFileString(overlayPath(path, root));
        const hydration1 = yield* fs.readFileString(hydrationPath(path, root));

        yield* Effect.promise(() => patchProviders(root, [nanocodeRegistry]));
        assert.equal(yield* fs.readFileString(overlayPath(path, root)), overlay1);
        assert.equal(yield* fs.readFileString(hydrationPath(path, root)), hydration1);
        // The import was inserted once, not twice.
        assert.equal(hydration1.split('from "./alchemyProviders.ts";').length - 1, 1);
      }),
    ));

  test("replacement — rebuilding with changed options rewrites only the overlay", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "replace");
        yield* makeTree(root);

        yield* Effect.promise(() => patchProviders(root, [nanocodeRegistry]));
        const hydrationAfterFirst = yield* fs.readFileString(hydrationPath(path, root));

        yield* Effect.promise(() => patchProviders(root, [nanocodeLocal]));
        const overlay = yield* fs.readFileString(overlayPath(path, root));
        assert.ok(
          overlay.includes(
            'config: {"source":"local","commandPath":"nanocode","commandArgs":["acp"]}',
          ),
        );
        assert.ok(!overlay.includes('"source":"registry"'));
        // Hydration is a static edit; replacement does not touch it again.
        assert.equal(yield* fs.readFileString(hydrationPath(path, root)), hydrationAfterFirst);
      }),
    ));

  test("removal — rebuilding without an agent drops it from the overlay", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "remove");
        yield* makeTree(root);

        yield* Effect.promise(() =>
          patchProviders(root, [
            nanocodeRegistry,
            acpRegistryAgent({ id: "devin", agentId: "devin" }),
          ]),
        );
        let overlay = yield* fs.readFileString(overlayPath(path, root));
        assert.ok(overlay.includes('ProviderInstanceId.make("devin")'));

        yield* Effect.promise(() => patchProviders(root, [nanocodeRegistry]));
        overlay = yield* fs.readFileString(overlayPath(path, root));
        assert.ok(overlay.includes('ProviderInstanceId.make("nanocode")'));
        assert.ok(!overlay.includes('ProviderInstanceId.make("devin")'));
      }),
    ));

  test("empty list is a no-op — no overlay, hydration untouched", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "empty");
        yield* makeTree(root);
        const before = yield* fs.readFileString(hydrationPath(path, root));

        yield* Effect.promise(() => patchProviders(root, []));

        assert.equal(yield* fs.exists(overlayPath(path, root)), false);
        assert.equal(yield* fs.readFileString(hydrationPath(path, root)), before);
      }),
    ));

  // -------------------------------------------------------------------------
  // Rejections
  // -------------------------------------------------------------------------

  test("rejects an invalid instance id", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-id");
        yield* makeTree(root);
        yield* Effect.promise(() =>
          assert.rejects(
            () => patchProviders(root, [acpRegistryAgent({ id: "9bad", agentId: "nanocode" })]),
            (err: Error) =>
              err instanceof ProviderError && err.message.includes("must start with a letter"),
          ),
        );
        // Nothing was written before validation failed.
        assert.equal(yield* fs.exists(overlayPath(path, root)), false);
      }),
    ));

  test("rejects an ACP agentId that is not registry-shaped", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-agent");
        yield* makeTree(root);
        yield* Effect.promise(() =>
          assert.rejects(
            () =>
              patchProviders(root, [acpRegistryAgent({ id: "nanocode", agentId: "Nano Code" })]),
            (err: Error) =>
              err instanceof ProviderError && err.message.includes("invalid ACP Registry agentId"),
          ),
        );
      }),
    ));

  test("rejects an empty local command", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-command");
        yield* makeTree(root);
        yield* Effect.promise(() =>
          assert.rejects(
            () => patchProviders(root, [acpLocalAgent({ id: "nanocode", command: "   " })]),
            (err: Error) =>
              err instanceof ProviderError && err.message.includes("non-empty local command"),
          ),
        );
      }),
    ));

  test("rejects duplicate ids", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "dup");
        yield* makeTree(root);
        yield* Effect.promise(() =>
          assert.rejects(
            () => patchProviders(root, [nanocodeRegistry, nanocodeLocal]),
            (err: Error) =>
              err instanceof ProviderError && err.message.includes("registered twice"),
          ),
        );
      }),
    ));

  test("rejects a checkout whose anchor is missing (wrong version)", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "bad-anchor");
        yield* makeTree(root, { [HYDRATION_FILE]: "// stub — anchors are gone\n" });
        yield* Effect.promise(() =>
          assert.rejects(
            () => patchProviders(root, [nanocodeRegistry]),
            (err: Error) => err instanceof ProviderError && err.message.includes("0 times"),
          ),
        );
      }),
    ));

  test("rejects a root that is not a T3 Code source checkout", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(tmpDir, "not-a-checkout");
        yield* fs.makeDirectory(root, { recursive: true });
        yield* Effect.promise(() =>
          assert.rejects(
            () => patchProviders(root, [nanocodeRegistry]),
            (err: Error) => err instanceof ProviderError && err.message.includes("source checkout"),
          ),
        );
      }),
    ));
});
