import { execFileSync, spawnSync } from "node:child_process";
/** Run T3's own web suites on a disposable checkout of a pinned release. */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { PERMISSIONS } from "../src/internal/AppDirectory.ts";
import { dockerfile } from "../src/internal/Dockerfile.ts";
import { buildFiles, resolveProduct, writeFiles } from "../src/internal/Product.ts";
import { isVersion, releases, versions, type Version } from "../src/internal/Releases.ts";
import { patchClient } from "./patch-client.ts";
import { balanceScenarios } from "./scenario-shards.ts";

const smoke = [
  "add-project-tab-reaches-submit",
  "adding-folder-keeps-current-thread",
  "appearance-contrast-strengthens-pressed-toggle",
  "archive-lists-thread-archived-elsewhere",
  "browser-tab-follows-page-title",
  "chat-link-modifiers",
  "closed-settings-stays-closed-on-forward",
  "editing-default-shortcut-keeps-the-other",
  "navigation-shortcuts-work-from-composer",
  "sidebar-drag-escape-announces-cancellation",
].map((name) => `scenarios/${name}.e2e.ts`);

const [version = "", suite = "", target = "all", shard = "1/1", ...extra] = process.argv.slice(2);
const targets = ["official", "stock", "product"];
const scenarioSuite = suite === "scenarios" || suite === "scenario-fixtures";
const names = scenarioSuite && !shard.includes("/") ? shard.split(",") : undefined;
const [part, total] = names ? [1, 1] : shard.split("/").map(Number);
if (
  !isVersion(version) ||
  (suite === "scenario-fixtures" && target === "all") ||
  !["smoke", "scenarios", "scenario-fixtures", "web", "web-fixtures", "list"].includes(suite) ||
  ![...targets, "all", "container"].includes(target) ||
  (!names && !/^\d+\/\d+$/.test(shard)) ||
  !part ||
  !total ||
  part > total ||
  extra.length ||
  (!scenarioSuite && total !== 1) ||
  (["web", "web-fixtures", "list"].includes(suite) && target !== "all")
) {
  throw new Error(
    `Usage: node test-upstream.ts <${versions.join("|")}> <list|web|web-fixtures|smoke|scenarios|scenario-fixtures> [official|stock|product|container|all] [1/20|name,name]`,
  );
}
const startedAt = Date.now();
const root = resolve(import.meta.dirname, "..");
const example = resolve(root, "../../examples/t3code-product");
const work = fs.mkdtempSync(join(tmpdir(), "alchemy-t3-"));
const source = join(work, "source");
const scripts = join(source, "scripts");
const web = join(source, "apps/web");
const output = join(
  root,
  ".alchemy",
  "upstream",
  version,
  `${suite}-${target}-${Date.now()}-${part}`,
);
const env = {
  ...process.env,
  CI: "1",
  E2E_TELEMETRY_DISABLED: "1",
  npm_config_manage_package_manager_versions: "false",
  T3_SCENARIO_APP_DIR: source,
  T3_SCENARIO_INHERIT_ENV: "",
};
const run = (cwd: string, command: string, args: string[]) =>
  execFileSync(command, args, { cwd, env, stdio: "inherit" });
const read = (file: string) => fs.readFileSync(file, "utf8");
const write = (file: string, data: unknown) =>
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
const provide = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

function replaceOnce(file: string, before: string, after: string) {
  const text = read(file);
  if (text.split(before).length !== 2)
    throw new Error(`Check the scenario fixture in ${file}: expected one ${before}`);
  fs.writeFileSync(
    file,
    text.replace(before, () => after),
  );
}

function adaptScenarios() {
  // The fake Linear endpoint is shared by the server and its scenario.
  const port = process.env.T3_TEST_LINEAR_PORT;
  if (port) {
    if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)
      throw new Error("Invalid T3_TEST_LINEAR_PORT");
    replaceOnce(
      join(scripts, "scenarios/start-app.ts"),
      "SCENARIO_LINEAR_PORT = 13_997;",
      `SCENARIO_LINEAR_PORT = ${port};`,
    );
  }
  // Only the launch command and credential source differ. Keep T3's own
  // cookie exchange, project seeding, agent scenarios and cleanup.
  fs.copyFileSync(
    join(import.meta.dirname, "scenario-app.mjs"),
    join(scripts, "scenarios/scenario-app.mjs"),
  );
  replaceOnce(
    join(scripts, "e2e.config.ts"),
    '"scenarios/start-app.ts"',
    '"scenarios/scenario-app.mjs"',
  );
  const pairing = [
    "apps/server/src/bin.ts",
    "auth",
    "pairing",
    "create",
    "--json",
    ...PERMISSIONS.flatMap((scope) => ["--scope", scope]),
  ];
  replaceOnce(
    join(scripts, "scenarios/t3.ts"),
    'yield* fs.readFileString(path.join(T3_HOME, "browser-dev-token"))',
    `JSON.parse((yield* run(yield* HostProcess.ExecutablePath, [...${JSON.stringify(pairing)}, "--base-dir", T3_HOME], {cwd: APP_DIR})).stdout).credential`,
  );
}

// Some development scenarios depend on the dev server or an older UI.
// Keep these inputs opt-in and leave every assertion in place.
function adaptScenarioInputs(version: Version, target: string, selected: string[]) {
  for (const file of selected) {
    const path = join(scripts, file);
    if (file === "scenarios/acp-refused-model-keeps-native-session.e2e.ts") {
      // Registration precedes the provider's first model inventory.
      const agent = 'provider.instanceId === "refusing-agent"';
      replaceOnce(
        path,
        agent,
        agent + ' && provider.models.some((model) => model.slug === "model-a")',
      );
    }
    if (file === "scenarios/title-failure-keeps-whole-characters.e2e.ts") {
      // The title generator checks the MCP list before running the model.
      replaceOnce(
        path,
        "#!/bin/sh",
        '#!/bin/sh\ncase "$*" in *"mcp list --json") echo "[]"; exit 0;; esac',
      );
    }
    if (
      file === "scenarios/history-reveals-thread-after-unsent-draft.e2e.ts" &&
      (target === "product" || target === "container")
    ) {
      replaceOnce(path, '"T3 Code home"', '"Foreman home"');
    }
    if (
      version === "0.1.17" &&
      [
        "scenarios/adding-folder-keeps-current-thread.e2e.ts",
        "scenarios/dismissed-palette-clone-keeps-reopened-palette.e2e.ts",
        "scenarios/dismissed-project-create-keeps-reopened-palette.e2e.ts",
      ].includes(file)
    ) {
      // Upstream #58562 made Escape go back one submenu at a time.
      const escape = 'await browser.keyboard.press("Escape");';
      replaceOnce(
        path,
        escape,
        `for (let i = 0; i < 3 && await palette.isVisible(); i++) { ${escape} }`,
      );
    }
    if (
      file === "scenarios/acp-failed-compaction-drops-cleared-summary.e2e.ts" ||
      file.startsWith("scenarios/proposed-plan-")
    ) {
      // T3 marks a v2 prompt accepted on the user message. Without it
      // the adapter ignores the fake agent's idle event and --wait hangs.
      replaceOnce(
        path,
        "const { id, method } = JSON.parse(line);",
        "const { id, method, params } = JSON.parse(line);",
      );
      const prompt = 'else if (method === "session/prompt") {';
      replaceOnce(
        path,
        prompt,
        prompt +
          '\n    update({ sessionUpdate: "user_message", messageId: String(id), content: params.prompt });' +
          '\n    update({ sessionUpdate: "state_update", state: "running" });',
      );
    }
  }
}

const container = "alchemy-t3-" + randomUUID();
let built = false;
async function prepareTarget(name: string, version: Version) {
  const app = join(work, name);
  const cache = join(work, "releases");
  const archive = process.env.T3_TEST_ARCHIVE;
  if (archive && name !== "container") {
    const platform = process.platform + "-" + process.arch;
    const checksums: Record<string, string> = releases[version].archives;
    const extracted = join(cache, version + "-" + platform);
    if (!fs.existsSync(extracted)) {
      const hash = createHash("sha256");
      for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
      if (hash.digest("hex") !== checksums[platform])
        throw new Error("Unexpected T3 archive checksum");
      fs.mkdirSync(extracted, { recursive: true });
      run(work, "tar", ["-xf", resolve(archive), "-C", extracted, "--strip-components=1"]);
    }
  }
  const product = name === "product" || name === "container";
  await provide(
    Effect.gen(function* () {
      const spec = yield* resolveProduct({
        version,
        isExternal: !product,
        ...(product && {
          brand: {
            name: "Foreman",
            icon: join(example, "icon.png"),
            theme: join(example, "theme.json"),
          },
          ui: join(example, "src/ui.tsx"),
          main: join(example, "src/Foreman.ts"),
        }),
      });
      const files = yield* buildFiles(app, spec);
      if (name === "container")
        files.set("Dockerfile", dockerfile({ main: spec.main!, ui: spec.ui! }, files));
      yield* writeFiles(app, files);
    }),
  );
  if (name === "container") {
    run(app, "docker", ["build", "-t", container, "."]);
    built = true;
    write(join(source, "target.json"), { container });
  } else {
    const launcher = join(app, "launch.mjs");
    execFileSync(process.execPath, [launcher, "prepare"], {
      cwd: app,
      env: { ...env, T3CODE_APP_RELEASES: cache },
      stdio: "inherit",
    });
    const binary = join(cache, `${version}-${process.platform}-${process.arch}`, "t3");
    write(
      join(source, "target.json"),
      name === "official"
        ? { executable: binary, args: ["serve"], releases: cache }
        : { executable: process.execPath, args: [launcher, "serve"], releases: cache },
    );
  }
}

function runScenarios(name: string, selected: string[], index: number) {
  const dir = join(output, name, String(index));
  console.log(`Running ${selected.length} scenarios on ${name}`);
  const result = spawnSync(
    "node_modules/.bin/e2e",
    [
      "run",
      ...selected,
      "--target",
      "web",
      "--output",
      ".e2e/" + name,
      "--retries",
      "0",
      "--video",
      process.env.T3_TEST_VIDEO === "1" ? "retain-on-failure" : "off",
      "--trace",
      "retain-on-failure",
    ],
    { cwd: scripts, env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const artifacts = join(scripts, ".e2e", name);
  if (fs.existsSync(artifacts)) {
    fs.mkdirSync(join(output, name), { recursive: true });
    try {
      fs.renameSync(artifacts, dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      fs.cpSync(artifacts, dir, { recursive: true });
    }
  }
  const report = join(dir, "report.json");
  // e2e reports every file it discovered, including unselected and iOS tests.
  const results: Array<{
    file: string;
    status: string;
    platform: string;
    selected?: boolean;
  }> = fs.existsSync(report) ? JSON.parse(read(report)).run.results : [];
  const executed = results.filter(
    (r) => r.platform === "web" && r.selected !== false && selected.includes(r.file),
  );
  const passed = new Set(executed.filter((r) => r.status === "passed").map((r) => r.file));
  const missing = selected.filter((file) => !passed.has(file));
  console.log(`${name}: ${passed.size}/${selected.length} passed`);
  if (missing.length) console.error("Did not pass:", missing.join(", "));
  if (result.status !== 0 || missing.length || executed.some((r) => r.status !== "passed"))
    process.exitCode = 1;

  return Object.fromEntries(
    selected.map((file) => [
      file,
      executed.filter((result) => result.file === file).map((result) => result.status),
    ]),
  );
}

async function main(version: Version) {
  run(work, "git", [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    `v${version}`,
    process.env.T3_TEST_REPOSITORY ?? "https://github.com/pingdotgg/t3code",
    source,
  ]);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: source,
    encoding: "utf8",
  }).trim();
  if (commit !== releases[version].commit)
    throw new Error(`Unexpected v${version} commit ${commit}`);
  const files = (cwd: string, pattern: string) => Array.from(fs.globSync(pattern, { cwd })).sort();
  const scenarios = files(scripts, "scenarios/**/*.e2e.ts").filter(
    (file) => !read(join(scripts, file)).includes("t3-mobile"),
  );
  const tests = files(web, "src/**/*.test.{ts,tsx}");
  if (!scenarios.length || !tests.length) throw new Error("Empty upstream test suite");
  console.log(
    `T3 ${version}: ${scenarios.length} web scenarios and ${tests.length} web test files`,
  );
  if (!suite.startsWith("web")) adaptScenarios();
  if (suite === "list") {
    await provide(patchClient(web));
    console.log([...scenarios, ...tests].join("\n"));
  } else {
    let selected = names
      ? names.map((name) => `scenarios/${name}.e2e.ts`)
      : suite === "smoke"
        ? smoke
        : balanceScenarios(scenarios, version, total)[part - 1]!.files;
    if (process.env.T3_TEST_RERUN) {
      if (!scenarioSuite || target === "all" || shard !== "1/1")
        throw new Error("Reruns require one scenario target and no shard");
      const previous = process.env.T3_TEST_RERUN;
      const selection = JSON.parse(read(join(previous, "selection.json")));
      if (selection.commit !== commit || selection.suite !== suite)
        throw new Error("Rerun requires the same release and suite");
      const outcomes = JSON.parse(read(join(previous, "results.json")))[target];
      if (!outcomes) throw new Error("No results for this target");
      selected = selection.tests.filter(
        (file: string) =>
          !outcomes[file]?.length || outcomes[file].some((status: string) => status !== "passed"),
      );
      if (!selected.length) {
        console.log("No failures to rerun");
        return;
      }
    }
    if (
      !selected.length ||
      new Set(selected).size !== selected.length ||
      selected.some((file) => !scenarios.includes(file))
    )
      throw new Error("Invalid scenario selection");
    if (suite === "scenario-fixtures" || suite === "smoke")
      adaptScenarioInputs(version, target, selected);
    fs.mkdirSync(output, { recursive: true });
    console.log("Reports in", output);
    write(join(output, "selection.json"), {
      commit,
      suite,
      target,
      tests: suite.startsWith("web") ? tests : selected,
    });
    const manifest = JSON.parse(read(join(source, "package.json")));
    run(source, "npx", [
      "--yes",
      manifest.packageManager,
      "install",
      "--frozen-lockfile",
      ...(process.env.T3_TEST_CACHE
        ? ["--store-dir", join(process.env.T3_TEST_CACHE, "store")]
        : []),
      "--filter",
      "@t3tools/web...",
      "--filter",
      "@t3tools/monorepo",
      "--filter",
      "@t3tools/scripts...",
      "--filter",
      "t3...",
    ]);
    run(web, "node_modules/.bin/playwright", ["install", "chromium"]);
    if (suite.startsWith("web")) {
      await provide(patchClient(web));
      if (suite === "web-fixtures") {
        // The isolated dev bundle copies four files into a temporary project.
        // Its copy of bootstrap now also needs the overlay and its dependencies.
        const mkdir = 'await NodeFSP.mkdir(NodePath.join(root, "src/lib"), { recursive: true });';
        replaceOnce(
          join(web, "src/bundledDev.test.ts"),
          mkdir,
          mkdir +
            '\n    await NodeFSP.symlink(new URL("./alchemy", import.meta.url), NodePath.join(root, "src/alchemy"));',
        );
        // main.test.ts boots without React or app services. The product host
        // is the only additional service we import at this entry point.
        const mockRoot = 'vi.mock("./AppRoot", () => ({ AppRoot: () => null }));';
        replaceOnce(
          join(web, "src/main.test.ts"),
          mockRoot,
          mockRoot + '\nvi.mock("./alchemy/host", () => ({ connectAlchemyHost: () => {} }));',
        );
      }
      run(web, join(source, "node_modules/.bin/vp"), [
        "test",
        "run",
        "--project",
        "unit",
        "--project",
        "browser",
      ]);
    } else {
      const durations: Array<{ target: string; files: string[]; elapsedMs: number }> = [];
      const summary: Record<string, Record<string, string[]>> = {};
      for (const name of target === "all" ? targets : [target]) {
        await prepareTarget(name, version);
        // Each e2e invocation starts a new server and recreates T3_HOME.
        const groups =
          process.env.T3_TEST_ISOLATE !== "0" ? selected.map((file) => [file]) : [selected];
        const outcomes: Record<string, string[]> = {};
        summary[name] = outcomes;
        for (const [index, group] of groups.entries()) {
          const before = Date.now();
          Object.assign(outcomes, runScenarios(name, group, index));
          durations.push({ target: name, files: group, elapsedMs: Date.now() - before });
          write(join(output, "timings.json"), { elapsedMs: Date.now() - startedAt, durations });
          write(join(output, "results.json"), summary);
        }
      }
    }
  }
}

try {
  await main(version);
} finally {
  if (built) {
    spawnSync("docker", ["rm", "-f", container]);
    if (spawnSync("docker", ["image", "rm", container], { stdio: "inherit" }).status !== 0)
      process.exitCode = 1;
  }
  fs.rmSync(work, { recursive: true, force: true });
}
