import * as AI from "@alchemy.run/ai";
import { Worker, WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { SplitSessions } from "@alchemy.run/nanocode/Cloudflare/SplitSessions";
import { describe, expect, test } from "@alchemy.run/test";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

class Notes extends AI.Process<Notes>()("team-notes.v1", {}) {}

describe("Indexed events", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("only the final checkpoint initializes a replay with multiple pages", () => {
    const host = { workerName: Output.literal("runner"), bind: () => () => Effect.void };
    const queries: URLSearchParams[] = [];
    const live = SplitSessions(Notes, {
      runner: Worker,
      provider: "claude",
      model: "claude-haiku-5-5",
      models: ["claude-haiku-5-5"],
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Context.Service<Worker, typeof host>(Worker.Self.key), host),
          Layer.succeed(WorkerEnvironment, {
            team_notes_v1NanocodeRunner: {
              async fetch(request: Request) {
                const query = new URL(request.url).searchParams;
                queries.push(query);
                const seq = Number(query.get("after")) + 1;
                const entries = [{ seq, item: { type: "user", text: String(seq) } }];
                if (seq === 1) return Response.json({ entries, next: 1 });
                return Response.json({
                  entries,
                  checkpoint: {
                    cursor: 140,
                    ordinal: 2,
                    active: "turn",
                    live: { text: "draft", tools: [] },
                    steers: [],
                    pending: [],
                  },
                });
              },
            },
          }),
          RuntimeContext.phantom,
        ),
      ),
    );
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      expect(yield* session.events().pipe(Stream.take(4), Stream.runCollect)).toMatchObject([
        { type: "status", status: "working" },
        { type: "item", seq: 1 },
        { type: "item", seq: 2 },
        { type: "live", text: "draft" },
      ]);
      expect(queries.map((q) => q.get("finalCheckpoint"))).toEqual(["1", "1"]);
    }).pipe(Effect.provide(live));
  });
});
