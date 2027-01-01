/**
 * Tests for `scripts/check-upstream.ts` — runs it against commits made on top of
 * the real T3 Code source, each breaking our changes in one way.
 */

import assert from "node:assert/strict";
import * as cp from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { patches } from "../../src/internal/ClientPatches.ts";
import { HYDRATION_FILE, hydrationEdits } from "../../src/internal/ProviderPatches.ts";
import { RUNTIME_VERSION } from "../../src/internal/Releases.ts";

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const boot = patches[0]!.edits[0]!;
const header = patches.find(({ id }) => id === "chat-header")!.edits[1]!;
const [hydration] = hydrationEdits;
const clients = "packages/client-runtime/src/providerClients.ts";
const launch = "apps/server/src/orchestration-v2/ThreadLaunchService.ts";

interface Case {
  readonly name: string;
  readonly file: string;
  /** Replaces the first with the second. Without it or a new name, the file is new. */
  readonly edit?: readonly [string, string];
  readonly renameTo?: string;
  /** What the check has to report. Without it, the check has to pass. */
  readonly reports?: ReadonlyArray<RegExp>;
}

const cases: ReadonlyArray<Case> = [
  { name: "an unrelated file", file: "packages/shared/unrelated.md" },
  {
    name: "a comment beside an anchor",
    file: "apps/server/src/provider/builtInDrivers.ts",
    edit: ["  MuseDriver,\n", "  MuseDriver, // a comment\n"],
  },
  {
    name: "a missing client anchor",
    file: `apps/web/src/${boot.file}`,
    edit: [boot.find, ""],
    reports: [/has the anchor 0 times/],
  },
  {
    name: "an anchor that is there twice",
    file: `apps/web/src/${header.file}`,
    edit: [header.find, `${header.find}\n${header.find}`],
    reports: [/ChatHeader\.tsx has the anchor 2 times/],
  },
  {
    name: "an edit upstream made itself",
    file: `apps/web/src/${boot.file}`,
    edit: [boot.find, boot.replace],
    reports: [/already has the edit/],
  },
  {
    name: "a provider edit upstream made itself",
    file: HYDRATION_FILE,
    edit: [hydration!.find, hydration!.find + hydration!.added],
    reports: [/providers: .*already has the edit/],
  },
  {
    name: "a changed driver list",
    file: clients,
    edit: ["  acpRegistryClient,\n]);", "  acpRegistryClient, // last\n]);"],
    reports: [/exclude: Expected one [^]*providerClients\.ts/],
  },
  {
    name: "a changed workspace launch",
    file: launch,
    edit: ["isScratchProject", "isEphemeralProject"],
    reports: [
      /workspace-policy-isolated: .*has the anchor 0 times/,
      /workspace-policy-shared: .*has the anchor 0 times/,
    ],
  },
  {
    name: "a changed server startup",
    file: "apps/server/src/serverStartup.ts",
    edit: ["return layerApplication.pipe(", "return layerApplication.broken("],
    reports: [/server extension: T3 server startup anchor changed/],
  },
  {
    name: "a file where we add one",
    file: "apps/web/src/alchemy/host.tsx",
    reports: [/we add apps\/web\/src\/alchemy\/host\.tsx/],
  },
  {
    name: "a renamed module our files import",
    file: "apps/web/src/closedViewStore.ts",
    renameTo: "apps/web/src/closedViews.ts",
    reports: [/Could not resolve "\.\.\/closedViewStore"/],
  },
  {
    name: "new capitals in a module our files import",
    file: "apps/web/src/components/Sidebar.logic.ts",
    renameTo: "apps/web/src/components/sidebar.logic.ts",
    reports: [/we import apps\/web\/src\/components\/Sidebar\.logic\.ts/],
  },
  {
    name: "new capitals in a module our files import types from",
    file: "apps/web/src/router.ts",
    renameTo: "apps/web/src/Router.ts",
    reports: [/we import apps\/web\/src\/router\.ts/],
  },
];

describe("check-upstream", { concurrency: 4 }, () => {
  let repository: string;

  const git = (...args: ReadonlyArray<string>) =>
    cp.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repository,
      env: {
        ...process.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });

  const check = (ref: string, env: NodeJS.ProcessEnv = {}) =>
    promisify(cp.execFile)(
      process.execPath,
      [`${import.meta.dirname}/../../scripts/check-upstream.ts`, ref],
      { env: { ...process.env, T3_TEST_REPOSITORY: `file://${repository}`, ...env } },
    ).then(
      ({ stdout }) => ({ code: 0, output: stdout }),
      ({ code, stderr }: { code: number; stderr: string }) => ({ code, output: stderr }),
    );

  before(() =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const upstream = yield* Config.String("T3_SOURCE").pipe(
          Config.orElse(() =>
            Config.String("HOME").pipe(Config.map((home) => path.join(home, "t3code"))),
          ),
        );
        repository = yield* fs.makeTempDirectory({ prefix: "t3code-upstream-test-" });
        git("init", "--quiet");
        for (const [key, value] of [
          ["user.name", "test"],
          ["user.email", "test@localhost"],
          ["commit.gpgsign", "false"],
          ["uploadpack.allowFilter", "true"],
        ]) {
          git("config", key!, value!);
        }
        git("sparse-checkout", "set", "apps/web/src", "apps/server/src", "packages");
        git(
          "fetch",
          "--quiet",
          "--depth=1",
          upstream,
          `refs/tags/v${RUNTIME_VERSION}:refs/tags/base`,
        );

        for (const [index, { file, edit, renameTo }] of cases.entries()) {
          git("checkout", "--quiet", "-B", `case-${index}`, "base");
          const target = path.join(repository, file);
          if (renameTo !== undefined) {
            git("mv", "--force", file, renameTo);
          } else if (edit === undefined) {
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.writeFileString(target, "export {};\n");
          } else {
            const text = yield* fs.readFileString(target);
            assert.ok(text.includes(edit[0]), `${file} has no ${edit[0]}`);
            yield* fs.writeFileString(
              target,
              text.replaceAll(edit[0], () => edit[1]),
            );
          }
          git("add", "--all");
          git("commit", "--quiet", "--message", `case ${index}`);
        }
      }),
    ),
  );

  after(() =>
    run(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(repository, { recursive: true }))),
  );

  test("passes on the release it is made for", async () => {
    const { code, output } = await check("refs/tags/base");
    assert.equal(code, 0, output);
  });

  test("leaves the repository of a surrounding git command alone", async () => {
    git("init", "--quiet", "caller");
    const caller = `${repository}/caller/.git`;
    const state = () => ["HEAD", "config"].map((file) => readFileSync(`${caller}/${file}`, "utf8"));
    const previous = state();
    const { code, output } = await check("refs/tags/base", {
      GIT_DIR: caller,
      GIT_INDEX_FILE: `${caller}/index`,
    });
    assert.equal(code, 0, output);
    assert.deepEqual(state(), previous);
    assert.equal(existsSync(`${caller}/index`), false);
  });

  for (const [index, { name, reports }] of cases.entries()) {
    test(`${reports ? "reports" : "accepts"} ${name}`, async () => {
      const { code, output } = await check(`case-${index}`);
      assert.equal(code, reports ? 1 : 0, output);
      for (const report of reports ?? []) assert.match(output, report);
    });
  }
});
