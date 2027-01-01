import * as Docker from "@alchemy.run/docker";
import * as T3Code from "@alchemy.run/t3code";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export default Alchemy.Stack(
  "T3Docker",
  {
    providers: Layer.merge(T3Code.providers(), Docker.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const { dev } = yield* Alchemy.AlchemyContext;
    const port = yield* Config.Port("T3_PORT").pipe(Config.withDefault(3000));
    const agents = dev
      ? undefined
      : yield* Docker.Image("Agents", { build: { context: "./agents" } });
    const anthropic = yield* Config.Redacted("ANTHROPIC_API_KEY").pipe(Config.option);
    const codex = yield* Config.Redacted("CODEX_API_KEY").pipe(Config.option);
    const app = yield* T3Code.App("T3", {
      image: agents?.imageRef,
      url: `http://127.0.0.1:${port}`,
      agentEnv: {
        T3CODE_TELEMETRY_ENABLED: "false",
        ...(Option.isSome(anthropic) && { ANTHROPIC_API_KEY: anthropic.value }),
        ...(Option.isSome(codex) && { CODEX_API_KEY: codex.value }),
      },
    });
    if (dev) return { url: app.url };

    const image = yield* Docker.Image("App", { build: { context: app.context.as<string>() } });
    const labels = { "t3-example.stage": yield* Alchemy.Stage };
    const existing = yield* Config.String("T3_DATA_VOLUME").pipe(Config.option);
    const data = Option.isSome(existing)
      ? Docker.Volume.lookup({ name: existing.value })
      : yield* Docker.Volume("Data", { labels }).pipe(RemovalPolicy.retain());
    const container = yield* Docker.Container("Server", {
      image,
      environment: app.environment,
      labels,
      ports: [{ hostIp: "127.0.0.1", external: port, internal: app.port }],
      volumes: [{ hostPath: data.name, containerPath: "/data" }],
      init: true,
      stopTimeout: "30 seconds",
      restart: "unless-stopped",
      start: true,
    });
    return { url: app.url, container: container.name, image: image.imageRef, volume: data.name };
  }),
);
