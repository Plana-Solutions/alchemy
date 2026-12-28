import * as AI from "@alchemy.run/ai";
import { Worker, WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { CodeModeNative, Contracts } from "@alchemy.run/nanocode";
import { AgentSessions } from "@alchemy.run/nanocode/Cloudflare/AgentSessions";
import { SplitSessions } from "@alchemy.run/nanocode/Cloudflare/SplitSessions";
import { subagents } from "@alchemy.run/nanocode/Subagents";
import { describe, expect, test } from "@alchemy.run/test";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

class Notes extends AI.Process<Notes>()("team-notes.v1", {}) {}

describe("SplitSessions", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("only the runner binding normalizes punctuation in a process name", () => {
    let bound: unknown;
    let path: string | undefined;
    const host = {
      workerName: Output.literal("runner"),
      bind: () => (binding: unknown) =>
        Effect.sync(() => {
          bound = binding;
        }),
    };
    const worker = Layer.succeed(Context.Service<Worker, typeof host>(Worker.Self.key), host);
    return Effect.gen(function* () {
      expect(bound).toMatchObject({
        bindings: [{ type: "service", name: "team_notes_v1NanocodeRunner" }],
      });
      yield* (yield* Notes).get("first").send("hello");
      expect(path).toBe("/sessions/team-notes.v1%2Ffirst/turns");
    }).pipe(
      Effect.provide(
        SplitSessions(Notes, {
          runner: Worker,
          provider: "claude",
          model: "claude-sonnet-5-5",
          credential: Effect.succeed(Redacted.make("bound-token")),
        }),
      ),
      Effect.provideService(WorkerEnvironment, {
        team_notes_v1NanocodeRunner: {
          async fetch(request: Request) {
            expect(request.headers.get("authorization")).toBe("Bearer bound-token");
            path = new URL(request.url).pathname;
            return Response.json({ request_id: "queued", status: "queued" }, { status: 202 });
          },
        },
      }),
      Effect.provideService(
        FetchHttpClient.Fetch,
        Object.assign(async () => new Response(null, { status: 403 }), {
          preconnect: fetch.preconnect,
        }),
      ),
      Effect.provide([worker, RuntimeContext.phantom]),
    );
  });
});

function client(fetch: (request: Request) => Promise<Response>) {
  const host = { workerName: Output.literal("runner"), bind: () => () => Effect.void };
  return SplitSessions(Notes, {
    runner: Worker,
    provider: "claude",
    model: "claude-haiku-5-5",
    deleteSessions: true,
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Context.Service<Worker, typeof host>(Worker.Self.key), host),
        Layer.succeed(WorkerEnvironment, { team_notes_v1NanocodeRunner: { fetch } }),
        RuntimeContext.phantom,
      ),
    ),
  );
}
const logged = (seq: number, type: string, payload: unknown = {}) => ({
  seq,
  request_id: "turn/a",
  created_at: 0,
  event: { source: "agent", event: { type, payload } },
});
const running = [
  logged(100, "input.accepted", { kind: "prompt", input: "test" }),
  logged(140, "run.started"),
];
const sse = (body: string) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });

describe("Split runner protocol", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("queued image prompts show the text without embedded data", () => {
    const input = [
      { type: "text", text: "Describe" },
      { type: "image", image_url: "data:image/png;base64,AAAA" },
    ];
    const page = {
      events: [logged(100, "input.accepted", { kind: "prompt", input })],
      next_cursor: 100,
      has_more: false,
    };
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      expect((yield* session.status).queued).toEqual([
        { id: "turn/a", text: "Describe", delivery: "queue" },
      ]);
      expect((yield* session.history()).items[0]?.item).toEqual({ type: "user", text: "Describe" });
    }).pipe(Effect.provide(client(async () => Response.json(page))));
  });
  test.effect("status reports the last call's usage, failures and cancellation", () => {
    let terminal = logged(190, "run.failed", { error: "model offline" });
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      expect(yield* session.status).toMatchObject({
        status: "idle",
        stopReason: "error",
        error: "model offline",
        usage: { size: 1000000, used: 13 },
      });
      terminal = logged(190, "run.completed", { status: "cancelled", error: "stopped" });
      const state = yield* session.status;
      expect(state.stopReason).toBe("cancelled");
      expect(state.error).toBeUndefined();
    }).pipe(
      Effect.provide(
        client(async () =>
          Response.json({
            events: [
              ...running,
              logged(160, "model.call.completed", {
                usage: { input_tokens: 10, output_tokens: 3 },
              }),
              terminal,
            ],
            next_cursor: terminal.seq,
            has_more: false,
          }),
        ),
      ),
    );
  });
  test.effect("replays each native page once when resuming over 500 unindexed items", () => {
    const cursors: number[] = [];
    const messages = Array.from({ length: 502 }, (_, i) =>
      logged((i + 1) * 2, "assistant.message", { text: String(i) }),
    );
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "live"),
        Stream.runCollect,
      );
      expect(cursors).toEqual([0, 1000]);
      expect(events.filter((event) => event.type === "item").map((event) => event.seq)).toEqual(
        Array.from({ length: 501 }, (_, i) => i + 2),
      );
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const after = Number(new URL(request.url).searchParams.get("after"));
          cursors.push(after);
          const events = messages.filter((event) => event.seq > after).slice(0, 500);
          return Response.json({
            events,
            next_cursor: events.at(-1)?.seq ?? after,
            has_more: events.length === 500,
          });
        }),
      ),
    );
  });
  test.live("recovers a gap in the first persisted frame across a failed catch-up", () => {
    const missed = logged(160, "assistant.message", { text: "missed" });
    const published = logged(180, "assistant.message", { text: "published" });
    const cursors: number[] = [];
    let failed = false;
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      );
      expect(failed).toBe(true);
      expect(cursors).toEqual([140, 180]);
      expect(events.filter((event) => event.type === "item")).toMatchObject([
        { seq: 2, item: { text: "missed" } },
        { seq: 3, item: { text: "published" } },
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          const after = Number(params.get("after"));
          if (params.has("live")) {
            cursors.push(after);
            const frames =
              cursors.length === 1
                ? [running[1], published]
                : [published, logged(181, "run.completed")];
            return sse(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""));
          }
          if (!after) return Response.json({ events: running, has_more: false, next_cursor: 140 });
          if (!failed) {
            failed = true;
            return Response.json({ error: "busy" }, { status: 503 });
          }
          const events = [missed, published].filter((event) => event.seq > after);
          return Response.json({ events, has_more: false, next_cursor: 180 });
        }),
      ),
    );
  });
  test.live("repairs successive gaps after a contiguous first frame", () => {
    const messages = Array.from({ length: 5 }, (_, i) =>
      logged(141 + i, "assistant.message", { text: String(i) }),
    );
    const reads: number[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      );
      expect(events.filter((event) => event.type === "item")).toMatchObject(
        messages.map((_, i) => ({ seq: i + 2, item: { text: String(i) } })),
      );
      expect(reads).toEqual([0, 141, 143]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has("live")) {
            const frames = [
              messages[0],
              messages[2],
              messages[2],
              messages[4],
              logged(146, "run.completed"),
            ];
            return sse(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""));
          }
          const after = Number(params.get("after"));
          reads.push(after);
          const events = after
            ? messages.filter((event) => event.seq > after).slice(0, 2)
            : running;
          return Response.json({
            events,
            has_more: false,
            next_cursor: events.at(-1)?.seq ?? after,
          });
        }),
      ),
    );
  });
  test.live("limits repeated child rows without truncating parent gap recovery", () => {
    const children = Array.from({ length: 84 }, (_, i) =>
      logged(Contracts.childSeqBase + 1 + i, "assistant.message", { text: "child" }),
    );
    const messages = Array.from({ length: 8 }, (_, i) =>
      logged(141 + i, "assistant.message", { text: String(i) }),
    );
    const reads: number[][] = [];
    let stale = true;
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      );
      expect(events.filter((event) => event.type === "item")).toMatchObject(
        messages.map((_, i) => ({ seq: i + 2, item: { text: String(i) } })),
      );
      expect(reads).toEqual([
        [0, 128],
        [140, 128],
        [142, 3],
        [145, 128],
        [146, 3],
        [146, 3],
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has("live")) {
            const frames = [messages[1], messages[3], messages[7], logged(149, "run.completed")];
            return sse(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""));
          }
          const after = Number(params.get("after"));
          const limit = Number(params.get("limit") ?? 128);
          reads.push([after, limit]);
          if (after === 146 && stale) {
            stale = false;
            return Response.json({ events: [], has_more: false, next_cursor: after });
          }
          const available = after === 140 ? 2 : after < 146 ? 6 : 8;
          const parents = after ? messages.slice(after - 140, available) : running;
          const all = parents.concat(children);
          const events = all.slice(0, limit);
          return Response.json({
            events,
            has_more: all.length > limit,
            next_cursor: events.at(-1)!.seq,
          });
        }),
      ),
    );
  });
  test.live("limits a child-only tail on repeated reconnects and pages new parents", () => {
    const children = Array.from({ length: 150 }, (_, i) =>
      logged(Contracts.childSeqBase + 1 + i, "assistant.message", { text: "child" }),
    );
    const parents = [150, 170, 190].map((seq) =>
      logged(seq, "assistant.message", { text: String(seq) }),
    );
    const live: number[] = [];
    const reads: number[][] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      );
      expect(events.filter((event) => event.type === "item")).toMatchObject(
        parents.map((event, i) => ({ seq: i + 2, item: { text: String(event.seq) } })),
      );
      expect(live).toEqual([140, 140, 140, 190]);
      expect(reads).toEqual([
        [140, 128],
        [140, 2],
        [140, 2],
        [170, 128],
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          const after = Number(params.get("after"));
          if (params.has("live")) {
            live.push(after);
            const event = live.length < 4 ? running[1] : logged(191, "run.completed");
            return sse("data: " + JSON.stringify(event) + "\n\n");
          }
          if (!after) return Response.json({ events: running, has_more: false, next_cursor: 140 });
          const limit = Number(params.get("limit") ?? 128);
          reads.push([after, limit]);
          const available = live.length < 3 ? [] : parents.filter((event) => event.seq > after);
          const all = available.concat(children);
          const events = all.slice(0, limit);
          return Response.json({
            events,
            has_more: all.length > limit,
            next_cursor: events.at(-1)!.seq,
          });
        }),
      ),
    );
  });
  test.effect("rechecks an empty or repeated tail once per gap without reconnecting", () => {
    const messages = Array.from({ length: 6 }, (_, i) =>
      logged(141 + i, "assistant.message", { text: String(i) }),
    );
    const pages = [
      running,
      [],
      messages.slice(0, 2),
      [],
      messages.slice(2, 4),
      messages.slice(2, 4), // The tail repeats the previous page at cursor 144.
      messages.slice(3), // Overlap, then the omitted parent before the frame.
    ];
    const reads: number[] = [];
    const live: number[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const subscription = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const events = yield* Fiber.join(subscription);
      expect(events.filter((event) => event.type === "item")).toMatchObject(
        messages.map((_, i) => ({ seq: i + 2, item: { text: String(i) } })),
      );
      expect(reads).toEqual([0, 140, 140, 142, 142, 144, 144]);
      expect(live).toEqual([140]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          const after = Number(params.get("after"));
          if (params.has("live")) {
            live.push(after);
            const frames = [messages[1], messages[3], messages[5], logged(147, "run.completed")];
            return sse(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""));
          }
          reads.push(after);
          const events = pages.shift() ?? [];
          return Response.json({
            events,
            has_more: false,
            next_cursor: events.at(-1)?.seq ?? after,
          });
        }),
      ),
      Effect.provide(TestClock.layer()),
    );
  });
  test.effect("keeps a sparse frame pending across short and stalled catch-up pages", () => {
    const first = logged(160, "assistant.message", { text: "first" });
    const missed = logged(179, "assistant.message", { text: "missed" });
    const published = logged(180, "assistant.message", { text: "published" });
    const pages = [running, [first], [], [], [missed]];
    const reads: number[] = [];
    const live: number[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const subscription = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const events = yield* Fiber.join(subscription);
      expect(events.filter((event) => event.type === "item")).toMatchObject([
        { seq: 2, item: { text: "first" } },
        { seq: 3, item: { text: "missed" } },
        { seq: 4, item: { text: "published" } },
      ]);
      expect(reads).toEqual([0, 140, 160, 160, 160]);
      expect(live).toEqual([140, 180]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          const after = Number(params.get("after"));
          if (params.has("live")) {
            live.push(after);
            const event = live.length === 1 ? published : logged(181, "run.completed");
            return sse("data: " + JSON.stringify(event) + "\n\n");
          }
          reads.push(after);
          const events = pages.shift() ?? [];
          return Response.json({
            events,
            has_more: false,
            next_cursor: events.at(-1)?.seq ?? after,
          });
        }),
      ),
      Effect.provide(TestClock.layer()),
    );
  });
  test.effect("fails after bounded retries when a sparse frame stays ahead of the log", () => {
    const published = logged(180, "assistant.message", { text: "published" });
    const reads: number[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const result = yield* session.events({ after: 1 }).pipe(
        Stream.filter((event) => event.type === "item"),
        Stream.runHead,
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(1);
      expect(reads).toEqual([140, 140]);
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(result)).message).toBe("Nanocode log cursor did not advance");
      expect(reads).toEqual(Array(10).fill(140));
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has("live")) return sse("data: " + JSON.stringify(published) + "\n\n");
          const after = Number(params.get("after"));
          if (after) reads.push(after);
          return Response.json({ events: after ? [] : running, has_more: false, next_cursor: 140 });
        }),
      ),
      Effect.provide(TestClock.layer()),
    );
  });
  test.live("a live frame cannot overtake a pending catch-up page", () => {
    const missed = logged(160, "assistant.message", { text: "missed" });
    const late = logged(170, "assistant.message", { text: "late" });
    const published = logged(180, "assistant.message", { text: "published" });
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      const events = yield* session.events({ after: 1 }).pipe(
        Stream.takeUntil((event) => event.type === "status" && event.status === "idle"),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      );
      expect(events.filter((event) => event.type === "item")).toMatchObject([
        { seq: 2, item: { text: "missed" } },
        { seq: 3, item: { text: "late" } },
        { seq: 4, item: { text: "published" } },
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          if (params.has("live"))
            return new Response(new ReadableStream<Uint8Array>({ start: ready.resolve }), {
              headers: { "content-type": "text/event-stream" },
            });
          if (params.get("after") === "140") {
            const frames = [published, published, logged(181, "run.completed")];
            const body = frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("");
            (await ready.promise).enqueue(new TextEncoder().encode(body));
            await new Promise((resolve) => setTimeout(resolve, 0));
            return Response.json({ events: [missed], has_more: false, next_cursor: 160 });
          }
          if (params.get("after") === "160")
            return Response.json({ events: [late, published], has_more: false, next_cursor: 180 });
          return Response.json({ events: running, has_more: false, next_cursor: 140 });
        }),
      ),
    );
  });
  test.live("resumes from the native cursor and publishes each transcript item once", () => {
    const cursors: string[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      expect(yield* session.status).toMatchObject({ status: "working", queued: [] });
      const events = yield* session
        .events({ after: 1 })
        .pipe(Stream.take(9), Stream.runCollect, Effect.timeout("30 seconds"));
      expect(cursors).toEqual(["140", "180"]);
      // The persisted item can reach the stream from the catch-up read before the last delta.
      expect(events.filter((event) => event.type === "item")).toMatchObject([
        { seq: 2, item: { text: "ok" } },
      ]);
      expect(events.filter((event) => event.type !== "item")).toMatchObject([
        { type: "status", status: "working" },
        { type: "live", text: "" },
        { type: "live", text: "o" },
        { type: "live", text: "ok" },
        { type: "live", tools: [{ input: "ab" }] },
        { type: "live", tools: [{ input: "abc" }] },
        { type: "live", text: "" },
        { type: "status", status: "idle" },
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const params = new URL(request.url).searchParams;
          if (!params.has("live")) {
            if (params.get("after") === "140")
              return Response.json({
                events: [logged(180, "assistant.message", { text: "ok" })],
                has_more: false,
                next_cursor: 180,
              });
            if (params.get("after") === "180")
              return Response.json({
                events: [logged(190, "run.completed")],
                has_more: false,
                next_cursor: 190,
              });
            return Response.json({ events: running, has_more: false, next_cursor: 140 });
          }
          cursors.push(params.get("after")!);
          const message =
            "data: " + JSON.stringify(logged(180, "assistant.message", { text: "ok" })) + "\n\n";
          if (cursors.length === 1)
            return sse(
              [
                logged(0, "assistant.delta", { item_id: "a", text: "o", offset: 0 }),
                logged(0, "assistant.delta", { item_id: "a", text: "ok", offset: 0 }),
                logged(0, "assistant.delta", { item_id: "a", text: "ok", offset: 0 }),
                logged(0, "tool.input.delta", { call_id: "t", text: "ab", offset: 0 }),
                logged(0, "tool.input.delta", { call_id: "t", text: "bc", offset: 1 }),
              ]
                .map(
                  ({ seq: _, ...event }) => "event: live\ndata: " + JSON.stringify(event) + "\n\n",
                )
                .join(""),
            );
          return sse(message + "data: " + JSON.stringify(logged(190, "run.completed")) + "\n\n");
        }),
      ),
    );
  });
  test.live(
    "late input cannot revert a running tool and offsets reset across model calls and turns",
    () => {
      const delta = logged(0, "assistant.delta", { item_id: "0", text: "hi", offset: 0 });
      const frames = [
        delta,
        logged(150, "tool.call", { tool: "read", call_id: "t", arguments: { path: "file" } }),
        logged(0, "tool.input.delta", { call_id: "t", text: "late", offset: 0 }),
        logged(155, "model.call.started"),
        delta,
        logged(160, "run.completed"),
        { ...logged(170, "run.started"), request_id: "turn/b" },
        { ...delta, request_id: "turn/b" },
      ];
      const page = (after: number) => {
        const events = after ? frames.filter((frame) => frame.seq > after).slice(0, 1) : running;
        return Response.json({ events, next_cursor: events.at(-1)?.seq ?? after, has_more: false });
      };
      return Effect.gen(function* () {
        const session = (yield* Notes).get("one");
        const events = yield* session.events({ after: 1 }).pipe(
          Stream.filter((event) => event.type === "live"),
          Stream.take(7),
          Stream.runCollect,
          Effect.timeout("30 seconds"),
        );
        expect(events).toMatchObject([
          { text: "" },
          { text: "hi" },
          { tools: [{ status: "in_progress", input: { path: "file" } }] },
          { text: "", tools: [] },
          { text: "hi", tools: [] },
          { text: "", tools: [] },
          { text: "hi", tools: [] },
        ]);
      }).pipe(
        Effect.provide(
          client(async (request) =>
            new URL(request.url).searchParams.has("live")
              ? sse(
                  frames
                    .map(
                      (event) =>
                        (event.seq === 0 ? "event: live\n" : "") +
                        "data: " +
                        JSON.stringify(event) +
                        "\n\n",
                    )
                    .join(""),
                )
              : page(Number(new URL(request.url).searchParams.get("after"))),
          ),
        ),
      );
    },
  );
  test.effect("a fresh client interrupts only the running ID and refuses unsafe withdrawal", () => {
    const calls: string[] = [];
    let active = true;
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      yield* session.interrupt;
      active = false;
      yield* session.interrupt;
      yield* Effect.flip(session.withdraw("queued"));
      expect(calls).toEqual(["turns/turn%2Fa/cancel"]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const path = new URL(request.url).pathname.split("/").slice(3).join("/");
          if (path === "events")
            return Response.json({ events: running, next_cursor: 140, has_more: false });
          if (request.method === "POST") calls.push(path);
          return Response.json({ request_id: "turn/a", status: active ? "running" : "completed" });
        }),
      ),
    );
  });
  test.effect(
    "steering falls back only on explicit rejection and deletion propagates refusal",
    () => {
      const bodies: unknown[] = [];
      let allow = false;
      return Effect.gen(function* () {
        const process = yield* Notes;
        const session = process.get("one");
        yield* session.steer("hi", { requestId: "s" });
        yield* Effect.flip(session.steer("stop", { requestId: "other" }));
        expect(bodies).toMatchObject([
          { steer: true, request_id: "s" },
          { steer: false, request_id: "s" },
          { steer: true, request_id: "other" },
        ]);
        yield* Effect.flip(process.delete("one"));
        allow = true;
        yield* process.delete("one");
      }).pipe(
        Effect.provide(
          client(async (request) => {
            if (request.method === "DELETE")
              return new Response(null, { status: allow ? 204 : 403 });
            if (request.method === "GET")
              return Response.json({ events: running, next_cursor: 140, has_more: false });
            bodies.push(await request.json());
            if (bodies.length === 2)
              return Response.json({ request_id: "queued", status: "queued" }, { status: 202 });
            return Response.json(
              {
                error:
                  bodies.length === 1
                    ? "no running turn takes steering; submit the message as a turn"
                    : "session provider is immutable",
              },
              { status: 409 },
            );
          }),
        ),
      );
    },
  );
  test.effect("controls children through the runner's subagent routes", () => {
    const summary = (agent_id: number) => ({
      agent_id,
      role: "worker",
      task: "Return the child marker.",
      parent_agent_id: null,
      status: { state: "completed", output: "child-ok" },
      reasoning_mode: "standard",
    });
    const child = (agent_id: number) => ({
      ...summary(agent_id),
      can_manage: true,
      can_message: true,
    });
    const directory = [child(1), child(2)];
    const childEvents = {
      events: [{ seq: 7, request_id: "c", created_at: 0, event: { source: "subagent" } }],
      has_more: true,
      next_cursor: 7,
    };
    const requests: string[] = [];
    let busy = 1;
    return Effect.gen(function* () {
      const kids = subagents((yield* Notes).get("one"));
      const paging = yield* kids.agentsPage({ limit: 1 }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(paging)).toEqual({ agents: [child(1)], next_after_agent_id: 1 });
      expect(yield* kids.agents).toEqual(directory);
      expect(yield* kids.events(1, { after: 5, limit: 1, subtree: true })).toEqual(childEvents);
      expect(yield* kids.setBudget(2, 0.25)).toEqual({ ...summary(2), budget_usd: 0.25 });

      busy = 1;
      const message = yield* kids
        .sendUserMessage(2, "work-more")
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(message))._tag).toBe("HarnessError");
      expect(requests).toEqual([
        "GET /subagents?limit=1",
        "GET /subagents?limit=1",
        "GET /subagents?limit=100",
        "GET /subagents/1/events?after=5&limit=1&subtree=1",
        'POST /subagents/2/budget {"budget_usd":0.25}',
        'POST /subagents/2/messages {"message":"work-more"}',
      ]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const url = new URL(request.url);
          const path = url.pathname.replace("/sessions/team-notes.v1%2Fone", "");
          const body = request.method === "POST" ? " " + (await request.text()) : "";
          requests.push(`${request.method} ${path}${url.search}${body}`);
          if (busy-- > 0) return new Response("busy", { status: 503 });
          if (path === "/subagents") {
            const after = Number(url.searchParams.get("after") ?? 0);
            const limit = Number(url.searchParams.get("limit"));
            const rest = directory.filter((agent) => agent.agent_id > after);
            const agents = rest.slice(0, limit);
            return Response.json({
              agents,
              next_after_agent_id: rest.length > limit ? (agents.at(-1)?.agent_id ?? null) : null,
            });
          }
          if (path === "/subagents/1/events") return Response.json(childEvents);
          if (path === "/subagents/2/budget")
            return Response.json({ agent: { ...summary(2), budget_usd: 0.25 } });
          return new Response("unexpected", { status: 500 });
        }),
      ),
      Effect.provide(TestClock.layer()),
    );
  });
  test.effect("a steer sent again as a turn retries a busy runner and stops on a refusal", () => {
    const bodies: Array<{ steer?: boolean }> = [];
    let fallback: Response[] = [];
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      fallback = [
        new Response("busy", { status: 503 }),
        Response.json({ request_id: "s", status: "queued" }, { status: 202 }),
      ];
      const steered = yield* session.steer("hi", { requestId: "s" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(steered);
      expect(bodies.map((body) => body.steer)).toEqual([true, false, false]);

      bodies.length = 0;
      fallback = [Response.json({ error: "session provider is immutable" }, { status: 409 })];
      const refused = yield* session
        .steer("hi", { requestId: "t" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(refused))._tag).toBe("HarnessError");
      expect(bodies.map((body) => body.steer)).toEqual([true, false]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          if (request.method === "GET")
            return Response.json({ events: running, next_cursor: 140, has_more: false });
          const body = (await request.json()) as { steer?: boolean };
          bodies.push(body);
          if (body.steer)
            return Response.json(
              { error: "no running turn takes steering; submit the message as a turn" },
              { status: 409 },
            );
          return fallback.shift() ?? new Response("unexpected", { status: 500 });
        }),
      ),
      Effect.provide(TestClock.layer()),
    );
  });
  test.effect(
    "a cancelled turn completes the prompt while its response stream is still open",
    () => {
      const methods: string[] = [];
      return Effect.gen(function* () {
        const session = (yield* Notes).get("one");
        const reply = yield* session
          .prompt("hold", { requestId: "turn/a" })
          .pipe(Effect.flip, Effect.timeout("12 seconds"), Effect.forkChild);
        yield* TestClock.adjust("13 seconds");
        const failure = yield* Fiber.join(reply);
        expect(failure.message).toContain("cancelled");
        expect(methods).toEqual(["POST", "GET"]);
      }).pipe(
        Effect.provide(
          client(async (request) => {
            methods.push(request.method);
            if (request.method === "POST")
              return new Response(new ReadableStream(), {
                headers: { "content-type": "text/event-stream" },
              });
            expect(new URL(request.url).pathname).toBe(
              "/sessions/team-notes.v1%2Fone/turns/turn%2Fa",
            );
            return Response.json({ request_id: "turn/a", status: "cancelled" });
          }),
        ),
        Effect.provide(TestClock.layer()),
      );
    },
  );
  test.effect(
    "a streamed prompt reads the persisted answer even when replay emits no frames",
    () => {
      const methods: string[] = [];
      return Effect.gen(function* () {
        expect(yield* (yield* Notes).get("one").prompt("test", { requestId: "a" })).toEqual({
          text: "done",
        });
        expect(methods).toEqual(["POST text/event-stream", "GET application/json"]);
      }).pipe(
        Effect.provide(
          client(async (request) => {
            methods.push(request.method + " " + (request.headers.get("accept") ?? "any"));
            return request.method === "POST"
              ? sse("")
              : Response.json({ request_id: "a", status: "completed", ok: { message: "done" } });
          }),
        ),
      );
    },
  );
});

describe("AgentSessions", { tags: ["unit", "provider:nanocode"] }, () => {
  class Fast extends AI.Model<Fast>()("claude-haiku-5-5") {}
  const options = {
    main: import.meta.url,
    provider: "claude" as const,
    model: Fast,
    token: Redacted.make("test"),
  };
  const notes = Notes.toLayer({ description: "Notes" });
  test.effect("keeps a partial workspace private and requires one policy per model ID", () =>
    Effect.sync(() => {
      class Other extends AI.Model<Other>()("claude-haiku-5-5") {}
      const reader = AgentSessions("Notes", notes`Use ${AI.Read}.`, options, Layer.empty);
      expect(reader.declaration?.nativeWorkspace).toBe(false);
      const mixed = AgentSessions(
        "Notes",
        notes`Use ${AI.Read} and ${AI.CodeMode(AI.Grep)}.`,
        options,
        CodeModeNative,
      );
      expect(mixed.declaration?.codeMode).toBe(true);
      expect(() =>
        AgentSessions(
          "Notes",
          notes`Read.`,
          { ...options, mcp: { hidden: Worker.ref("Hidden") } },
          Layer.empty,
        ),
      ).toThrow("Undeclared MCP server: hidden");
      expect(() => AgentSessions("Notes", notes`Use ${Other}.`, options, Layer.empty)).toThrow(
        "Conflicting Nanocode model",
      );
      expect(() =>
        AgentSessions(
          "Notes",
          notes`Use ${AI.CodingTools}.`,
          { ...options, workspace: false },
          Layer.empty,
        ),
      ).toThrow("AI.CodingTools");
      const declared = AgentSessions(
        "Notes",
        notes`Use ${AI.CodeMode(AI.CodingTools)} on ${Fast}.`,
        options,
        CodeModeNative,
      );
      expect(declared.definitions).toEqual([]);
    }),
  );

  test.effect(
    "prompt waits for the configured deadline when a queued turn needs more polls",
    () => {
      let polls = 0;
      return Effect.gen(function* () {
        const notes = yield* Notes;
        const pending = yield* notes
          .get("slow")
          .prompt("hello", { requestId: "queued" })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("45 seconds");
        expect(yield* Fiber.join(pending)).toEqual({ text: "finished" });
      }).pipe(
        Effect.provide(
          client(async (request) =>
            request.method === "POST"
              ? Response.json({ request_id: "queued", status: "queued" }, { status: 202 })
              : Response.json(
                  ++polls < 11
                    ? { request_id: "queued", status: "running" }
                    : { request_id: "queued", status: "completed", ok: { message: "finished" } },
                ),
          ),
        ),
        Effect.provide(TestClock.layer()),
      );
    },
  );
});
