import * as T3Code from "@alchemy.run/t3code";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { McpServer, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Reports } from "./Api.ts";
import { writeWhole } from "./writeWhole.ts";

const ReportsFile = Schema.fromJsonString(Reports);
type Update = { threadId: string; text: string; at: string };

const Report = Tool.make("report_progress", {
  description: "Tells the person who gave you the task how it is going, in one or two sentences.",
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.String,
  dependencies: [T3Code.Caller],
});
const Tools = Toolkit.make(Report);

/**
 * What each agent last said about its work, kept across restarts. An agent
 * reports by itself with a tool, and its answer is the report once it is done.
 */
export const makeReports = Effect.gen(function* () {
  const t3 = yield* T3Code.Client;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* T3Code.DataDirectory, "reports.json");

  const reports = yield* SubscriptionRef.make<Reports>({});
  // Once, before the first report is added. The folder exists only when the app runs.
  const loaded = yield* Effect.cached(
    Effect.gen(function* () {
      if (!(yield* fs.exists(file))) return;
      const saved = yield* Schema.decodeEffect(ReportsFile)(yield* fs.readFileString(file));
      yield* SubscriptionRef.set(reports, saved);
    }),
  );
  const save = Effect.fnUntraced(function* (
    updates: readonly Update[],
    source: "progress" | "answer",
  ) {
    yield* loaded;
    yield* SubscriptionRef.updateSomeEffect(reports, (current) =>
      Effect.gen(function* () {
        // A tool call may have saved newer progress while we fetched the answer.
        const fresh = updates.filter(
          ({ threadId, at }) => source === "progress" || at > (current[threadId]?.at ?? ""),
        );
        if (!fresh.length) return Option.none();
        const next = {
          ...current,
          ...Object.fromEntries(
            fresh.map(({ threadId, text, at }) => [
              threadId,
              { text: text.trim().slice(0, 500), at },
            ]),
          ),
        };
        yield* writeWhole(fs, file, yield* Schema.encodeEffect(ReportsFile)(next));
        return Option.some(next);
      }),
    );
  });

  yield* T3Code.tools(
    McpServer.toolkit(Tools).pipe(
      Layer.provide(
        Tools.toLayer({
          report_progress: Effect.fnUntraced(function* ({ text }) {
            const { threadId } = yield* T3Code.Caller;
            if (!threadId) return "Nobody can see this report. Carry on with the task.";
            const at = DateTime.formatIso(yield* DateTime.now);
            yield* Effect.orDie(save([{ threadId, text, at }], "progress"));
            return "The report is saved. Carry on with the task.";
          }),
        }),
      ),
    ),
    {
      instructions:
        "The person who gave you the task follows it on a board. Call report_progress before you begin, however small the task is, whenever you move on to another part, and when something holds you up.",
    },
  );

  const warn = (error: unknown) => Effect.logWarning("Couldn't save a report", error);
  const readAnswer = (thread: T3Code.ServerThread) =>
    Effect.gen(function* () {
      // Also an answer from while the program restarted, but none twice.
      const known = (yield* SubscriptionRef.get(reports))[thread.id];
      if (!thread.finishedAt || thread.finishedAt <= (known?.at ?? "")) return;
      const answer = (yield* t3.messages(thread.id)).findLast(({ role }) => role === "assistant");
      const text = thread.error ?? answer?.text;
      if (text) return { threadId: thread.id, text, at: thread.finishedAt };
    }).pipe(Effect.catch(warn));

  const saveAnswers = (answers: readonly Update[]) =>
    save(answers, "answer").pipe(
      Effect.catch((error) =>
        answers.length === 1
          ? warn(error)
          : // Isolate a failed write so one bad report can't discard the rest.
            Effect.forEach(answers, (answer) => save([answer], "answer").pipe(Effect.catch(warn)), {
              discard: true,
            }),
      ),
    );

  const catchUp = Effect.fnUntraced(function* (threads: T3Code.ServerThread[]) {
    if (threads.length === 1) {
      const answer = yield* readAnswer(threads[0]);
      if (answer) yield* saveAnswers([answer]);
      return;
    }
    yield* Stream.fromArray(threads).pipe(
      Stream.mapEffect(readAnswer, { concurrency: 8, unordered: true }),
      Stream.filter((answer): answer is Update => !!answer),
      // Drain only answers already available. Never wait for a full batch or
      // hold the file lock while reading a slow chat.
      Stream.buffer({ capacity: 32 }),
      Stream.runForEachArray(saveAnswers),
    );
  });

  const keepAnswers = t3.threadChanges.pipe(
    Stream.runForEachArray((changes) =>
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(reports);
        const pending = new Map<string, T3Code.ServerThread>();
        for (const { thread } of changes) {
          if (!thread.finishedAt || thread.finishedAt <= (current[thread.id]?.at ?? "")) continue;
          // Finish the previous occurrence before reading the same chat again.
          if (pending.has(thread.id)) {
            yield* catchUp([...pending.values()]);
            pending.clear();
          }
          pending.set(thread.id, thread);
        }
        if (pending.size) yield* catchUp([...pending.values()]);
      }),
    ),
  );
  const host = yield* ServerHost;
  yield* host.run(Effect.orDie(Effect.andThen(loaded, keepAnswers)));

  return SubscriptionRef.changes(reports);
});
