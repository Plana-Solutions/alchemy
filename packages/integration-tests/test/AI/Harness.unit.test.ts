import { Harness, makeHarness, memoryValues } from "@alchemy.run/ai/Harness";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

class Setting extends Context.Service<Setting, string>()("test/Setting") {}
class Earlier extends Context.Service<Earlier, string>()("test/Earlier") {}

describe("Harness startup", { tags: ["unit"] }, () => {
  for (const count of [0, 1025]) {
    test.effect(`opens once with services from ${count} registrations in order`, () =>
      Effect.gen(function* () {
        const caller = yield* Effect.scope;
        const captured = yield* Scope.fork(caller);
        const first = Context.make(Earlier, "kept").pipe(
          Context.add(Setting, "first"),
          Context.add(Scope.Scope, captured),
        );
        const live = makeHarness<Setting>("test", () =>
          Effect.gen(function* () {
            expect(yield* Effect.scope).toBe(caller);
            expect(yield* Setting).toBe(count === 0 ? "own" : "last");
            if (count > 0) expect(yield* Earlier).toBe("kept");
            return {
              session: () => {
                throw new Error("unused");
              },
              values: memoryValues(),
              toolName: String,
            };
          }),
        ).pipe(Layer.provide(Layer.succeed(Setting, "own")));
        yield* Effect.gen(function* () {
          const registry = yield* Harness;
          for (let i = 0; i < count; i++) {
            const context = i === count - 1 ? Context.make(Setting, "last") : first;
            yield* registry.add({ context, models: [], tools: [] });
          }
          const engine = yield* registry.open;
          expect(yield* registry.open).toBe(engine);
          expect(Context.get(first, Setting)).toBe("first");
          expect(Context.get(first, Scope.Scope)).toBe(captured);
        }).pipe(Effect.provide(Layer.merge(live, RuntimeContext.phantom)));
      }),
    );
  }
});
