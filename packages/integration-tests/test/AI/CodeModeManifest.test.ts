import * as AI from "@alchemy.run/ai/CodeMode";
import { describe, expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

describe("Code mode manifest", { tags: ["unit"] }, () => {
  for (const layer of [AI.CodeModeAsync, AI.CodeModeEffect]) {
    const form = layer === AI.CodeModeAsync ? "async" : "effect";
    it.effect(`${form} serializes each program's snapshot once, on first use`, () =>
      Effect.gen(function* () {
        const shared = yield* AI.CodeModeConvention;
        if (shared.kind !== "shared") return yield* Effect.die("expected a shared convention");
        const convention = yield* shared.convention;
        const tool = { name: "echo", callAs: "echo_v1", description: "", parameters: {} };
        const catalog = { tools: [tool] };
        const calls: string[] = [];
        const stringify = JSON.stringify;
        // Observe only these manifests, synchronously, without entering an evaluator.
        JSON.stringify = new Proxy(stringify, {
          apply(target, receiver, args) {
            const name = args[0]?.tools?.[0]?.callAs;
            if (name === "echo_v1" || name === "echo_v2") calls.push(name);
            return Reflect.apply(target, receiver, args);
          },
        });
        try {
          const first = convention.program(catalog);
          tool.callAs = "echo_v2";
          const second = convention.program(catalog);
          expect(calls).toEqual([]);
          const script = first.wrap("return 1;");
          expect(script).toContain('"callAs":"echo_v1"');
          expect(second.wrap("return 1;")).toContain('"callAs":"echo_v2"');
          expect(first.wrap("return 2;")).toContain("return 2;");
          expect(first.wrap("return 1;")).toBe(script);
          expect(calls).toEqual(["echo_v1", "echo_v2"]);
        } finally {
          JSON.stringify = stringify;
        }
      }).pipe(
        Effect.provide(
          layer.pipe(Layer.provide(Layer.succeed(AI.Eval, { run: () => Effect.die("unused") }))),
        ),
      ),
    );
  }
});
