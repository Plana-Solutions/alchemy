import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { configureDrivers, validateDrivers } from "../../src/internal/BuiltIns.ts";

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const SETTINGS_FIXTURE = `export const defaults = ["codex", "claudeAgent"].map((instanceId) => ({ instanceId }));\n`;
const BUILT_IN_DRIVERS_FIXTURE = `export const BUILT_IN_DRIVERS = [
  CodexDriver,
  AcpRegistryDriver,
];
export const USAGE_DRIVERS = [
  CodexDriver,
  CursorDriver,
];
`;
const PROVIDER_CLIENTS_FIXTURE = `export const PROVIDER_CLIENTS = Object.freeze([
  codexClient,
  acpRegistryClient,
]);
`;
const HYDRATION_FIXTURE = `export function derive(settings: any) {
  const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };
  return merged;
}
`;

const makeFixtureTree = Effect.fn(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: ReadonlyArray<readonly [string, string]> = [
    ["packages/contracts/src/settings.ts", SETTINGS_FIXTURE],
    ["apps/server/src/provider/builtInDrivers.ts", BUILT_IN_DRIVERS_FIXTURE],
    ["packages/client-runtime/src/providerClients.ts", PROVIDER_CLIENTS_FIXTURE],
    ["apps/server/src/provider/ProviderInstanceRegistryHydration.ts", HYDRATION_FIXTURE],
  ];
  for (const [rel, content] of files) {
    const target = path.join(root, rel);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  }
});

describe("validateDrivers", () => {
  test("rejects an unknown built-in driver id", () =>
    run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(validateDrivers(["notADriver" as never], []));
        assert.match(error.message, /Unknown T3 driver: notADriver/);
      }),
    ));

  test("rejects replacing a built-in driver without excluding it first", () =>
    run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(validateDrivers([], [{ id: "codex", enabled: true }]));
        assert.match(error.message, /Exclude the built-in codex before replacing it/);
      }),
    ));

  test("allows replacing a built-in driver when it is excluded", () =>
    run(validateDrivers(["codex"], [{ id: "codex", enabled: true }])));
});

describe("configureDrivers", () => {
  test("excludes built-in drivers from registries and persisted hydration while adding enabled providers to defaults", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-builtins-" });
          yield* makeFixtureTree(root);

          yield* configureDrivers(
            root,
            ["codex", "cursor"],
            [
              { id: "studio", enabled: true },
              { id: "disabledAgent", enabled: false },
            ],
          );

          const settings = yield* fs.readFileString(
            path.join(root, "packages/contracts/src/settings.ts"),
          );
          assert.ok(settings.includes('["claudeAgent","studio"].map((instanceId)'));
          assert.ok(!settings.includes("disabledAgent"));

          const serverDrivers = yield* fs.readFileString(
            path.join(root, "apps/server/src/provider/builtInDrivers.ts"),
          );
          assert.equal(
            serverDrivers.split(
              '.filter(({ driverKind }) => !["codex","cursor"].includes(driverKind))',
            ).length - 1,
            2,
          );

          const clientDrivers = yield* fs.readFileString(
            path.join(root, "packages/client-runtime/src/providerClients.ts"),
          );
          assert.ok(
            clientDrivers.includes(
              '.filter(({ driverKind }) => !["codex","cursor"].includes(driverKind))',
            ),
          );

          const hydration = yield* fs.readFileString(
            path.join(root, "apps/server/src/provider/ProviderInstanceRegistryHydration.ts"),
          );
          assert.ok(
            hydration.includes(
              'if (["codex","cursor"].includes(instance.driver)) delete merged[id];',
            ),
          );
        }),
      ),
    ));

  test("only updates defaults when providers are added without exclusions", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-builtins-add-" });
          yield* makeFixtureTree(root);

          yield* configureDrivers(root, [], [{ id: "studio", enabled: true }]);

          const settings = yield* fs.readFileString(
            path.join(root, "packages/contracts/src/settings.ts"),
          );
          assert.ok(settings.includes('["codex","claudeAgent","studio"].map((instanceId)'));
          const serverDrivers = yield* fs.readFileString(
            path.join(root, "apps/server/src/provider/builtInDrivers.ts"),
          );
          assert.equal(serverDrivers, BUILT_IN_DRIVERS_FIXTURE);
        }),
      ),
    ));
});
