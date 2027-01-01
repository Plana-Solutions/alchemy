// Opt in explicitly. This uses the operator's signed-in Claude CLI and spends
// provider quota. The two directories must be installed, disposable consumers.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import { RELEASE } from "./fixtures/Probe.ts";
import {
  answered,
  openBrowser,
  play,
  run,
  screenshot,
  sendMessage,
  signIn,
  spawn,
  visible,
} from "./harness.ts";

const [stock, product, model] = process.argv.slice(2);
if (!stock || !product || !model || resolve(stock) === resolve(product))
  throw new Error("Usage: node live.ts <stock directory> <product directory> <Claude model>");

for (const [kind, cwd] of [
  ["stock", resolve(stock)],
  ["product", resolve(product)],
] as const) {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-" });
      const project = path.join(root, "project");
      yield* fs.makeDirectory(project);
      const challenge = randomUUID().replaceAll("-", "");
      yield* fs.writeFileString(path.join(project, "challenge.txt"), challenge);
      const env = {
        ALCHEMY_HOME: path.join(root, "alchemy"),
        CI: "1",
        T3CODE_TELEMETRY_ENABLED: "false",
      };
      const command = (bin: string, args: string[]) =>
        spawner.string(ChildProcess.make(bin, args, { cwd: project, env, extendEnv: true }));
      yield* command("git", ["init", "--quiet"]);
      const dev = Effect.gen(function* () {
        const app = yield* spawn(
          "node",
          [path.join(cwd, "node_modules/alchemy/bin/cli.js"), "dev", "--stage", "live"],
          { cwd, env },
        );
        const link = yield* app.printed(/Sign in within an hour: (\S+)/);
        const home = yield* app.printed(/Projects, chats and sign-ins are in ([^\r\n]+)/);
        const url = yield* app.printed(/\burl\s*:\s*['"]?(http[^\s'",]+)/);
        const info = yield* play(async () =>
          (await fetch(url + "/.well-known/t3/environment")).json(),
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                serverVersion: Schema.String,
                environmentId: Schema.String,
              }),
            ),
          ),
        );
        expect(info.serverVersion).toBe(RELEASE);
        return { link, home: home.trim(), url, environmentId: info.environmentId };
      });
      const browser = yield* Effect.acquireRelease(
        play(() => chromium.launch()),
        (b) => Effect.promise(() => b.close()),
      );
      const context = yield* openBrowser(browser);
      const title = "Reference release check";
      const chat = yield* Effect.scoped(
        Effect.gen(function* () {
          const { home, link, url, environmentId } = yield* dev;
          const t3 = path.join(
            env.ALCHEMY_HOME,
            "t3code",
            "releases",
            `${RELEASE}-${process.platform}-${process.arch}`,
            "t3",
          );
          yield* command(t3, [
            "project",
            "add",
            "--base-dir",
            home,
            project,
            "--title",
            "Reference",
          ]);
          const page = yield* signIn(context, link);
          yield* play(() => page.goto(url, { waitUntil: "domcontentloaded" }));
          yield* visible(page, kind === "product" ? "Boards" : "Reference");
          const prompt =
            "Read challenge.txt in this project. Reply with only its contents. Do not edit any files.";
          const result = JSON.parse(
            yield* command(t3, [
              "thread",
              "start",
              "--base-dir",
              home,
              "--provider",
              "claudeAgent",
              "--model",
              model,
              "--title",
              title,
              "--json",
              "--wait",
              project,
              prompt,
            ]).pipe(Effect.timeout("100 seconds")),
          );
          expect(result.status).toBe("completed");
          expect(result.reply.trim()).toBe(challenge);
          yield* visible(page, title);
          yield* play(() =>
            page.goto(`${url}/${environmentId}/${result.threadId}`, {
              waitUntil: "domcontentloaded",
            }),
          );
          yield* answered(page, challenge);
          return { page, route: new URL(page.url()).pathname };
        }),
      );
      const { url } = yield* dev;
      yield* play(() => chat.page.goto(url + chat.route, { waitUntil: "domcontentloaded" }));
      yield* answered(chat.page, challenge);
      const second = randomUUID().replaceAll("-", "");
      yield* fs.writeFileString(path.join(project, "followup.txt"), second);
      yield* sendMessage(
        chat.page,
        "Read followup.txt and reply with just its contents. Do not edit any files.",
      );
      yield* answered(chat.page, second);
      if (kind === "product") {
        yield* play(() => chat.page.getByRole("button", { name: "Report", exact: true }).click());
        yield* play(() =>
          chat.page.locator("[data-alchemy-chat-panel]").getByText(second).waitFor(),
        );
      }
      yield* screenshot(chat.page, `${RELEASE}/live-${kind}`);
      yield* Effect.log(`${kind} passed real agent, browser sign-in and restart`);
    }),
  );
}
