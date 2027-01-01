import * as fs from "node:fs/promises";
import * as path from "node:path";

const drivers = [
  "codex",
  "claudeAgent",
  "cursor",
  "fx",
  "opencode",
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
export function validateDrivers(
  excluded: readonly BuiltIn[],
  providers: readonly { readonly id: string; readonly enabled: boolean }[],
) {
  for (const id of excluded) {
    if (!drivers.includes(id)) throw new Error(`Unknown T3 driver: ${id}`);
  }
  for (const { id } of providers) {
    if (drivers.some((driver) => driver === id && !excluded.includes(driver))) {
      throw new Error(`Exclude the built-in ${id} before replacing it`);
    }
  }
}

/** Exclude a driver from both registries, including usage probes and persisted
 * settings. Keep the settings on disk in case the product enables it again. */
export async function configureDrivers(
  root: string,
  excluded: readonly BuiltIn[],
  providers: readonly { readonly id: string; readonly enabled: boolean }[],
) {
  validateDrivers(excluded, providers);
  if (excluded.length === 0 && providers.length === 0) return;
  const ids = JSON.stringify([...new Set(excluded)].sort());
  const edit = async (file: string, edits: [string, string][]) => {
    const target = path.join(root, file);
    let source = await fs.readFile(target, "utf8");
    for (const [anchor, replacement] of edits) {
      if (source.split(anchor).length !== 2) throw new Error(`Expected one ${anchor} in ${file}`);
      source = source.replace(anchor, () => replacement);
    }
    await fs.writeFile(target, source);
  };
  // Project authorization and the composer consult this shared default set
  // before an instance has any persisted settings. Keep user overrides intact.
  const defaults = ["codex", "claudeAgent"].filter(
    (id) => !excluded.some((driver) => driver === id),
  );
  for (const { id, enabled } of providers) {
    if (enabled) defaults.push(id);
  }
  await edit("packages/contracts/src/settings.ts", [
    ['["codex", "claudeAgent"].map((instanceId)', JSON.stringify(defaults) + ".map((instanceId)"],
  ]);
  if (excluded.length === 0) return;
  const filter = `.filter(({ driverKind }) => !${ids}.includes(driverKind))`;
  await edit("apps/server/src/provider/builtInDrivers.ts", [
    ["  AcpRegistryDriver,\n];", `  AcpRegistryDriver,\n]${filter};`],
    ["  CursorDriver,\n];", `  CursorDriver,\n]${filter};`],
  ]);
  await edit("packages/client-runtime/src/providerClients.ts", [
    ["  acpRegistryClient,\n]);", `  acpRegistryClient,\n]${filter});`],
  ]);
  const merged =
    "const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };";
  await edit("apps/server/src/provider/ProviderInstanceRegistryHydration.ts", [
    [
      merged,
      `${merged}
  for (const [id, instance] of Object.entries(merged)) {
    if (${ids}.includes(instance.driver)) delete merged[id];
  }`,
    ],
  ]);
}
