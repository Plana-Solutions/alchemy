import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const target = process.env.PREVIEW_PACKAGE;
const metadata = JSON.parse(readFileSync(".pkg-preview.json", "utf8"));
const dependencies = {};
for (const name of [target, "alchemy", "@alchemy.run/ai", "@alchemy.run/cloudflare"]) {
  const published = metadata.packages.find((pkg) => pkg.name === name);
  if (!published) throw new Error(`Missing published URL for ${name}`);
  dependencies[name] = published.url;
}
const require = createRequire(join(process.cwd(), "packages/alchemy/package.json"));
dependencies.effect = JSON.parse(
  readFileSync(require.resolve("effect/package.json"), "utf8"),
).version;

const directory = join(process.env.RUNNER_TEMP, "consumer");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, ".pkg-preview.json"), JSON.stringify(metadata, null, 2));
const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(
  join(directory, "package.json"),
  JSON.stringify({ private: true, type: "module", packageManager, dependencies }, null, 2),
);
writeFileSync(
  join(directory, "pnpm-workspace.yaml"),
  JSON.stringify({
    // Published preview siblings intentionally depend on commit-pinned tarball URLs.
    blockExoticSubdeps: false,
    overrides: {
      ...Object.fromEntries(metadata.packages.map(({ name, url }) => [name, url])),
      ...Object.fromEntries(
        ["platform-node", "platform-node-shared", "platform-bun", "sql-d1", "sql-sqlite-do"].map(
          (name) => ["@effect/" + name, dependencies.effect],
        ),
      ),
      unenv: "2.0.0-rc.24",
    },
  }),
);
const check = `
import { existsSync } from "node:fs";
import * as Braintrust from "@alchemy.run/braintrust";
import * as Agents from "@alchemy.run/braintrust/AgentTracing";
import * as AI from "@alchemy.run/ai";
import { Worker } from "@alchemy.run/cloudflare";
for (const value of [Worker, Braintrust.Telemetry, Agents.Watcher, AI.withTraces]) {
  if (typeof value !== "function") throw Error("missing tracing export");
}
for (const name of ["lib/AgentTracing/internal/watch.js", "lib/internal/redact.mjs", "src/AgentTracing/internal/watch.ts", "src/internal/redact.mjs", "examples/agents/alchemy.run.ts"]) {
  if (!existsSync("node_modules/@alchemy.run/braintrust/" + name)) throw Error("Missing " + name);
}
console.log("Tracing imports and watcher assets passed");`;
writeFileSync(join(directory, "verify.mjs"), check);
execFileSync("pnpm", ["install", "--ignore-scripts", "--no-frozen-lockfile"], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync(process.execPath, ["--input-type=module", "-e", check], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync("bun", ["--eval", check], { cwd: directory, stdio: "inherit" });
