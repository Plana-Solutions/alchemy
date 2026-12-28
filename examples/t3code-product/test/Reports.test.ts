import { expect, test } from "bun:test";
import * as T3Code from "@alchemy.run/t3code";
import { AgentTools, makeAgentTools } from "@alchemy.run/t3code/Tools";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { Reports } from "../src/Api.ts";
import { makeReports, toFrames } from "../src/Reports.ts";

type Thread = Pick<T3Code.ServerThread, "id" | "finishedAt" | "error">;
type Messages = (id: string) => Effect.Effect<ReadonlyArray<{ role: string; text: string }>>;

const LONG_AGO = "2020-01-01T00:00:00.000Z";
const finished = (id: string, error: string | null = null): Thread => ({
  id,
  error,
  finishedAt: LONG_AGO,
});

/** Runs Foreman's reports on a real folder, with chats and a disk the test controls. */
const setup = Effect.fnUntraced(function* (
  options: {
    readonly messages?: Messages;
    readonly saved?: Reports;
    /** Runs before each write. The write fails when it answers `false`. */
    readonly beforeWrite?: (count: number) => Effect.Effect<boolean>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const directory = yield* fs.makeTempDirectoryScoped();
  const file = path.join(directory, "reports.json");
  if (options.saved) yield* fs.writeFileString(file, JSON.stringify(options.saved));

  const disk = { writes: 0 };
  const watched: FileSystem.FileSystem = {
    ...fs,
    writeFileString: (to, text, how) =>
      Effect.gen(function* () {
        disk.writes++;
        const works = yield* options.beforeWrite?.(disk.writes) ?? Effect.succeed(true);
        yield* fs.writeFileString(works ? to : path.join(directory, "missing", "file"), text, how);
      }),
  };

  const chats = yield* Queue.unbounded<Thread>();
  const client = {
    threadChanges: Stream.map(Stream.fromQueue(chats), (thread) => ({ thread })),
    messages: options.messages ?? (() => Effect.succeed([])),
  } as unknown as T3Code.Client["Service"];

  // Only what registering a toolkit asks of the MCP server.
  let call: ((payload: unknown) => Effect.Effect<any, any, any>) | undefined;
  const server = {
    addTool: ({ handle }: { handle: typeof call }) =>
      Effect.sync(() => {
        call = handle;
      }),
  } as unknown as Parameters<typeof makeAgentTools>[0];

  const board = yield* makeReports.pipe(
    Effect.provideService(FileSystem.FileSystem, watched),
    Effect.provideService(T3Code.Client, client),
    Effect.provideService(T3Code.DataDirectory, directory),
    Effect.provideService(AgentTools, yield* makeAgentTools(server)),
    Effect.provideService(ServerHost, {
      run: (loop: Effect.Effect<unknown>) => Effect.asVoid(Effect.forkIn(loop, scope)),
    } as unknown as ServerHost["Service"]),
  );

  return {
    disk,
    finish: (threads: ReadonlyArray<Thread>) => Queue.offerAll(chats, threads),
    /** Calls the tool as an agent in the chat, and says whether that worked. */
    report: (threadId: string, text: string): Effect.Effect<boolean> =>
      Effect.map(
        Effect.provideService(call!({ text }), T3Code.Caller, { threadId, projectId: undefined }),
        ({ isError }) => !isError,
      ),
    now: Effect.map(Stream.runHead(board), (head): Reports =>
      head._tag === "Some" ? head.value : {},
    ),
    until: (ready: (reports: Reports) => boolean) =>
      board.pipe(Stream.filter(ready), Stream.runHead, Effect.timeout("5 seconds")),
    onDisk: Effect.map(fs.readFileString(file), (text) => JSON.parse(text) as Reports),
  };
});

const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

/** Stops the first write until `release`. */
const heldWrite = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  return {
    started: Deferred.await(started),
    release: Deferred.succeed(release, undefined),
    beforeWrite: (count: number) =>
      count > 1
        ? Effect.succeed(true)
        : Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(true),
          ),
  };
});

const texts = (reports: Reports) =>
  Object.fromEntries(Object.entries(reports).map(([id, { text }]) => [id, text]));

test("reports that wait for the disk share one write", () =>
  run(
    Effect.gen(function* () {
      const held = yield* heldWrite;
      const desk = yield* setup({ ...held, saved: { old: { text: "old", at: LONG_AGO } } });
      const first = yield* Effect.forkChild(desk.report("first", "first"));
      yield* held.started;
      const ids = Array.from({ length: 64 }, (_, index) => `chat-${index}`);
      const rest = yield* Effect.forkChild(
        Effect.forEach(ids, (id) => desk.report(id, id), { concurrency: "unbounded" }),
      );
      yield* Effect.sleep("100 millis");
      yield* held.release;
      expect(yield* Fiber.join(first)).toBe(true);
      expect(yield* Fiber.join(rest)).toEqual(ids.map(() => true));
      expect(desk.disk.writes).toBe(2);
      const expected = Object.fromEntries(["old", "first", ...ids].map((id) => [id, id]));
      expect(texts(yield* desk.onDisk)).toEqual(expected);
      expect(yield* desk.now).toEqual(yield* desk.onDisk);
    }),
  ));

test("the last of two waiting reports from one chat counts", () =>
  run(
    Effect.gen(function* () {
      const held = yield* heldWrite;
      const desk = yield* setup(held);
      const first = yield* Effect.forkChild(desk.report("other", "other"));
      yield* held.started;
      const earlier = yield* Effect.forkChild(desk.report("chat", "earlier"));
      yield* Effect.sleep("50 millis");
      const later = yield* Effect.forkChild(desk.report("chat", "later"));
      yield* Effect.sleep("50 millis");
      yield* held.release;
      yield* Effect.forEach([first, earlier, later], Fiber.join);
      expect(texts(yield* desk.onDisk)).toEqual({ other: "other", chat: "later" });
    }),
  ));

test("an agent that leaves during a write loses nothing, and one that waits takes only its own", () =>
  run(
    Effect.gen(function* () {
      const held = yield* heldWrite;
      const desk = yield* setup(held);
      const writing = yield* Effect.forkChild(desk.report("writing", "writing"));
      yield* held.started;
      const leaves = yield* Effect.forkChild(desk.report("leaves", "leaves"));
      const stays = yield* Effect.forkChild(desk.report("stays", "stays"));
      yield* Effect.sleep("50 millis");
      yield* Fiber.interrupt(leaves);
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(writing));
      yield* Effect.sleep("50 millis");
      yield* held.release;
      yield* Fiber.join(interrupted);
      yield* Fiber.join(stays);
      const expected = { writing: "writing", stays: "stays" };
      expect(texts(yield* desk.onDisk)).toEqual(expected);
      expect(texts(yield* desk.now)).toEqual(expected);
    }),
  ));

test("a write that fails once is made again", () =>
  run(
    Effect.gen(function* () {
      const desk = yield* setup({ beforeWrite: (count) => Effect.succeed(count > 1) });
      expect(yield* desk.report("chat", "said")).toBe(true);
      expect(texts(yield* desk.onDisk)).toEqual({ chat: "said" });
    }),
  ));

test("an agent hears about a report that wasn't saved, and the next one works", () =>
  run(
    Effect.gen(function* () {
      const desk = yield* setup({ beforeWrite: (count) => Effect.succeed(count > 2) });
      expect(yield* desk.report("lost", "lost")).toBe(false);
      expect(yield* desk.now).toEqual({});
      expect(yield* desk.report("kept", "kept")).toBe(true);
      expect(texts(yield* desk.onDisk)).toEqual({ kept: "kept" });
    }),
  ));

test("answers are read four at a time, and a failed chat's history not at all", () =>
  run(
    Effect.gen(function* () {
      const read: Array<string> = [];
      let reading = 0;
      let most = 0;
      const desk = yield* setup({
        messages: (id) =>
          Effect.gen(function* () {
            read.push(id);
            most = Math.max(most, ++reading);
            yield* Effect.sleep("10 millis");
            reading--;
            return [
              { role: "assistant", text: "an earlier answer" },
              { role: "assistant", text: `answer of ${id}` },
              { role: "user", text: "thanks" },
            ];
          }),
      });
      const ids = Array.from({ length: 20 }, (_, index) => `chat-${index}`);
      yield* desk.finish([finished("failed", "Out of credits"), ...ids.map((id) => finished(id))]);
      yield* desk.until((reports) => Object.keys(reports).length === 21);
      expect(texts(yield* desk.onDisk)).toEqual({
        failed: "Out of credits",
        ...Object.fromEntries(ids.map((id) => [id, `answer of ${id}`])),
      });
      expect(read.toSorted()).toEqual(ids.toSorted());
      expect(most).toBe(4);
    }),
  ));

test("a newer report replaces an answer that is still being read", () =>
  run(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const desk = yield* setup({
        messages: (id) =>
          id === "slow"
            ? Effect.andThen(Deferred.succeed(reading, undefined), Effect.never)
            : Effect.succeed([{ role: "assistant", text: "done" }]),
      });
      yield* desk.finish([finished("slow")]);
      yield* Deferred.await(reading);
      expect(yield* desk.report("slow", "on to the next part")).toBe(true);
      // The slow chat no longer holds up the others.
      yield* desk.finish([finished("next")]);
      yield* desk.until((reports) => reports.next !== undefined);
      expect(texts(yield* desk.onDisk)).toEqual({ slow: "on to the next part", next: "done" });
    }),
  ));

test("a browser gets every report first, then what changed", () =>
  run(
    Effect.gen(function* () {
      const [a, b, c] = ["a", "b", "c"].map((text) => ({ text, at: LONG_AGO }));
      const frames = yield* toFrames(
        Stream.make<Array<Reports>>({ a, b }, { a: { ...a }, b: c }, { a }, { c }, {}),
      ).pipe(Stream.runCollect);
      expect(frames).toEqual([
        [{ a, b }, 0],
        [[{ b: c }, []], 1],
        [[{}, ["b"]], 2],
        // Nothing is left of the last, so it starts over.
        [{ c }, 3],
        [{}, 4],
      ]);
    }),
  ));
