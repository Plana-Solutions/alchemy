# @alchemy.run/t3code

Build your own product on [T3 Code](https://github.com/pingdotgg/t3code), the web app for running coding agents, with [Alchemy](https://alchemy.run). Your name, colors, settings, pages, commands, chat panels and agent tools live in your repository, so there is no fork to maintain.

T3 Code's server defaults to the official release. Its web client is too, until you give your product a name and icon: then the app uses one this package builds from T3 Code's source with [a small set of patches](https://github.com/alchemy-run/alchemy/blob/main/packages/t3code/PATCHES.md).

Unofficial: T3 Tools does not make, endorse or support this package.

```sh
npm install alchemy @alchemy.run/t3code effect @effect/platform-bun @effect/platform-node
npm install -E t3@0.1.18
```

T3 Code as released:

```typescript
// alchemy.run.ts
import * as T3Code from "@alchemy.run/t3code";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: T3Code.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const app = yield* T3Code.App("T3", {});
    return { url: app.url };
  }),
);
```

`alchemy dev` runs it and prints a link to sign in with. Then make it yours:

```typescript
const app =
  yield *
  T3Code.App("Studio", {
    brand: { name: "Acme Studio", icon: "./icon.png" },
    ui: "./src/ui.tsx",
  });
```

```tsx
// src/ui.tsx
import * as UI from "@alchemy.run/t3code/UI";

function Waiting() {
  const { threads } = UI.useSnapshot();
  const waiting = threads.filter((thread) => thread.status === "needs-input");
  return <UI.Page title="Waiting">{waiting.length} chats need you</UI.Page>;
}

export default UI.make({ pages: [UI.page("waiting", Waiting)] });
```

Remove an option, and T3 Code's own behavior is back.

## Build your own server

For Linux x64 products, build a custom T3 0.1.18 executable and its matching web client in a separate build step. Use the Node.js version required by the pinned T3 Code release's `engines.node` (for example `26.15.1` on `0.1.18`), along with pnpm, Git, curl, GNU tar and patchelf. The build downloads the pinned T3 source and reuses the verified release's native dependencies, resource monitor and license notices.

```typescript
// server.ts
import type { ServerExtension } from "@alchemy.run/t3code";

export default {
  async start({ version }) {
    console.info("Starting Studio on T3", version);
    return async () => {
      console.info("Stopping Studio");
    };
  },
} satisfies ServerExtension;
```

```typescript
// build.ts
import { buildRuntime } from "@alchemy.run/t3code/BuildRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

const runtime = await Effect.runPromise(
  buildRuntime({ server: "./server.ts", output: "./release" }).pipe(
    Effect.provide(NodeServices.layer),
  ),
);
console.log(runtime.archive + ".json");
```

Run `node build.ts`. After the upstream smoke test passes, keep the archive and adjacent JSON manifest together. Supply the printed manifest path as `RUNTIME_MANIFEST` to your stack.

```typescript
const manifest = yield * Config.String("RUNTIME_MANIFEST");
const runtime = yield * T3Code.readRuntime(manifest);
const app =
  yield *
  T3Code.App("Studio", {
    runtime,
    brand: { name: "Acme Studio", icon: "./icon.png" },
  });
```

The extension runs inside T3 after the server acquires its home. Its cleanup runs on graceful shutdown. Only load trusted code and manifests. The SHA-256 digest checks that the archive matches the manifest. Anyone who can replace both can supply a different executable. Keep secrets out of the bundle.

### Choose providers and workspaces

```typescript
import { Provider, Workspace } from "@alchemy.run/t3code";
import { buildRuntime } from "@alchemy.run/t3code/BuildRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

const runtime = await Effect.runPromise(
  buildRuntime({
    output: "./release",
    providers: [
      Provider.acpLocalAgent({
        id: "studio",
        name: "Studio Agent",
        command: "/opt/studio/bin/agent",
        args: ["acp"],
      }),
    ],
    exclude: ["codex", "claudeAgent"],
    workspaces: Workspace.isolated("main"),
  }).pipe(Effect.provide(NodeServices.layer)),
);
```

Install the ACP executable in the server image. This registers a named instance of T3's existing ACP driver. The agent determines which capabilities are available. The runtime keeps the user's saved instance settings. To replace a built-in driver, exclude it and give the replacement its ID.

The workspace option supplies a default for root launches. Explicit worktree choices take precedence, and T3 keeps Scratch projects in their own folders. You can also pass `workspace: Workspace.shared("/path/to/worktree")` or `workspace: Workspace.isolated("main")` to `client.startThread`.

To route work across servers, use `Workspace.router(acquire)`. Your scoped `acquire(environmentId)` effect wakes the server, registers its release action, and returns a client from `remoteClient(origin, tokenEffect)`. Open it with `yield* router.open(Workspace.remote(environmentId))`. Keep that scope open while the agent runs. Concurrent users of one ID share a server. After the last scope closes, the router releases it, optionally after `idleTimeToLive`. The product controls which users may open an ID and whether its data survives release.

## Upgrade

With the official server, the `t3` dependency selects the T3 Code release your app runs. Bump it to one that is supported here, and your code stays as it is.

| `@alchemy.run/t3code` supports |                                                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| T3 Code                        | 0.1.16, 0.1.17, 0.1.18                                                                                                                         |
| Node.js                        | 24.11.1 or newer                                                                                                                               |
| Systems                        | Linux with glibc on x64 or arm64, macOS on Apple silicon, Windows on x64. Untested on Windows on arm64. T3 Code has no release for Intel Macs. |

## Learn more

- [T3 Code on alchemy.run](https://alchemy.run/t3code)
- [Setup](https://alchemy.run/t3code/setup), [your own UI](https://alchemy.run/t3code/ui), [a server program](https://alchemy.run/t3code/server-program)
- [Deploy](https://alchemy.run/t3code/deploy) and [upgrade](https://alchemy.run/t3code/upgrade)
- Examples: [stock](https://github.com/alchemy-run/alchemy/tree/main/examples/t3code-stock), [Docker with agents](https://github.com/alchemy-run/alchemy/tree/main/examples/t3code-docker) and [a product](https://github.com/alchemy-run/alchemy/tree/main/examples/t3code-product)
- [How to add a T3 Code release](https://github.com/alchemy-run/alchemy/blob/main/packages/t3code/CONTRIBUTING.md)
