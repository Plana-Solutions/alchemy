import * as T3Code from "@alchemy.run/t3code";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { McpServer, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
  // Each worker reads one distinct chat. Only a committed progress report
  // can release a worker whose history is no longer needed.
  const reading = new Map<string, { at: string; covered: Deferred.Deferred<void> }>();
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

  // The caller can be interrupted as soon as the report is published. Check
  // what actually committed even on interruption, without shielding file I/O.
  const releaseCovered = Effect.fnUntraced(function* (threadId: string) {
    const history = reading.get(threadId);
    if (!history) return;
    const saved = (yield* SubscriptionRef.get(reports))[threadId];
    if (saved && history.at <= saved.at) yield* Deferred.succeed(history.covered, undefined);
  });

  yield* T3Code.tools(
    McpServer.toolkit(Tools).pipe(
      Layer.provide(
        Tools.toLayer({
          report_progress: Effect.fnUntraced(function* ({ text }) {
            const { threadId } = yield* T3Code.Caller;
            if (!threadId) return "Nobody can see this report. Carry on with the task.";
            const at = DateTime.formatIso(yield* DateTime.now);
            yield* save([{ threadId, text, at }], "progress").pipe(
              Effect.ensuring(releaseCovered(threadId)),
              Effect.orDie,
            );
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
  const readAnswer = (thread: T3Code.ServerThread, index = 0) =>
    Effect.gen(function* () {
      if (!thread.finishedAt) return;
      const covered = yield* Deferred.make<void>();
      reading.set(thread.id, { at: thread.finishedAt, covered });
      // Also an answer from while the program restarted, but none twice.
      const known = (yield* SubscriptionRef.get(reports))[thread.id];
      if (thread.finishedAt <= (known?.at ?? "")) return;
      const messages = yield* Effect.raceFirst(t3.messages(thread.id), Deferred.await(covered));
      if (!messages) return;
      const answer = messages.findLast(({ role }) => role === "assistant");
      const text = thread.error ?? answer?.text;
      if (text) return { threadId: thread.id, text, at: thread.finishedAt, index };
    }).pipe(Effect.ensuring(Effect.sync(() => reading.delete(thread.id))), Effect.catch(warn));

  const saveAnswer = (answer: Update) => save([answer], "answer").pipe(Effect.catch(warn));
  const retryAnswers = Effect.fnUntraced(function* (answers: readonly Update[]) {
    for (const answer of answers) {
      // Progress can cover a later retry while an earlier one is writing.
      // Skip the wait for the writer in that case. Save still checks under the lock.
      const saved = (yield* SubscriptionRef.get(reports))[answer.threadId];
      if (answer.at > (saved?.at ?? "")) yield* saveAnswer(answer);
    }
  });
  const saveBatch = (answers: readonly Update[]) =>
    save(answers, "answer").pipe(
      // Retry a transient failure as a batch before isolating individual reports.
      Effect.retry({ times: 1 }),
      Effect.catch(() => retryAnswers(answers)),
    );

  const catchUp = Effect.fnUntraced(function* (threads: T3Code.ServerThread[]) {
    if (threads.length === 1) {
      const answer = yield* readAnswer(threads[0]);
      if (answer) yield* saveAnswer(answer);
      return;
    }
    // A faster chat can reach the writer alone and take a transient failure
    // ahead of a slower peer. Allow one such retry per group.
    let retriedSingle = false;
    yield* Stream.fromArray(threads).pipe(
      Stream.mapEffect(readAnswer, { concurrency: 4, unordered: true }),
      Stream.filter((answer): answer is Update & { index: number } => !!answer),
      // Restore input order among ready answers without waiting for a slow chat.
      // Limit how many reports a failed write can send through individual retries.
      Stream.buffer({ capacity: 16 }),
      Stream.runForEachArray((answers) => {
        if (answers.length > 1) return saveBatch(answers.toSorted((a, b) => a.index - b.index));
        if (retriedSingle) return saveAnswer(answers[0]);
        return save(answers, "answer").pipe(
          Effect.catch(() => {
            retriedSingle = true;
            return saveAnswer(answers[0]);
          }),
        );
      }),
    );
  });

  const keepAnswers = t3.threadChanges.pipe(
    Stream.runForEachArray((changes) =>
      Effect.gen(function* () {
        let current = yield* SubscriptionRef.get(reports);
        const pending = new Map<string, T3Code.ServerThread>();
        for (const { thread } of changes) {
          if (!thread.finishedAt || thread.finishedAt <= (current[thread.id]?.at ?? "")) continue;
          // Finish the previous occurrence before reading the same chat again.
          if (pending.has(thread.id)) {
            yield* catchUp([...pending.values()]);
            pending.clear();
            // The previous answer or a progress call may now cover this change.
            // Only keep it pending if it still needs a report.
            current = yield* SubscriptionRef.get(reports);
            if (thread.finishedAt <= (current[thread.id]?.at ?? "")) continue;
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
