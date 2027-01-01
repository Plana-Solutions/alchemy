<!-- Written by scripts/patch-record.ts. Edit src/internal/ClientPatches.ts or upstream/record.ts instead. -->

# Changes to T3 Code

Every change this package makes to T3 Code's source.

- **Official server (default):** The server is the official release. An app without a `brand` runs the official web client too; a branded app applies the web client edits and overlay under `apps/web/src` below.
- **Custom runtime (`buildRuntime`, 0.1.18 linux-x64):** Applies the web client changes plus optional server, driver, provider, and workspace patches listed under [Custom runtime edits](#custom-runtime-edits).

| T3 Code | Built from | Files in the package |
| --- | --- | --- |
| 0.1.16 | [`64fe9a63cd`](https://github.com/pingdotgg/t3code/tree/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff) | 203 |
| 0.1.17 | [`7d83e0cad9`](https://github.com/pingdotgg/t3code/tree/7d83e0cad934e53da313b1e4e410695d9706669d) | 201 |
| 0.1.18 | [`54edf6af83`](https://github.com/pingdotgg/t3code/tree/54edf6af83e72fefa86c2977afdd762b9075101c) | 210 |

Most of those files hold the official code. Our edits move shared modules to other chunks, which changes the minified names a file imports and nothing else. One is T3 Code's `third-party-licenses.json`, unchanged: the licences of the code in the others.

A product's name replaces "T3 Code" in the client's text when the app starts. 21 messages keep it, because they are about T3 Code itself: the usage data it collects, its phone and desktop apps, and its team. T3 Code's icon stays where the settings show its GitHub app.

## Web client edits

### load-ui

Load the product's UI module before T3's modules evaluate: they read the brand and the settings tables once. Remove when T3 Code exposes a pre-boot plugin or UI module hook.

`bootstrap.ts`

```diff
+import { loadAlchemyHost } from "./alchemy/runtime";
 import { showBootError } from "./lib/bootError";
```

```diff
-export const boot = import("./main")
+export const boot = loadAlchemyHost()
+  .then(() => import("./main"))
```

### boot-report

The page of an app that fails to start asks for a report to the T3 team, which can't help with a modified build. Remove when T3 Code hides upstream bug-report links for branded derivatives.

`lib/bootError.ts`

```diff
+import { alchemy } from "../alchemy/runtime";
 import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts
```

```diff
-    element("div", {}, [
-      element("p", {
-        textContent:
-          "Run this on
+    ...(alchemy.app ? [] : [element("div", {}, [
+      element("p", {
+        textContent:
+          "Run this on
```

```diff
       element("div", { id: "boot-error-command" }, [command, copyCommand]),
     ])
+])
```

```diff
-link(issue.href, "File a bug report on GitHub"),
+...(alchemy.app ? [] : [link(issue.href, "File a bug report on GitHub")]),
```

### connect-host

Give the product's UI T3's projects, threads, connection and actions once the router exists. Remove when T3 Code exposes a public host/router bridge for web extensions.

`main.tsx`

```diff
+import { connectAlchemyHost } from "./alchemy/host";
 import { AppRoot } from "./AppRoot";
```

```diff
 const router = startAppServices();
+connectAlchemyHost(router);
```

### brand-name

Every name T3 shows derives from the branding its desktop shell can inject. The web has no such hook. Remove when T3 Code reads web app branding from server/runtime configuration.

`branding.ts`

```diff
+import { alchemy } from "./alchemy/runtime";
 import type { DesktopAppBranding } from "@t3tools/contracts
```

```diff
-function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
+function readInjectedDesktopAppBranding(): DesktopAppBranding | typeof alchemy.branding {
```

```diff
-return window.desktopBridge?.getAppBranding() ?? null;
+return alchemy.branding ?? window.desktopBridge?.getAppBranding() ?? null;
```

### brand-mark

T3 Code's trademark policy has derivatives replace the wordmark and say they are unofficial. Remove when T3 Code supports custom wordmarks and derivative notices natively.

`components/T3Wordmark.tsx`

```diff
+import { AlchemyIcon } from "../alchemy/brand";
+import { alchemy } from "../alchemy/runtime";
 import type { SVGProps } from "react";
```

```diff
 export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
+  if (alchemy.app) return <AlchemyIcon className={props.className} />;
```

`components/sidebar/SidebarChrome.tsx`

```diff
+import { alchemyMark } from "../../alchemy/brand";
+import { AlchemySidebarBottom } from "../../alchemy/slots";
 import { T3Wordmark } from "../T3Wordmark";
```

```diff
 function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
+  if (alchemyMark) return alchemyMark;
```

`components/ui/standalone-page.tsx`

```diff
+import { alchemyMark, alchemyNotice } from "../../alchemy/brand";
 import { T3Wordmark } from "../T3Wordmark";
```

```diff
+{alchemyMark ?? 
 <span className="flex items-baseline gap-1.5" role="img" aria-label="T3 Code">
```

```diff
 <span className="text-lg font-medium tracking-tight">Code</span>
         </span>
+}
```

```diff
 <p className="mt-2 text-sm text-muted-foreground">{description}</p>
+      {alchemyNotice}
```

`components/settings/SettingsPanels.tsx`

```diff
+import { AlchemyAbout } from "../../alchemy/about";
 import { AboutVersionTitle } from "./AboutVersionTitle";
```

```diff
 <SettingsSection id="about" title={gt`App`}>
+        <AlchemyAbout />
```

### settings-pages

T3 builds its settings navigation, breadcrumb, search and command palette from these tables. Remove when T3 Code provides a settings-page extension registry.

`components/settings/settingsSearch.ts`

```diff
+import { alchemy } from "~/alchemy/runtime";
 import { HOSTED_APP_CHANNEL } from "~/branding";
```

```diff
   "/settings/voice": msg("Voice"),
+  ...alchemy.settingsLabels,
```

```diff
     paths: ["/settings/maintenance", "/settings/labs", "/settings/about", "/settings/archived"],
   },
+  ...alchemy.settingsNavGroups,
```

```diff
+  ...alchemy.settingsSearchItems,
 ] as const satisfies ReadonlyArray<SettingsSearchItem>;
```

`components/settings/SettingsSidebarNav.tsx`

```diff
+import { settingsIcons } from "../../alchemy/icons";
 import { useMediaQuery } from "../../hooks/useMediaQuery";
```

```diff
   "/settings/archived": ArchiveIcon,
+  ...settingsIcons(Settings2Icon),
```

`components/settings/SettingsScopeSentence.tsx`

```diff
+import { alchemy } from "../../alchemy/runtime";
 import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
```

```diff
   "/settings/open-source-licenses",
+  ...alchemy.settingsPaths,
```

### sidebar-slots

Draw the product's navigation beside T3's thread list without replacing the list, which owns T3's thread shortcuts. Remove when T3 Code provides sidebar extension slots.

`components/Sidebar.tsx`

```diff
+import { AlchemySidebarTop } from "../alchemy/slots";
 import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
```

```diff
       <SidebarChromeHeader isElectron={isElectron} />
+      <AlchemySidebarTop />
```

`components/sidebar/SidebarChrome.tsx`

```diff
+        <AlchemySidebarBottom />
         <SidebarProviderUpdatePill />
```

### commands

T3 builds its command palette in one component, from an array that nothing else can add to. Remove when T3 Code supports registering custom command palette items.

`components/CommandPalette.tsx`

```diff
+import { alchemyCommands } from "../alchemy/commands";
 import { useCommandPaletteThemeItems } from "./CommandPaletteThemeItems";
```

```diff
   actionItems.push(...currentThreadActionItems);
+  actionItems.push(...alchemyCommands);
```

### chat-header

A chat's title bar has no place for anything else. T3 ends it with a status of its own, so the product's follows that. Remove when T3 Code exposes a chat header slot.

`components/chat/ChatHeader.tsx`

```diff
+import { AlchemyChatHeader } from "../../alchemy/chat";
 import { GuestShareIndicator } from "./GuestShareControls";
```

```diff
       {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}
+      <AlchemyChatHeader
+        thread={activeThreadRef}
+        projectId={activeProject?.id ?? null}
+        draft={!isServerThread}
+      />
```

### chat-panel

T3 draws the panel beside a chat with a switch over its own kinds of tabs. Opening, naming and closing a tab need no edit. Remove when T3 Code supports custom right-panel tabs.

`components/chat/RightPanelSurfaceContent.tsx`

```diff
+import { AlchemyChatPanel, isAlchemyPanel } from "../../alchemy/chat";
 import SideThreadPane from "./SideThreadPane";
```

```diff
   if (surface === null) return null;
+  if (isAlchemyPanel(surface)) {
+    return (
+      <AlchemyChatPanel
+        surface={surface}
+        thread={threadRef}
+        projectId={props.files.projectId ?? null}
+        draft={props.serverThreadRef === null}
+      />
+    );
+  }
```

### desktop-theme

In the desktop app, T3 takes its themes from the app's own server, which would replace the product's colors with T3's. Remove when T3 Code merges environment themes from connected servers.

`state/server.ts`

```diff
+import { withAlchemyTheme } from "../alchemy/theme";
 import { isConnectedWithConfig } from "../components/settings/scopedSettings";
```

```diff
-    if (config.environmentThemes !== undefined) return config.environmentThemes;
+    if (config.environmentThemes !== undefined) return withAlchemyTheme(config.environmentThemes);
```

## Web client files we add

| File | What it is for |
| --- | --- |
| `alchemy/about.tsx` | The notice in Settings that the product is unofficial. |
| `alchemy/brand.tsx` | The product's icon and name where T3 Code draws its wordmark. |
| `alchemy/chat.tsx` | The product's part of a chat's title bar, and its tabs beside the chat. |
| `alchemy/commands.tsx` | The product's commands, as rows of T3 Code's command palette. |
| `alchemy/components.tsx` | T3 Code's own controls, handed to the product's UI. |
| `alchemy/host.tsx` | Projects, chats, connection and actions, handed to the product's UI. |
| `alchemy/icons.tsx` | The product's own icons, whose errors stay theirs. |
| `alchemy/program.ts` | Finds the product's server among the desktop app's connections, and T3 Code's credentials for it. |
| `alchemy/react.ts` | T3 Code's React, so the product's bundle doesn't bring a second one. |
| `alchemy/runtime.ts` | Loads the product's UI and answers T3 Code's questions about it. |
| `alchemy/slots.tsx` | Draws the product's components and contains their errors. |
| `alchemy/theme.ts` | Keeps the product's colors in the desktop app. |
| `routes/_chat.settings.x.$.tsx` | The product's settings pages, at `/settings/x/<id>`. |
| `routes/_chat.x.$.tsx` | The product's pages, at `/x/<id>`. |
| `alchemy/protocol.ts` | A copy of `src/internal/Protocol.ts`, the contract between T3 Code's page and the product's UI. |

## Custom runtime edits

Applied only when building a custom server with `buildRuntime` (shared with `scripts/check-upstream.ts` via `src/internal/ApplyPatches.ts`).

### exclude-drivers (`src/internal/BuiltIns.ts`)

Filter excluded built-in drivers out of the server, usage, client, and persisted-hydration registries and update default enabled instances without deleting saved settings. Remove when T3 Code supports disabling built-in drivers via server configuration.

- `packages/contracts/src/settings.ts`
- `apps/server/src/provider/builtInDrivers.ts`
- `packages/client-runtime/src/providerClients.ts`
- `apps/server/src/provider/ProviderInstanceRegistryHydration.ts`

### acp-providers (`src/internal/ProviderPatches.ts`)

Seed named ACP registry/local provider instances on startup while letting persisted user overrides win. Remove when T3 Code supports declaring pre-seeded ACP provider instances via server configuration.

- `apps/server/src/provider/ProviderInstanceRegistryHydration.ts` (edited)
- `apps/server/src/provider/alchemyProviders.ts` (added)

### workspace-policy-isolated (`src/internal/WorkspacePatches.ts`)

Route non-Scratch root launches to a fresh worktree from "<baseRef>", bypassing per-project settings. Remove when T3 Code accepts a server-wide default workspace strategy for root thread launches.

- `apps/server/src/orchestration-v2/ThreadLaunchService.ts`

### workspace-policy-shared (`src/internal/WorkspacePatches.ts`)

Route non-Scratch root launches to the shared worktree at "<path>", bypassing per-project settings. Remove when T3 Code accepts a server-wide default workspace strategy for root thread launches.

- `apps/server/src/orchestration-v2/ThreadLaunchService.ts`

### server-extension (`src/internal/ApplyPatches.ts`)

Bundle a product `ServerExtension` module and acquire/release its lifecycle hook inside T3's server Effect scope after acquiring home. Remove when T3 Code supports external server startup/shutdown hooks natively.

- `apps/server/src/server.ts` (edited)
- `apps/server/src/alchemy-extension.mjs` (added)
