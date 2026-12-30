---
name: extend-t3-sdk
description: Extend @alchemy.run/t3code in packages/t3code/ with a generic capability, extension point, or upstream patch.
metadata:
  install: repo
  repos: Plana-Solutions/alchemy
---

# Extend `@alchemy.run/t3code`

Add one generic capability to `packages/t3code/`. Omitting the option must preserve stock T3. Never touch consumer apps or put product names in the SDK (turn product-specific direct requests into a generic capability first).

Read root `AGENTS.md`, `packages/t3code/CONTRIBUTING.md`, `packages/t3code/node_modules/effect/AGENTS.md`, and upstream T3 at every supported version (`package.json`, `src/internal/Releases.ts`).

Expose upstream T3 first, extend an SDK seam second, patch last (per `CONTRIBUTING.md` "Change a patch", anchoring on imports or symbols, never copy or formatting). Before bypassing a T3 safeguard, check code, tests, and history for why it exists: keep an equivalent guarantee, make divergence opt-in if the assumption changed, or stop and surface the tradeoff instead of guessing.

Never invent a new patch style. Wire all patch transforms through `src/internal/ApplyPatches.ts` (`applyAllPatches`, `extendServer`), which both `BuildRuntime.ts` and `scripts/check-upstream.ts` run. Use `ClientPatches.ts` and `upstream/overlay/` for web files, and `ServerPatch` in `src/internal/WorkspacePatches.ts` for server files. Add or update a `.grafts/<id>/graft.md` watch record for every upstream file or contract directory you depend on (`check-upstream.ts` fails on unwatched patched files and catches overlay import, contract-export, and case-mismatch breaks). `scripts/patch-record.ts` (`PATCHES.md`) still records web client patches only, so extend it if you need server/runtime patch docs. Put a concrete removal condition in every patch's `why`, keep anchors valid for every version it applies to (adapted per release if needed), read versions from `Releases.ts` without adding new hardcoded T3 versions, and retire touched patches superseded across all supported versions without breaking the public API.

Run the applicable checks in `AGENTS.md`, `CONTRIBUTING.md`, and `scripts/` for the touched surface (`packages/t3code/tsconfig.json` covers `src/` only, so typecheck `scripts/` explicitly if edited). Anchor checks only prove a patch applies, not that it works. Prove stock (unset), enabled, and reverted behavior end-to-end through public exports using a neutral fixture.
