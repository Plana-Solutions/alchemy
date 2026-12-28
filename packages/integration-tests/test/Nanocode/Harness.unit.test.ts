import * as AI from "@alchemy.run/ai";
import {
  Harness,
  HarnessLive,
  Models,
  harness,
  type SessionMetric,
  open,
  Contracts,
  Storage,
} from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { test, expect, describe } from "@alchemy.run/test";
import * as BunServices from "@effect/platform-bun/BunServices";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { base64ToBytes } from "alchemy/Util/base64";
import type { Prompt } from "effect/ai";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { Notes, Canned, cannedLive } from "./fixtures/Notes.ts";
import { report, reportBase64 } from "./fixtures/Pdf.ts";
import { Vision, vision, draw, pixel } from "./fixtures/Vision.ts";

const layer = (path: string, wait: Effect.Effect<void> = Effect.void) =>
  Layer.mergeAll(HarnessLive, AI.DefaultModel(Canned), RuntimeContext.phantom).pipe(
    Layer.provideMerge(Layer.mergeAll(cannedLive(wait), SqliteStorage(path))),
  );
const png = { mediaType: "image/png", data: base64ToBytes(pixel) } as const;
const pdf = { mediaType: "application/pdf", data: report, fileName: "q3.pdf" } as const;
const large = new Uint8Array(20 * 1024 * 1024 + 1);
large.set(report);
const largePdf = { mediaType: "application/pdf", data: large, fileName: "large.pdf" } as const;

describe("Nanocode", { tags: ["unit", "provider:nanocode"] }, () => {
  for (const [name, options, attachment, detail] of [
    ["an image for a model without images", {}, png, "does not accept images"],
    ["a PDF for a model without pdfs", { images: true }, pdf, "does not accept PDFs"],
    [
      "a PDF past Nanocode's prompt limits without a workspace",
      { pdfs: true },
      largePdf,
      "without a workspace",
    ],
  ] as const)
    test.effect(`refuses ${name}`, () => {
      let rounds = 0;
      const live = Layer.mergeAll(
        HarnessLive,
        RuntimeContext.phantom,
        vision((request) => {
          rounds++;
          return draw(request);
        }, options),
      ).pipe(Layer.provide(SqliteStorage(":memory:")));
      return Effect.gen(function* () {
        const session = (yield* Harness({ models: [Vision] })).session("attachments");
        const failure = yield* Effect.flip(
          session.prompt("Describe it.", { attachments: [attachment] }),
        );
        expect(failure.cause).toMatchObject({
          _tag: "UnsupportedAttachment",
          mediaType: attachment.mediaType,
          model: Vision.modelName,
        });
        expect(failure.message).toContain(detail);
        expect(rounds).toBe(0);
      }).pipe(Effect.provide(live));
    });

  test.effect("sends a PDF to a model with pdfs whole, without a workspace", () => {
    const prompts: Prompt.Prompt[] = [];
    const live = Layer.mergeAll(
      HarnessLive,
      RuntimeContext.phantom,
      vision(
        (request) => {
          prompts.push(request.prompt);
          return draw(request);
        },
        { pdfs: true },
      ),
    ).pipe(Layer.provide(SqliteStorage(":memory:")));
    return Effect.gen(function* () {
      const session = (yield* Harness({ models: [Vision] })).session("attachments");
      yield* session.prompt("Describe it.", { attachments: [pdf] });
      const files = prompts[0]!.content.flatMap((message) =>
        message.role === "user" ? message.content.filter((part) => part.type === "file") : [],
      );
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({
        mediaType: "application/pdf",
        fileName: "q3.pdf",
        data: reportBase64,
      });
    }).pipe(Effect.provide(live));
  });

  test.effect(
    "a checkpoint failure stays paused across readers until an explicit retry",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        let fail = true;
        let opens = 0;
        let dispatches = 0;
        const live = Layer.mergeAll(
          HarnessLive,
          AI.DefaultModel(Canned),
          RuntimeContext.phantom,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              cannedLive(
                Effect.sync(() => {
                  dispatches++;
                }),
              ),
              Layer.succeed(Storage, {
                module: () => {
                  opens++;
                  return storage.module();
                },
                sql: {
                  ...host,
                  transaction: (kind, op, ...args) => {
                    if (op === "checkpoint" && fail) {
                      fail = false;
                      throw new Error("checkpoint unavailable");
                    }
                    return host.transaction(kind, op, ...args);
                  },
                },
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("fault");
          const error = yield* Effect.flip(session.prompt("first-marker", { requestId: "one" }));
          expect(error.message).toContain("checkpoint unavailable");
        }).pipe(Effect.provide(live));
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("fault");
          expect(yield* session.status).toMatchObject({ status: "idle", stopReason: "error" });
          expect(opens).toBe(1);
          const { items } = yield* session.history();
          expect(items).toMatchObject([
            { seq: 1, item: { type: "user", text: "first-marker" } },
            { seq: 2, item: { type: "assistant", text: "first-marker" } },
          ]);
          const replay = yield* session.events({ after: 1 }).pipe(
            Stream.filter((event) => event.type === "item"),
            Stream.runHead,
          );
          expect(replay).toMatchObject({ value: items[1] });
          expect(dispatches).toBe(1);
          expect(yield* session.status).toMatchObject({ status: "idle", stopReason: "error" });
          expect((yield* session.prompt("first-marker", { requestId: "one" })).text).toBe(
            "first-marker",
          );
          expect((yield* session.prompt("second-marker")).text).toBe("second-marker");
          expect(dispatches).toBe(2);
          expect((yield* session.history()).items).toHaveLength(4);
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 15000 },
  );
  test.effect(
    "idle pages need no WASM, and only the active model call is metered",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const metrics: SessionMetric[] = [];
        let opens = 0;
        const live = Layer.mergeAll(
          harness({
            pricing: { canned: { input: 2, output: 8 } },
            onMetric: (event) => {
              metrics.push(event);
              throw new Error("offline sink");
            },
          }),
          AI.DefaultModel(Canned),
          RuntimeContext.phantom,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              cannedLive(Effect.void),
              Layer.succeed(Storage, {
                ...storage,
                module: () => {
                  opens++;
                  return storage.module();
                },
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("metered");
          for (const id of ["one", "two", "two"])
            yield* session.prompt("private text", { requestId: id });
          expect((yield* session.status).status).toBe("idle");
          expect(opens).toBe(1);
          const calls = metrics.filter((m) => m.type === "model");
          expect(calls.map((m) => m.requestId)).toEqual(["one", "two"]);
          expect(calls[0]).toMatchObject({
            inputTokens: 1,
            outputTokens: 1,
            estimatedCost: 0.00001,
          });
          expect(JSON.stringify(metrics)).not.toContain("private text");
        }).pipe(Effect.provide(live));
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("metered");
          expect((yield* session.status).status).toBe("idle");
          expect(
            (yield* session.history({ after: 4, take: 2, order: "desc" })).items.map(
              (item) => item.seq,
            ),
          ).toEqual([3, 2]);
          expect((yield* session.history({ after: 2, take: 1 })).next).toBe(3);
          expect(opens).toBe(1);
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "native sessions accept and cancel work on every backend",
    () =>
      Effect.gen(function* () {
        for (const provider of ["pi", "codex", "claude", "antigravity"] as const) {
          const session = yield* open(
            {
              scope: provider,
              session_id: Contracts.sessionUuid(),
              provider,
              subscription: false,
              endpoint: "https://example.com",
            },
            {
              dispatch: async () => {
                throw new Error("unexpected dispatch");
              },
            },
          );
          yield* Effect.tryPromise(async () => {
            if (provider === "claude") {
              const { harnesses } = await session.modelCatalog();
              expect(Models).toEqual(
                Object.fromEntries(
                  harnesses.map(({ id, models }) => [
                    id,
                    Object.fromEntries(
                      models.map((m) => [
                        m.id,
                        { provider: id, model: m.id, contextWindow: m.context_window_tokens },
                      ]),
                    ),
                  ]),
                ),
              );
            }
            const result = await session.submit(provider, {
              prompt: "test",
              request_id: "one",
              metadata: {},
            });
            expect(result.submitted).toBe("accepted");
            expect(await session.pending(provider)).toHaveLength(1);
            expect((await session.cancel(provider, "one", {})).turn?.report.status).toBe(
              "cancelled",
            );
          });
        }
      }).pipe(Effect.scoped, Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "sessions survive a restart, deduplicate ids and delete independently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nanocode-" });
        const path = (yield* Path.Path).join(dir, "agents.db");
        const ask = Effect.gen(function* () {
          const notes = yield* Notes;
          const session = notes.get("one");
          const reply = yield* session.prompt("hello", { requestId: "initial" });
          expect(reply.text).toBe("Noted.");
          expect((yield* session.history()).items.map((e) => e.item.type)).toEqual([
            "user",
            "assistant",
          ]);
        });
        yield* ask.pipe(Effect.provide(layer(path)));
        yield* ask.pipe(Effect.provide(layer(path)));
        yield* Effect.gen(function* () {
          const notes = yield* Notes;
          const one = notes.get("one");
          const first = yield* one.history({ take: 1 });
          expect(first.next).toBe(1);
          expect((yield* one.history({ after: first.next })).items).toMatchObject([
            { seq: 2, item: { text: "Noted." } },
          ]);
          const two = notes.get("two");
          yield* two.prompt("another");
          const { sql } = yield* Storage;
          const db = Effect.isEffect(sql) ? yield* sql : sql;
          const tables = Effect.promise(async () => {
            const [rows] = await db.transaction("store", "inspect", [
              ["SELECT name FROM sqlite_master WHERE type='table' AND name <> 'alchemy_nanocode'"],
            ]);
            return rows!.map(([name]) => name as string);
          });
          const before = yield* tables;
          expect(before.every((name) => /^nc_[a-f0-9]{32}_/.test(name))).toBe(true);
          yield* notes.delete("one");
          const remaining = yield* tables;
          expect(remaining.length).toBeGreaterThan(0);
          expect(remaining.length * 2).toBe(before.length);
          expect(new Set(remaining.map((name) => name.slice(0, 35))).size).toBe(1);
          expect((yield* notes.get("one").history()).items).toHaveLength(0);
          expect((yield* two.history()).items).toHaveLength(2);
        }).pipe(Effect.provide(layer(path)));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 20000 },
  );
  test.effect(
    "replays the current queue and refreshes it after a partially failed withdrawal",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const wait = Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release));
        let fail = false;
        const live = Layer.mergeAll(HarnessLive, RuntimeContext.phantom, cannedLive(wait)).pipe(
          Layer.provideMerge(
            Layer.succeed(Storage, {
              ...storage,
              sql: {
                ...host,
                transaction: (kind, op, ...args) => {
                  if (fail && op === "inbox") {
                    fail = false;
                    throw new Error("inbox unavailable");
                  }
                  return host.transaction(kind, op, ...args);
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("queue");
          yield* session.send("first-marker", { requestId: "active" });
          yield* Deferred.await(entered);
          yield* session.send("keep", { requestId: "one" });
          yield* session.send("remove", { requestId: "two" });
          yield* session.send("duplicate", { requestId: "one" });
          const first = yield* session.events().pipe(Stream.runHead);
          expect(first).toMatchObject({
            value: {
              type: "status",
              queued: [
                { id: "one", text: "keep" },
                { id: "two", text: "remove" },
              ],
            },
          });
          // The SDK has already cancelled the turn when clearing the inbox fails.
          fail = true;
          expect((yield* Effect.flip(session.withdraw("two"))).message).toContain(
            "inbox unavailable",
          );
          const before = yield* session.status;
          expect(before.queued.map((q) => q.id)).toEqual(["one"]);
          yield* session.send("duplicate", { requestId: "one" });
          expect((yield* session.status).queued).toBe(before.queued);
          yield* session.withdraw("one");
          // Neither a returned status nor an event from a former subscriber
          // should change when the harness discards its own queue snapshot.
          expect(before.queued.map((q) => q.id)).toEqual(["one"]);
          expect(first).toMatchObject({ value: { queued: [{ id: "one" }, { id: "two" }] } });
          expect(yield* session.events().pipe(Stream.runHead)).toMatchObject({
            value: { type: "status", queued: [] },
          });
          yield* Deferred.succeed(release, undefined);
          yield* session.prompt("first-marker", { requestId: "active" });
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "reconciles partial writes on paused status and replay without restarting the drain",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        let dispatches = 0;
        const live = Layer.mergeAll(
          HarnessLive,
          RuntimeContext.phantom,
          cannedLive(
            Effect.sync(() => {
              dispatches++;
            }),
          ),
        ).pipe(
          Layer.provideMerge(
            Layer.succeed(Storage, {
              ...storage,
              sql: {
                ...host,
                transaction: (kind, op, statements, ...args) => {
                  if (op === "checkpoint") throw new Error("checkpoint unavailable");
                  const result = host.transaction(kind, op, statements, ...args);
                  if (op === "inbox" && statements.some(([, id]) => id === "next")) {
                    // Simulate losing the response after the inbox change committed.
                    return Promise.resolve(result).then(() => {
                      throw new Error("lost inbox response");
                    });
                  }
                  return result;
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("paused");
          expect((yield* Effect.flip(session.prompt("first-marker"))).message).toContain(
            "checkpoint unavailable",
          );
          const send = session.send("queued", { requestId: "next" });
          expect((yield* Effect.flip(send)).message).toContain("lost inbox response");
          const before = yield* session.status;
          expect(before).toMatchObject({
            status: "idle",
            stopReason: "error",
            queued: [{ id: "next" }],
          });
          expect((yield* Effect.flip(session.withdraw("next"))).message).toContain(
            "lost inbox response",
          );
          expect(yield* session.events().pipe(Stream.runHead)).toMatchObject({
            value: { type: "status", status: "idle", stopReason: "error", queued: [] },
          });
          expect((yield* session.status).queued).toEqual([]);
          expect(before.queued.map((q) => q.id)).toEqual(["next"]);
          expect(dispatches).toBe(1);
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "keeps queued turns visible across a checkpoint failure and a fresh harness",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let dispatches = 0;
        const wait = Effect.gen(function* () {
          dispatches++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        });
        const live = Layer.mergeAll(HarnessLive, RuntimeContext.phantom, cannedLive(wait)).pipe(
          Layer.provideMerge(
            Layer.succeed(Storage, {
              ...storage,
              sql: {
                ...host,
                transaction: (kind, op, ...args) => {
                  if (op === "checkpoint") throw new Error("checkpoint unavailable");
                  return host.transaction(kind, op, ...args);
                },
              },
            }),
          ),
        );
        const paused = {
          status: "idle",
          stopReason: "error",
          queued: [{ id: "keep", text: "second-marker" }],
        };
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("handoff");
          const [failure] = yield* Effect.all(
            [
              Effect.flip(session.prompt("first-marker", { requestId: "active" })),
              Effect.gen(function* () {
                yield* Deferred.await(entered);
                yield* session.send("remove", { requestId: "remove" });
                yield* session.send("second-marker", { requestId: "keep" });
                yield* session.withdraw("remove");
                yield* Deferred.succeed(release, undefined);
              }),
            ],
            { concurrency: 2 },
          );
          expect(failure.message).toContain("checkpoint unavailable");
          expect(yield* session.status).toMatchObject(paused);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(live));
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("handoff");
          expect(yield* session.events().pipe(Stream.runHead)).toMatchObject({
            value: { type: "status", ...paused },
          });
          expect(yield* session.status).toMatchObject(paused);
          expect(dispatches).toBe(1);
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "keeps confirmed queue changes visible to listeners when withdrawal and checkpoint fail",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const joined = yield* Deferred.make<void>();
        const wait = Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release));
        const live = Layer.mergeAll(HarnessLive, RuntimeContext.phantom, cannedLive(wait)).pipe(
          Layer.provideMerge(
            Layer.succeed(Storage, {
              ...storage,
              sql: {
                ...host,
                transaction: (kind, op, statements, ...args) => {
                  if (op === "checkpoint") throw new Error("checkpoint unavailable");
                  const result = host.transaction(kind, op, statements, ...args);
                  if (
                    op === "inbox" &&
                    statements.some(([sql, id]) => sql.startsWith("DELETE") && id === "remove")
                  )
                    return Promise.resolve(result).then(() => {
                      throw new Error("lost withdrawal response");
                    });
                  return result;
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("listener");
          yield* session.send("first-marker", { requestId: "active" });
          yield* Deferred.await(entered);
          yield* session.send("remove", { requestId: "remove" });
          yield* session.send("second-marker", { requestId: "keep" });
          const [events] = yield* Effect.all(
            [
              session.events().pipe(
                Stream.filter((event) => event.type === "status"),
                Stream.tap(() => Deferred.succeed(joined, undefined)),
                Stream.take(2),
                Stream.runCollect,
              ),
              Effect.gen(function* () {
                yield* Deferred.await(joined);
                const failure = yield* Effect.flip(session.withdraw("remove"));
                expect(failure.message).toContain("lost withdrawal response");
                yield* Deferred.succeed(release, undefined);
              }),
            ],
            { concurrency: 2 },
          );
          expect(events).toMatchObject([
            { status: "working", queued: [{ id: "remove" }, { id: "keep" }] },
            { status: "idle", stopReason: "error", queued: [{ id: "keep" }] },
          ]);
          expect(events[1]!.error).toContain("checkpoint unavailable");
          expect(events[1]!.error).toContain("last known queue");
          const refreshed = yield* session.status;
          expect(refreshed.queued.map((q) => q.id)).toEqual(["keep"]);
          expect(refreshed.error).toContain("checkpoint unavailable");
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "keeps recovered inbox submissions visible to a listener during paused retry",
    () =>
      Effect.gen(function* () {
        const storage = yield* Storage;
        const host = Effect.isEffect(storage.sql) ? yield* storage.sql : storage.sql;
        const joined = yield* Deferred.make<void>();
        const live = Layer.mergeAll(
          HarnessLive,
          RuntimeContext.phantom,
          cannedLive(Effect.void),
        ).pipe(
          Layer.provideMerge(
            Layer.succeed(Storage, {
              ...storage,
              sql: {
                ...host,
                transaction: (kind, op, statements, ...args) => {
                  if (op === "checkpoint") throw new Error("checkpoint unavailable");
                  const result = host.transaction(kind, op, statements, ...args);
                  if (op === "inbox" && statements.some(([, id]) => id === "lost"))
                    return Promise.resolve(result).then(() => {
                      throw new Error("lost inbox response");
                    });
                  return result;
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const session = (yield* Harness({ models: [Canned] })).session("retry-inbox");
          expect((yield* Effect.flip(session.prompt("first-marker"))).message).toContain(
            "checkpoint unavailable",
          );
          const [events] = yield* Effect.all(
            [
              session.events().pipe(
                Stream.filter((event) => event.type === "status"),
                Stream.tap(() => Deferred.succeed(joined, undefined)),
                Stream.take(3),
                Stream.runCollect,
              ),
              Effect.gen(function* () {
                yield* Deferred.await(joined);
                const lost = yield* Effect.flip(
                  session.send("second-marker", { requestId: "lost" }),
                );
                expect(lost.message).toContain("lost inbox response");
                yield* session.send("new", { requestId: "new" });
              }),
            ],
            { concurrency: 2 },
          );
          const queued = [{ id: "lost" }, { id: "new" }];
          expect(events).toMatchObject([
            { status: "idle", queued: [] },
            { status: "working", queued },
            { status: "idle", stopReason: "error", queued },
          ]);
          expect(events[2]!.error).toContain("checkpoint unavailable");
          expect(events[2]!.error).toContain("last known queue");
          expect(yield* session.status).toMatchObject({ queued });
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(SqliteStorage(":memory:"))),
    { timeout: 10000 },
  );
  test.effect(
    "withdraw a queued turn and interrupt the active one",
    () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const notes = yield* Notes;
          const session = notes.get("busy");
          yield* session.send("SLOW", { requestId: "active" });
          yield* session.send("withdraw me", { requestId: "queued" });
          expect((yield* session.status).queued.map((q) => q.id)).toEqual(["queued"]);
          yield* session.withdraw("queued");
          yield* session.interrupt;
          const ended = yield* session.events().pipe(
            Stream.filter((e) => e.type === "status" && e.status === "idle"),
            Stream.runHead,
            Effect.timeout("5 seconds"),
          );
          expect(ended).toMatchObject({ value: { stopReason: "cancelled", queued: [] } });
          yield* notes.delete("busy");
        }).pipe(Effect.provide(layer(":memory:", Effect.never)));
      }),
    { timeout: 10000 },
  );
  test.effect(
    "a steer is stored once when the active turn consumes it",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const wait = Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(resume));
        yield* Effect.gen(function* () {
          const session = (yield* Notes).get("steer");
          yield* session.send("first-marker");
          yield* Deferred.await(reading);
          yield* session.steer("second-marker", { requestId: "correction" });
          yield* Deferred.succeed(resume, undefined);
          yield* session.events().pipe(
            Stream.filter((e) => e.type === "status" && e.status === "idle"),
            Stream.runHead,
          );
          const page = yield* session.history();
          expect(
            page.items.flatMap(({ item }) => (item.type === "user" ? [item.text] : [])),
          ).toEqual(["first-marker", "second-marker"]);
          expect(page.items.at(-1)?.item).toMatchObject({
            type: "assistant",
            text: "second-marker",
          });
        }).pipe(Effect.provide(layer(":memory:", wait)));
      }),
    { timeout: 10000 },
  );
  test.effect(
    "concurrent prompts receive their own answers in order",
    () =>
      Effect.gen(function* () {
        const session = (yield* Notes).get("sequence");
        const replies = yield* Effect.all(
          [session.prompt("first-marker"), session.prompt("second-marker")],
          { concurrency: "unbounded" },
        );
        expect(replies.map((r) => r.text)).toEqual(["first-marker", "second-marker"]);
        const page = yield* session.history({ order: "desc", take: 2 });
        expect(page.items.map((entry) => entry.seq)).toEqual([4, 3]);
        expect(page.items[0]?.item).toMatchObject({
          text: page.items[1]?.item.type === "user" ? page.items[1].item.text : "missing",
        });
      }).pipe(Effect.provide(layer(":memory:"))),
    { timeout: 10000 },
  );
});
