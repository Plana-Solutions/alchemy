import * as AgentTracing from "@alchemy.run/braintrust/AgentTracing";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "BraintrustAgents",
  { providers: AgentTracing.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const watcher = yield* AgentTracing.Watcher("Agents", {
      projectId: yield* Config.String("BRAINTRUST_PROJECT_ID"),
      orgName: yield* Config.String("BRAINTRUST_ORG_NAME"),
      apiBaseUrl: yield* Config.String("BRAINTRUST_API_URL"),
      binary: yield* Config.String("BT_BIN"),
      agents: ["codex", "claude", "antigravity"],
      credential: {
        type: "infisical",
        binary: yield* Config.String("INFISICAL_BIN"),
        projectId: yield* Config.String("INFISICAL_PROJECT_ID"),
        environment: yield* Config.String("INFISICAL_ENVIRONMENT"),
        domain: yield* Config.String("INFISICAL_DOMAIN"),
        secret: "BRAINTRUST_TRACE_API_KEY",
      },
    });
    return { label: watcher.label };
  }),
);
