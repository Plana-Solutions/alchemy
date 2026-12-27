import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schedule from "effect/Schedule";
import { remoteClient } from "../src/Client.ts";
import { dockerfile } from "../src/internal/Dockerfile.ts";
import { baseFiles, resolveProduct, writeFiles } from "../src/internal/Product.ts";
import { readRuntime } from "../src/Runtime.ts";
import * as Workspace from "../src/Workspace.ts";

const runtime = await readRuntime(process.argv[2]!);
const name = "t3-runtime-" + randomUUID();
const context = await fs.mkdtemp(path.join(os.tmpdir(), "t3-image-"));
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 180000 }).trim();
try {
  const props = {
    runtime,
    brand: {
      name: "Runtime Probe",
      icon: path.resolve(import.meta.dirname, "../../../examples/t3code-product/icon.png"),
    },
    isExternal: true,
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const product = yield* resolveProduct(props);
      const files = yield* baseFiles(context, product);
      files.set("Dockerfile", dockerfile(props, files));
      yield* writeFiles(context, files);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  await fs.copyFile(
    path.resolve(import.meta.dirname, "../../integration-tests/test/T3Code/fixtures/agent.mjs"),
    path.join(context, "agent.mjs"),
  );
  await fs.appendFile(
    path.join(context, "Dockerfile"),
    "COPY agent.mjs /app/agent.mjs\nRUN chmod 644 /app/agent.mjs\n",
  );
  docker("build", "-t", name, context);
  docker("volume", "create", name);
  const cli = (...args: string[]) =>
    docker("exec", "--user", "node", "-e", "HOME=/data/home", name, ...args);
  const marker = randomUUID();
  let thread = "";
  let wakes = 0;
  let sleeps = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspaces = yield* Workspace.router((id) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              const attempt = ++wakes;
              assert.equal(id, name);
              docker(
                "run",
                "-d",
                "--name",
                name,
                "-p",
                "127.0.0.1::3000",
                "-v",
                name + ":/data",
                "-e",
                "T3CODE_TELEMETRY_ENABLED=false",
                "-e",
                "T3_RUNTIME_PROBE=/data/probe.log",
                name,
              );
              console.log("Started container", attempt);
              const address = docker("port", name, "3000/tcp");
              const deadline = Date.now() + 45000;
              while (true) {
                const response = await fetch("http://" + address, {
                  signal: AbortSignal.timeout(2000),
                }).catch(() => undefined);
                if (response?.ok) {
                  assert.match(await response.text(), /Runtime Probe/);
                  break;
                }
                if (
                  Date.now() >= deadline ||
                  docker("inspect", "-f", "{{.State.Running}}", name) !== "true"
                ) {
                  const logs = docker("logs", "--tail", "12", name);
                  throw new Error(
                    "Runtime unavailable: " + logs.replace(/https?:\/\/\S+/g, "[url]"),
                  );
                }
                await delay(500);
              }
              const log = docker("exec", name, "cat", "/data/probe.log");
              assert.equal(
                log.split("\n").filter((line) => line === "start 0.1.17").length,
                attempt,
              );
              if (attempt === 1) {
                cli("git", "init", "-b", "main", "/data/project");
                cli(
                  "git",
                  "-C",
                  "/data/project",
                  "-c",
                  "user.name=Probe",
                  "-c",
                  "user.email=probe@example.invalid",
                  "commit",
                  "--allow-empty",
                  "-m",
                  "initial",
                );
                cli(
                  "/app/runtime/t3",
                  "project",
                  "add",
                  "--base-dir",
                  "/data",
                  "/data/project",
                  "--title",
                  "Probe",
                );
              }
              const token = docker(
                "exec",
                "--user",
                "node",
                name,
                "/app/runtime/t3",
                "auth",
                "session",
                "issue",
                "--token-only",
                "--ttl",
                "5m",
                "--label",
                "probe",
                "--scope",
                "orchestration:read",
                "--scope",
                "orchestration:operate",
                "--scope",
                "providers:manage",
              );
              return { address, token };
            }),
            () =>
              Effect.sync(() => {
                docker("stop", name);
                docker("rm", name);
                sleeps++;
              }),
          ).pipe(
            Effect.flatMap(({ address, token }) =>
              remoteClient("http://" + address, Effect.succeed(token)),
            ),
          ),
        );
        for (let cycle = 1; cycle <= 2; cycle++) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const clients = yield* Effect.all(
                Array.from({ length: 5 }, () => workspaces.open(Workspace.remote(name))),
                { concurrency: "unbounded" },
              );
              const projects = yield* Effect.all(
                clients.map((client) => client.projects),
                { concurrency: "unbounded" },
              );
              const project = projects[0]?.find((p) => p.path === "/data/project");
              assert.ok(project, "Persisted project unavailable");
              const client = clients[0]!;
              if (cycle === 1) {
                const models = yield* client.models.pipe(
                  Effect.repeat({
                    until: (models) => models.some((m) => m.instanceId === "echo"),
                    times: 15,
                    schedule: Schedule.spaced("1 second"),
                  }),
                );
                assert.ok(
                  models.some((m) => m.instanceId === "echo"),
                  "Missing compiled ACP provider",
                );
                thread = yield* client.startThread({
                  projectId: project.id,
                  title: "Runtime check",
                  prompt: marker,
                  model: { instanceId: "echo", model: "echo" },
                });
                const finished = yield* client
                  .waitForThread(thread)
                  .pipe(Effect.timeout("45 seconds"));
                assert.equal(finished.error, null);
                assert.equal(
                  cli("git", "-C", "/data/project", "worktree", "list", "--porcelain").match(
                    /^worktree /gm,
                  )?.length,
                  2,
                );
              }
              const messages = yield* client.messages(thread);
              assert.equal(
                messages.filter((m) => m.role === "assistant" && m.text.includes(marker)).length,
                1,
              );
              console.log("Verified project, worktree and chat", cycle);
            }),
          );
          assert.equal(wakes, cycle);
          assert.equal(sleeps, cycle);
        }
      }),
    ).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  console.log("Custom runtime served twice with the same volume", runtime.sha256);
} finally {
  for (const args of [
    ...(docker("ps", "-aq", "--filter", "name=^/" + name + "$") ? [["rm", "-f", name]] : []),
    ["volume", "rm", name],
    ["image", "rm", name],
  ]) {
    try {
      docker(...args);
    } catch {
      /* Missing if setup failed. */
    }
  }
  await fs.rm(context, { recursive: true, force: true });
}
