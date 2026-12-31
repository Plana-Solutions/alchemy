---
id: t3-contracts
rootstock:
  package: t3
  verified: 0.1.17
mechanism: watch
watch:
  upstream: https://github.com/pingdotgg/t3code
  tag: v{version}
  dir: packages/contracts
  include:
    - package.json
    - src/**/*.ts
  exclude:
    - "**/*.test.ts"
  localTargets:
    - upstream/overlay/src/alchemy/**
    - src/internal/ProviderPatches.ts
status: applied
---

## Why

The web overlay and generated ACP provider module import types and runtime schemas from `@t3tools/contracts` without patching `packages/contracts/package.json`. Watching this package catches removed exports and contract changes before building.

## Invariants

- Every `@t3tools/*` value and type import in the patched overlay and `alchemyProviders.ts` resolves in target `package.json#exports` (`scripts/check-upstream.ts`, `scripts/build-client.ts`).

## Where to look

`upstream/overlay/src/alchemy/`, `src/internal/ProviderPatches.ts`, and `src/internal/Connection.ts`.

## Anchors

Watched files under `packages/contracts/` paired with `scripts/check-upstream.ts` export resolution.

## History

- 0.1.17: verified against `pingdotgg/t3code` `v0.1.17` (`7d83e0cad9`).
