---
id: t3-runtime
rootstock:
  package: t3
  verified: 0.1.18
mechanism: watch
watch:
  upstream: https://github.com/pingdotgg/t3code
  tag: v{version}
  include:
    - apps/server/src/server.ts
    - apps/server/src/serverStartup.ts
    - apps/server/src/provider/builtInDrivers.ts
    - apps/server/src/provider/ProviderInstanceRegistryHydration.ts
    - apps/server/src/orchestration-v2/ThreadLaunchService.ts
    - packages/client-runtime/src/providerClients.ts
    - packages/contracts/src/settings.ts
  localTargets:
    - src/internal/ApplyPatches.ts
    - src/internal/BuiltIns.ts
    - src/internal/ProviderPatches.ts
    - src/internal/WorkspacePatches.ts
status: applied
---

## Why

Source-built T3 runtimes support excluding built-in drivers, seeding named ACP providers, overriding default root workspace launches (`isolated` and `shared`), and attaching typed server lifecycle extensions.

## Invariants

- Excluding built-in drivers removes them from server, usage, client, and persisted hydration registries without deleting saved settings (`test/internal/BuiltIns.test.ts`, `scripts/test-runtime.ts`, `scripts/test-runtime-image.ts`).
- Pinned ACP providers seed cleanly while preserving user overrides (`test/internal/ProviderPatches.test.ts`, `scripts/test-runtime-image.ts`).
- Isolated and shared workspace policies override only non-Scratch default `root` launches, keep Scratch projects in their own folder, and preserve explicit caller choices (`test/internal/WorkspacePatches.test.ts`, `test/Workspace.test.ts`).
- Server extensions start and finalize once in T3's Effect scope (`scripts/test-runtime.ts`, `packages/integration-tests/test/T3Code/RuntimeDeployment.test.ts`).

## Where to look

`src/internal/ApplyPatches.ts`, `src/internal/BuiltIns.ts`, `src/internal/ProviderPatches.ts`, `src/internal/WorkspacePatches.ts`, and `src/BuildRuntime.ts`.

## Anchors

Server and driver patch anchors applied by `node packages/t3code/scripts/check-upstream.ts <ref>` for both `isolated` and `shared` workspace configurations.

## History

- 0.1.17: verified against `pingdotgg/t3code` `v0.1.17` (`7d83e0cad9`).
- 2027-01-01: 0.1.18: added githubCopilot built-in driver (#64534), adapted extendServer for apps/server/src/serverStartup.ts (#63185) with server.ts fallback for 0.1.16-0.1.17, and watched serverStartup.ts; verified via check-upstream.ts and packages/t3code unit tests.
