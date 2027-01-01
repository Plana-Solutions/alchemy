import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RuntimeError } from "../Runtime.ts";

const drivers = [
  "codex",
  "claudeAgent",
  "cursor",
  "fx",
  "opencode",
  "githubCopilot",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
] as const;
export type BuiltIn = (typeof drivers)[number];

/**
 * Validate driver exclusion and provider replacement options before touching the
 * filesystem or cloning upstream source.
 */
export const validateDrivers = Effect.fnUntraced(function* (
  excluded: readonly BuiltIn[],
  providers: readonly { readonly id: string; readonly enabled: boolean }[],
) {
  for (const id of excluded) {
    if (!drivers.includes(id)) {
      return yield* new RuntimeError({ message: `Unknown T3 driver: ${id}` });
    }
  }
  for (const { id } of providers) {
    if (drivers.some((driver) => driver === id && !excluded.includes(driver))) {
      return yield* new RuntimeError({
        message: `Exclude the built-in ${id} before replacing it`,
      });
    }
  }
});

/** Exclude a driver from both registries, including usage probes and persisted
 * settings. Keep the settings on disk in case the product enables it again. */
export const configureDrivers = Effect.fn("T3Code.configureDrivers")(function* (
  root: string,
  excluded: readonly BuiltIn[],
  providers: readonly { readonly id: string; readonly enabled: boolean }[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* validateDrivers(excluded, providers);
  if (excluded.length === 0 && providers.length === 0) return;
  const ids = JSON.stringify([...new Set(excluded)].sort());
  const edit = Effect.fnUntraced(function* (
    file: string,
    edits: ReadonlyArray<readonly [string, string]>,
  ) {
    const target = path.join(root, file);
    let source = yield* fs.readFileString(target);
    for (const [anchor, replacement] of edits) {
      if (source.split(anchor).length !== 2) {
        return yield* new RuntimeError({ message: `Expected one ${anchor} in ${file}` });
      }
      source = source.replace(anchor, () => replacement);
    }
    yield* fs.writeFileString(target, source);
  });
  // Project authorization and the composer consult this shared default set
  // before an instance has any persisted settings. Keep user overrides intact.
  const defaults = ["codex", "claudeAgent"].filter(
    (id) => !excluded.some((driver) => driver === id),
  );
  for (const { id, enabled } of providers) {
    if (enabled) defaults.push(id);
  }
  yield* edit("packages/contracts/src/settings.ts", [
    ['["codex", "claudeAgent"].map((instanceId)', `${JSON.stringify(defaults)}.map((instanceId)`],
  ]);
  if (excluded.length === 0) return;
  const filter = `.filter(({ driverKind }) => !${ids}.includes(driverKind))`;
  yield* edit("apps/server/src/provider/builtInDrivers.ts", [
    ["  AcpRegistryDriver,\n];", `  AcpRegistryDriver,\n]${filter};`],
    ["  CursorDriver,\n];", `  CursorDriver,\n]${filter};`],
  ]);
  yield* edit("packages/client-runtime/src/providerClients.ts", [
    ["  acpRegistryClient,\n]);", `  acpRegistryClient,\n]${filter});`],
  ]);
  const merged =
    "const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };";
  yield* edit("apps/server/src/provider/ProviderInstanceRegistryHydration.ts", [
    [
      merged,
      `${merged}
  for (const [id, instance] of Object.entries(merged)) {
    if (${ids}.includes(instance.driver)) delete merged[id];
  }`,
    ],
  ]);
});
