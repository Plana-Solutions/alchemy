import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  answered,
  during,
  install,
  makeMachine,
  openBrowser,
  openHome,
  run,
  seed,
  sendMessage,
  signIn,
} from "./harness.ts";

const revision = "9d703bf589894222c2b65bdf12a1d89eed381c6c";

test("the source-built server runs a Nanocode HarnessLive process over ACP", ({ browser }) => {
  test.skip(!process.env.T3_NANOCODE_SDK, "Set T3_NANOCODE_SDK to the pinned Nanocode checkout");
  return run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sdk = yield* Config.String("T3_NANOCODE_SDK");
      yield* Config.String("T3_RUNTIME_MANIFEST");
      const machine = yield* makeMachine;
      expect((yield* machine.run("git", ["rev-parse", "HEAD"], sdk)).trim()).toBe(revision);
      const directory = path.join(machine.root, "agent");
      yield* fs.makeDirectory(directory);
      const agent = path.join(directory, "agent.mjs");
      yield* fs.copyFile(
        fileURLToPath(new URL("./fixtures/nanocode-probe.mjs", import.meta.url)),
        agent,
      );
      for (const entry of ["node_modules", "test"]) {
        yield* fs.symlink(
          path.join(sdk, "packages/integration-tests", entry),
          path.join(directory, entry),
        );
      }
      const product = yield* install(machine, "t3code-product", "0.1.17");
      const app = yield* product.dev;
      yield* seed(machine, app.home, "0.1.17");
      const file = path.join(app.home, "userdata/settings.json");
      const settings = JSON.parse(yield* fs.readFileString(file));
      settings.providerInstances.echo.enabled = false;
      settings.providerInstances.nanocode = {
        driver: "acpRegistry",
        displayName: "Nanocode",
        enabled: true,
        config: { source: "local", commandPath: "bun", commandArgs: [agent, directory] },
      };
      settings.textGenerationModelSelection = { instanceId: "nanocode", model: "canned" };
      yield* fs.writeFileString(file, JSON.stringify(settings));
      const context = yield* openBrowser(browser);
      yield* during(
        context,
        Effect.gen(function* () {
          const page = yield* signIn(context, app.signIn);
          yield* openHome(page, app.url);
          yield* sendMessage(page, "Remember first-marker please");
          yield* answered(page, "first-marker");
          yield* sendMessage(page, "Remember second-marker please");
          yield* answered(page, "second-marker");
          expect(
            (yield* fs.readDirectory(directory)).some((name) => name.endsWith(".sqlite")),
          ).toBe(true);
        }),
      );
    }),
  );
});
