import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const target = "@alchemy.run/braintrust";
const projects = JSON.parse(
  execFileSync(
    "pnpm",
    [
      "--recursive",
      "--filter-prod",
      `${target}...`,
      "--filter-prod",
      "@alchemy.run/ai",
      "--filter-prod",
      "@alchemy.run/cloudflare...",
      "list",
      "--depth",
      "-1",
      "--json",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ),
).filter((project) => !project.private);

if (!projects.some((project) => project.name === target)) {
  throw new Error(`${target} was not found in the checked-out workspace`);
}

const directory = join(process.env.RUNNER_TEMP, "consumer");
const dest = join(directory, "packages");
mkdirSync(directory);
mkdirSync(dest);
const packages = projects.map(({ name, path }) => {
  const packed = execFileSync("pnpm", ["pack", "--pack-destination", dest, "--json"], {
    cwd: path,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const { filename } = JSON.parse(packed);
  return { name, url: "file:./packages/" + filename.split("/").pop() };
});
const metadata = { packages };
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

const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(
  join(directory, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      packageManager,
      dependencies,
      scripts: { verify: "node verify.mjs && bun verify.mjs" },
    },
    null,
    2,
  ),
);
writeFileSync(
  join(directory, "pnpm-workspace.yaml"),
  JSON.stringify({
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
rmSync(join(directory, "node_modules"), { recursive: true, force: true });
copyFileSync("examples/braintrust-worker/tracing.run.ts", join(directory, "tracing.run.ts"));
mkdirSync(join(directory, "src"), { recursive: true });
copyFileSync(
  "examples/braintrust-worker/src/TraceWorker.ts",
  join(directory, "src/TraceWorker.ts"),
);
copyFileSync(
  "packages/braintrust/examples/agents/alchemy.run.ts",
  join(directory, "agents.run.ts"),
);
