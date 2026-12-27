import * as AI from "@alchemy.run/ai";
import { HarnessLive } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Notes, Canned, cannedLive } from "./fixtures/Notes.ts";

describe("Active history", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect(
    "forward pages span saved entries and live steers without losing the lookahead",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let calls = 0;
        const wait = Effect.gen(function* () {
          if (++calls === 2) {
            yield* Deferred.succeed(reading, undefined);
            yield* Deferred.await(resume);
          }
        });
        const live = Layer.mergeAll(
          HarnessLive,
          AI.DefaultModel(Canned),
          RuntimeContext.phantom,
        ).pipe(Layer.provideMerge(Layer.mergeAll(cannedLive(wait), SqliteStorage(":memory:"))));
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("window");
          yield* session.prompt("previous");
          yield* session.send("first-marker", { requestId: "active" });
          yield* Deferred.await(reading);
          for (let i = 0; i < 12; i++)
            yield* session.steer("correction-" + i, { requestId: "s" + i });
          const all = (yield* session.history()).items;
          expect(all.length).toBe(15);
          for (let after = 1; after < all.length; after += 2) {
            const page = yield* session.history({ after, take: 2 });
            expect(page.items).toEqual(all.slice(after, after + 2));
            expect(page.next).toBe(after + 2 < all.length ? after + 2 : undefined);
          }
          expect((yield* session.history({ order: "desc", take: 3 })).items).toEqual(
            all.slice(-3).reverse(),
          );
          yield* Deferred.succeed(resume, undefined);
          yield* session.prompt("first-marker", { requestId: "active" });
          expect((yield* session.history()).items.slice(0, all.length)).toEqual(all);
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)), Effect.provide(live));
      }),
    { timeout: 10000 },
  );
});
