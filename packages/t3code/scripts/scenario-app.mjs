// Copied beside T3's start-app.ts in a disposable checkout. e2e owns the
// process group and stops both the launcher and its children after the run.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { prepareHome, SCENARIO_MACHINE_ENV } from "./start-app.ts";

const [, , surface, home, host, port] = process.argv;
const root = resolve(import.meta.dirname, "../..");
if (surface !== "web" || host !== "127.0.0.1" || home !== join(root, ".t3/scenarios")) {
  throw new Error("Expected an isolated T3 web scenario");
}
await Effect.runPromise(prepareHome(home).pipe(Effect.provide(NodeServices.layer)));
const { executable, args, releases, container } = JSON.parse(
  readFileSync(join(root, "target.json"), "utf8"),
);
const file = join(home, "userdata/settings.json");
const settings = JSON.parse(readFileSync(file, "utf8"));
// The release binary doesn't include the source checkout's dev agent.
settings.providerInstances.devReplay = {
  displayName: "Replay (dev)",
  driver: "acpRegistry",
  config: {
    source: "local",
    commandPath: container ? "/usr/local/bin/node" : process.execPath,
    commandArgs: [join(root, "apps/server/scripts/dev-replay-agent.ts")],
  },
};
writeFileSync(file, JSON.stringify(settings));
const common = {
  ...SCENARIO_MACHINE_ENV,
  HOST: host,
  PORT: port,
  T3CODE_HOST: host,
  T3CODE_PORT: port,
  T3CODE_HOME: home,
  T3CODE_APP_URL: `http://${host}:${port}`,
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  T3CODE_TELEMETRY_ENABLED: "false",
  ALCHEMY_PHASE: "runtime",
  ALCHEMY_STACK_NAME: "Foreman",
  ALCHEMY_STAGE: "scenario",
};
if (container) {
  // The host CLI and the server must see identical project paths, ports
  // and runtime state. Mount only disposable data and the replay scripts.
  const docker = execFileSync("which", ["docker"], { encoding: "utf8" }).trim();
  const server = join(root, "apps/server");
  process.execve(
    docker,
    [
      docker,
      "run",
      "--rm",
      "--init",
      "--name",
      container,
      "--network",
      "host",
      "--user",
      process.getuid() + ":" + process.getgid(),
      "-v",
      home + ":" + home,
      "-v",
      server + ":" + server + ":ro",
      "-e",
      "PATH=" + join(home, "bin") + ":/usr/local/bin:/usr/bin:/bin",
      ...Object.entries(common).flatMap(([key, value]) => ["-e", key + "=" + value]),
      container,
    ],
    process.env,
  );
} else {
  process.execve(executable, [executable, ...args], {
    ...process.env,
    ...common,
    PATH: join(home, "bin") + ":" + process.env.PATH,
    T3CODE_APP_RELEASES: releases,
  });
}
