import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const target = process.env.PREVIEW_PACKAGE;
const metadata = JSON.parse(readFileSync(".pkg-preview.json", "utf8"));
const dependencies = {};
for (const name of [target, "alchemy", "@alchemy.run/ai"]) {
  const published = metadata.packages.find((pkg) => pkg.name === name);
  if (!published) throw new Error(`Missing published URL for ${name}`);
  dependencies[name] = published.url;
}
const require = createRequire(join(process.cwd(), "packages/alchemy/package.json"));
dependencies.effect = JSON.parse(
  readFileSync(require.resolve("effect/package.json"), "utf8"),
).version;

const directory = mkdtempSync(join(tmpdir(), "alchemy-preview-consumer-"));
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
    overrides: Object.fromEntries(metadata.packages.map(({ name, url }) => [name, url])),
  }),
);
const check = `
import { existsSync } from "node:fs";
import * as Braintrust from "@alchemy.run/braintrust";
import * as Agents from "@alchemy.run/braintrust/AgentTracing";
import * as AI from "@alchemy.run/ai";
for (const value of [Braintrust.Telemetry, Agents.Watcher, AI.withTraces]) {
  if (typeof value !== "function") throw Error("missing tracing export");
}
for (const name of ["lib/AgentTracing/internal/watch.js", "lib/internal/redact.mjs", "src/AgentTracing/internal/watch.ts", "src/internal/redact.mjs", "examples/agents/alchemy.run.ts"]) {
  if (!existsSync("node_modules/@alchemy.run/braintrust/" + name)) throw Error("Missing " + name);
}
console.log("Tracing imports and watcher assets passed");`;
execFileSync("pnpm", ["install", "--ignore-scripts", "--no-frozen-lockfile"], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync(process.execPath, ["--input-type=module", "-e", check], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync("bun", ["--eval", check], { cwd: directory, stdio: "inherit" });
