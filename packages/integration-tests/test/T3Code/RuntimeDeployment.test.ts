import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import * as T3Code from "@alchemy.run/t3code";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { inMemoryState } from "alchemy/State";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

const { test } = Test.make({
  providers: Layer.mergeAll(T3Code.providers(), Docker.providers()),
  state: inMemoryState(),
});

test.provider.skipIf(!process.env.T3_RUNTIME_MANIFEST)(
  "deploys the custom runtime on loopback and keeps its home across replacement",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const docker = yield* Docker.Docker;
      const http = yield* HttpClient.HttpClient;
      const manifest = yield* Config.String("T3_RUNTIME_MANIFEST");
      const runtime = yield* T3Code.readRuntime(manifest);
      const deploy = (hostname: string) =>
        stack.deploy(
          Effect.gen(function* () {
            const app = yield* T3Code.App("Custom", {
              runtime,
              brand: {
                name: "Runtime Probe",
                icon: fileURLToPath(
                  new URL("../../../../examples/t3code-product/icon.png", import.meta.url),
                ),
              },
              agentEnv: { T3_RUNTIME_PROBE: "/data/starts", T3CODE_TELEMETRY_ENABLED: "false" },
            });
            const image = yield* Docker.Image("Image", {
              build: { context: app.context.as<string>() },
            });
            const volume = yield* Docker.Volume("Data", {});
            const container = yield* Docker.Container("Server", {
              image,
              hostname,
              environment: app.environment,
              ports: [{ hostIp: "127.0.0.1", external: 0, internal: app.port }],
              volumes: [{ hostPath: volume.name, containerPath: "/data" }],
              start: true,
            });
            return { id: container.id, ports: container.ports, volume: volume.name };
          }),
        );
      const check = Effect.fn(function* (id: string, port: number | string, count: number) {
        const address = (yield* docker.run(["port", id, "3000/tcp"])).stdout.trim();
        expect(address).toBe("127.0.0.1:" + port);
        const page = yield* http.get("http://" + address).pipe(
          Effect.flatMap((res) => res.text),
          Effect.flatMap((body) =>
            Effect.fromNullishOr(body.includes("<title>") ? body : undefined),
          ),
          Effect.retry({ times: 10, schedule: Schedule.spaced("1 second") }),
        );
        expect(page).toContain("<title>Runtime Probe</title>");
        const log = (yield* docker.run(["exec", id, "cat", "/data/starts"])).stdout;
        expect(log.split("\n").filter((line) => line === `start ${runtime.version}`)).toHaveLength(
          count,
        );
      });
      const first = yield* deploy("first");
      yield* check(first.id, first.ports["3000/tcp"]!, 1);
      const second = yield* deploy("second");
      expect(second.id).not.toBe(first.id);
      expect(second.volume).toBe(first.volume);
      yield* check(second.id, second.ports["3000/tcp"]!, 2);
      yield* stack.destroy();
      expect((yield* docker.run(["ps", "-aq", "--filter", "id=" + second.id])).stdout.trim()).toBe(
        "",
      );
      expect((yield* docker.run(["volume", "ls", "-q"])).stdout.split("\n")).not.toContain(
        second.volume,
      );
    }),
  { timeout: 120_000, tags: ["local", "provider:t3code", "provider:docker"] },
);
