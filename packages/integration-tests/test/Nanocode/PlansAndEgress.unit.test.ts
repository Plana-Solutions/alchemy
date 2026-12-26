import * as AI from "@alchemy.run/ai";
import { WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { CodeModeNative } from "@alchemy.run/nanocode";
import { AgentSessions } from "@alchemy.run/nanocode/Cloudflare/AgentSessions";
import { Split } from "@alchemy.run/nanocode/Cloudflare/Split";
import { makeToolService } from "@alchemy.run/nanocode/Cloudflare/ToolWorker";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Request from "effect/http/HttpServerRequest";
import * as HttpResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Vision, vision, draw } from "./fixtures/Vision.ts";

const Add = AI.Tool(
  "add",
  {
    description: "Add two numbers.",
    parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
    success: Schema.Struct({ sum: Schema.Number }),
    replay: "safe",
  },
  ({ a, b }) => Effect.succeed({ sum: a + b }),
);

const Inspect = AI.Tool(
  "inspect",
  {
    description: "Inspect a value directly.",
    parameters: Schema.Struct({ id: Schema.String }),
    success: Schema.Struct({ ok: Schema.Boolean }),
    replay: "safe",
    content: true,
  },
  () => Effect.succeed({ ok: true }),
);

const workerEnv = Layer.mergeAll(RuntimeContext.phantom, Layer.succeed(WorkerEnvironment, {}));

describe("Nanocode Plans and Hybrid Code Mode guards", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("Split rejects plans.secret shorter than 32 characters before binding resources", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Split("BadPlans", {
          main: import.meta.url,
          plans: { secret: Redacted.make("too-short-secret") },
        }),
      );
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(String(Cause.squash(exit.cause))).toContain("at least 32 characters");
      }
    }),
  );

  test("AgentSessions rejects plans when provider is 'effect'", () => {
    class EffectProcess extends AI.Process<EffectProcess>()("EffectProcess", {}) {}
    const layer = EffectProcess.toLayer({ description: "Effect process." })`Use ${Inspect}.`;
    expect(() =>
      AgentSessions(
        "EffectWithPlans",
        layer,
        {
          main: import.meta.url,
          provider: "effect",
          model: Vision,
          token: Redacted.make("test-token"),
          plans: { secret: Redacted.make("a".repeat(64)), payers: ["deployment", "plan"] },
        },
        vision(draw),
      ),
    ).toThrow(/cannot use Nanocode plans/);
  });

  test.effect(
    "Hybrid native Code Mode maps native workspace coding tools to PascalCase directCodeTools",
    () =>
      Effect.gen(function* () {
        class HybridCoder extends AI.Process<HybridCoder>()("HybridCoder", {}) {}
        const layer = HybridCoder.toLayer({
          description: "Hybrid coder.",
        })`Use ${AI.CodingTools} and ${Inspect} directly, and ${AI.CodeMode(Add)} in code mode.`;
        const agent = AgentSessions(
          "HybridCoderNative",
          layer,
          {
            main: import.meta.url,
            provider: "effect",
            model: Vision,
            token: Redacted.make("test-token"),
            workspace: true,
          },
          Layer.mergeAll(vision(draw), CodeModeNative),
        );
        const service = yield* makeToolService(
          [],
          { declaration: agent.declaration! },
          Layer.mergeAll(vision(draw), CodeModeNative),
        ).pipe(Effect.provide(workerEnv));

        const res = yield* service.fetch.pipe(
          Effect.provideService(
            Request.HttpServerRequest,
            Request.fromWeb(new globalThis.Request("https://tools/declaration")),
          ),
          Effect.map((response) => HttpResponse.toWeb(response)),
        );
        const decl = (yield* Effect.promise(() => res.json())) as {
          codeMode: string;
          directCodeTools?: string[];
          tools: Array<{ name: string }>;
        };
        expect(decl.codeMode).toBe("native");
        expect(decl.directCodeTools?.slice().sort()).toEqual([
          "Bash",
          "Edit",
          "Glob",
          "Grep",
          "Read",
          "Write",
          "inspect",
        ]);
        expect(decl.tools.map((t) => t.name).sort()).toEqual(["add", "inspect"]);
      }),
  );
});
