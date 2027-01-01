import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { buildRuntime } from "../src/BuildRuntime.ts";
import { baseFiles, resolveProduct, writeFiles } from "../src/internal/Product.ts";
import { prepare } from "../src/internal/Runtime.ts";
import { acpLocalAgent } from "../src/Provider.ts";

const output = path.resolve(process.argv[2] ?? "release-runtime");
const artifact = await Effect.runPromise(
  buildRuntime({
    output,
    providers: [
      acpLocalAgent({ id: "echo", name: "Echo agent", command: "node", args: ["/app/agent.mjs"] }),
    ],
    exclude: ["codex", "claudeAgent"],
    workspaces: { type: "isolated", baseRef: "main" },
    server: path.join(import.meta.dirname, "runtime-probe.ts"),
  }).pipe(Effect.provide(NodeServices.layer)),
);
console.log({ artifact });
const app = await fs.mkdtemp(path.join(output, "probe-"));
try {
  const log = path.join(app, "probe.log");
  const runtime = await Effect.runPromise(
    Effect.gen(function* () {
      const product = yield* resolveProduct({
        runtime: artifact,
        brand: {
          name: "Runtime Probe",
          icon: path.resolve(import.meta.dirname, "../../../examples/t3code-product/icon.png"),
        },
        isExternal: true,
      });
      const files = yield* baseFiles(app, product);
      yield* writeFiles(app, files);
      return yield* prepare(app, path.join(app, "releases"));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
  );
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as net.AddressInfo;
  listener.close();
  await once(listener, "close");
  const child = spawn(
    path.join(runtime, "t3"),
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
    {
      cwd: app,
      stdio: "inherit",
      env: {
        ...process.env,
        T3_RUNTIME_PROBE: log,
        T3CODE_HOME: path.join(app, "home"),
        T3CODE_TELEMETRY_ENABLED: "false",
      },
    },
  );
  const exit = once(child, "exit");
  try {
    const deadline = Date.now() + 30000;
    while (true) {
      assert.equal(child.exitCode, null, "T3 exited before serving");
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      if (response?.ok) {
        assert.match(await response.text(), /Runtime Probe/);
        break;
      }
      assert.ok(Date.now() < deadline, "Server startup timed out");
      await delay(250);
    }
  } finally {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 10000);
    await exit.finally(() => clearTimeout(force));
  }
  assert.equal(
    await fs.readFile(log, "utf8"),
    `start ${artifact.version}\nstop ${artifact.version}\n`,
  );
  console.log("Runtime extension started and finalized once, branded client served");
} finally {
  await fs.rm(app, { recursive: true, force: true });
}
