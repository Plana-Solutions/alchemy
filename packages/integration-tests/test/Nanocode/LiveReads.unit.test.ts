import * as AI from "@alchemy.run/ai";
import { HarnessLive } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Canned, cannedLive, Notes } from "./fixtures/Notes.ts";

describe("Nanocode live history", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect(
    "a subscriber sees a blocked turn, then follows the next turn without replaying items",
    () =>
      Effect.gen(function* () {
        const resume = yield* Deferred.make<void>();
        const layer = Layer.mergeAll(
          HarnessLive,
          AI.DefaultModel(Canned),
          RuntimeContext.phantom,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(cannedLive(Deferred.await(resume)), SqliteStorage(":memory:")),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("observed");
          const ready = yield* Deferred.make<void>();
          const first = yield* Deferred.make<void>();
          const last = yield* Deferred.make<void>();
          const seen: number[] = [];
          yield* session.events().pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type === "status") yield* Deferred.succeed(ready, undefined);
                if (event.type !== "item") return;
                seen.push(event.seq);
                if (event.seq === 1) yield* Deferred.succeed(first, undefined);
                if (event.seq === 4) yield* Deferred.succeed(last, undefined);
              }),
            ),
            Effect.forkChild,
          );
          yield* Deferred.await(ready);
          yield* session.send("first-marker", { requestId: "first" });
          yield* Deferred.await(first);
          expect(seen).toEqual([1]);
          yield* Deferred.succeed(resume, undefined);
          yield* session.prompt("second-marker", { requestId: "second" });
          yield* Deferred.await(last);
          expect(seen).toEqual([1, 2, 3, 4]);
          expect((yield* session.history()).items.map((entry) => entry.seq)).toEqual(seen);
        }).pipe(Effect.provide(layer));
      }),
    { timeout: 10000 },
  );
});
