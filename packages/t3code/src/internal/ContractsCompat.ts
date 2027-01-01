import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const SUBPATH_IMPORT = /from (["'])@t3tools\/contracts\/([^"']+)\1/g;

/**
 * Reads `packages/contracts/package.json` in a T3 Code checkout and returns the
 * exported subpaths when the package still exposes the legacy `"."` barrel
 * (0.1.16–0.1.17). Returns `undefined` when subpath exports are native (0.1.18+)
 * or the manifest is absent.
 */
const readLegacyBarrelExports = Effect.fnUntraced(function* (sourceRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(sourceRoot, "packages", "contracts", "package.json");
  if (!(yield* fs.exists(manifestPath))) return undefined;
  const raw = yield* fs.readFileString(manifestPath);
  const parsed = JSON.parse(raw) as { readonly exports?: Record<string, unknown> };
  const exports = parsed.exports;
  if (!exports || !Object.hasOwn(exports, ".")) return undefined;
  return exports;
});

/**
 * Rewrites `@t3tools/contracts/<subpath>` imports to `@t3tools/contracts` when
 * patching a T3 Code release (0.1.16–0.1.17) that exports only the root barrel
 * instead of per-module subpaths.
 */
export const adaptContractsImports = Effect.fnUntraced(function* (
  sourceRoot: string,
  text: string,
) {
  const exports = yield* readLegacyBarrelExports(sourceRoot);
  if (!exports) return text;
  return text.replace(SUBPATH_IMPORT, (match, quote: string, subpath: string) =>
    Object.hasOwn(exports, `./${subpath}`) ? match : `from ${quote}@t3tools/contracts${quote}`,
  );
});

/**
 * Applies {@link adaptContractsImports} to every `.ts`/`.tsx` file under `dir`.
 */
export const adaptContractsImportsInDir = Effect.fnUntraced(function* (
  sourceRoot: string,
  dir: string,
) {
  const exports = yield* readLegacyBarrelExports(sourceRoot);
  if (!exports) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const entry of yield* fs.readDirectory(dir, { recursive: true })) {
    if (!/\.(?:ts|tsx)$/.test(entry)) continue;
    const file = path.join(dir, entry);
    if ((yield* fs.stat(file)).type !== "File") continue;
    const text = yield* fs.readFileString(file);
    const next = text.replace(SUBPATH_IMPORT, (match, quote: string, subpath: string) =>
      Object.hasOwn(exports, `./${subpath}`) ? match : `from ${quote}@t3tools/contracts${quote}`,
    );
    if (next !== text) yield* fs.writeFileString(file, next);
  }
});
