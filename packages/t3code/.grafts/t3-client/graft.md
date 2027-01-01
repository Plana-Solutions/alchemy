---
id: t3-client
rootstock:
  package: t3
  verified: 0.1.17
mechanism: watch
watch:
  upstream: https://github.com/pingdotgg/t3code
  tag: v{version}
  dir: apps/web/src
  include:
    - bootstrap.ts
    - branding.ts
    - main.tsx
    - lib/bootError.ts
    - state/server.ts
    - components/CommandPalette.tsx
    - components/Sidebar.tsx
    - components/T3Wordmark.tsx
    - components/chat/ChatHeader.tsx
    - components/chat/RightPanelSurfaceContent.tsx
    - components/settings/SettingsPanels.tsx
    - components/settings/SettingsScopeSentence.tsx
    - components/settings/SettingsSidebarNav.tsx
    - components/settings/settingsSearch.ts
    - components/sidebar/SidebarChrome.tsx
    - components/ui/standalone-page.tsx
  localTargets:
    - src/internal/ClientPatches.ts
    - upstream/overlay/**
status: applied
---

## Why

`@alchemy.run/t3code` injects product branding, navigation slots, settings pages, command palette actions, chat header/panel slots, and theme preservation into T3 Code's web client without maintaining a permanent fork.

## Invariants

- Uncustomized apps match official T3 Code file-for-file and pixel-for-pixel (`packages/integration-tests/test/T3Code/Products.spec.ts`).
- Branded products load their UI bundle, render custom slots/commands/settings/themes, and survive upgrades without consumer source changes (`Products.spec.ts`, `Chat.spec.ts`, `Theme.spec.ts`, `Desktop.spec.ts`).
- All web client edits apply with exact single-hit anchors and build cleanly (`scripts/check-upstream.ts`, `scripts/build-client.ts`).

## Where to look

`src/internal/ClientPatches.ts`, `src/internal/PatchClient.ts`, `upstream/overlay/`, and `PATCHES.md`.

## Anchors

Exact text anchors in `src/internal/ClientPatches.ts`, checked against target releases by `node packages/t3code/scripts/check-upstream.ts <ref>`.

## History

- 0.1.17: verified against `pingdotgg/t3code` `v0.1.17` (`7d83e0cad9`).
