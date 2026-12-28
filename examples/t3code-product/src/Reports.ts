import * as T3Code from "@alchemy.run/t3code";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { McpServer, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type ReportDelta, Reports } from "./Api.ts";
import { writeWhole } from "./writeWhole.ts";

const ReportsFile = Schema.fromJsonString(Reports);
// Every row is typed or was checked when it was loaded, so a write doesn't check them all again.
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface Update {
  readonly threadId: string;
  readonly text: string;
  readonly at: string;
  /** An answer never replaces a newer report. What an agent says by itself always counts. */
  readonly from: "progress" | "answer";
}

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

  const commit = Effect.fnUntraced(function* (updates: ReadonlyArray<Update>) {
    const current = yield* SubscriptionRef.get(reports);
    const rows = new Map<string, Reports[string]>();
    for (const { threadId, text, at, from } of updates) {
      const known = rows.get(threadId) ?? current[threadId];
      if (from === "answer" && at <= (known?.at ?? "")) continue;
      rows.set(threadId, { text: text.trim().slice(0, 500), at });
    }
    if (rows.size === 0) return;
    const next: Reports = { ...current, ...Object.fromEntries(rows) };
    yield* writeWhole(fs, file, yield* encodeFile(next)).pipe(Effect.retry({ times: 1 }));
    yield* SubscriptionRef.set(reports, next);
  });
  interface Save {
    readonly updates: ReadonlyArray<Update>;
    exit?: Exit.Exit<void, Effect.Error<ReturnType<typeof commit>>>;
  }
  const writing = yield* Semaphore.make(1);
  let waiting: ReadonlyArray<Save> = [];
  // One write for every save that waits. It can't be interrupted, so the file
  // and the board never disagree, and an agent that leaves doesn't undo the others.
  const flush = Effect.gen(function* () {
    const group = waiting;
    waiting = [];
    const exit = yield* Effect.exit(commit(group.flatMap(({ updates }) => updates)));
    for (const queued of group) queued.exit = exit;
    return yield* exit;
  }).pipe(Effect.uninterruptible);
  const save = Effect.fnUntraced(function* (updates: ReadonlyArray<Update>) {
    yield* loaded;
    const own: Save = { updates };
    yield* Effect.suspend(() => {
      waiting = [...waiting, own];
      return writing.withPermit(Effect.suspend(() => own.exit ?? flush));
    }).pipe(
      // Whoever leaves before the write takes the report along.
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          waiting = waiting.filter((queued) => queued !== own);
        }),
      ),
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
            yield* Effect.orDie(save([{ threadId, text, at, from: "progress" }]));
            return "The report is saved. Carry on with the task.";
          }),
        }),
      ),
    ),
    {
      // Reports only need the chat.
      resolveProject: false,
      instructions:
        "The person who gave you the task follows it on a board. Call report_progress before you begin, however small the task is, whenever you move on to another part, and when something holds you up.",
    },
  );

  const warn = (error: unknown) => Effect.logWarning("Couldn't save a report", error);
  const readAnswer = Effect.fnUntraced(function* ({ id, error, finishedAt }: T3Code.ServerThread) {
    if (!finishedAt) return;
    const isCovered = (saved: Reports) => finishedAt <= (saved[id]?.at ?? "");
    if (isCovered(yield* SubscriptionRef.get(reports))) return;
    const last = Effect.map(t3.messages(id), (messages) =>
      messages.findLast(({ role }) => role === "assistant"),
    );
    // A newer report makes the answer useless, so don't wait for a slow chat.
    const covered = SubscriptionRef.changes(reports).pipe(
      Stream.filter(isCovered),
      Stream.runHead,
      Effect.as(undefined),
    );
    const text = error ?? (yield* Effect.raceFirst(last, covered))?.text;
    if (!text) return;
    const answer: Update = { threadId: id, text, at: finishedAt, from: "answer" };
    return answer;
  });
  const keepAnswers = t3.threadChanges.pipe(
    Stream.runForEachArray((changes) => {
      // Also answers from while the program restarted. Only the last of each chat counts.
      const finished = new Map<string, T3Code.ServerThread>();
      for (const { thread } of changes) if (thread.finishedAt) finished.set(thread.id, thread);
      return Stream.fromIterable(finished.values()).pipe(
        Stream.mapEffect((thread) => readAnswer(thread).pipe(Effect.catch(warn)), {
          concurrency: 4,
          unordered: true,
        }),
        Stream.filter((answer): answer is Update => answer !== undefined),
        // Answers that arrive during a write share the next one.
        Stream.buffer({ capacity: 16 }),
        Stream.runForEachArray((answers) => save(answers).pipe(Effect.catch(warn))),
      );
    }),
  );
  const host = yield* ServerHost;
  yield* host.run(Effect.orDie(Effect.andThen(loaded, keepAnswers)));

  return SubscriptionRef.changes(reports);
});

const reportUpdate = (previous: Reports, current: Reports): Reports | ReportDelta => {
  const ids = Object.keys(current);
  const changed = ids.filter((id) => {
    const [before, after] = [previous[id], current[id]];
    return before !== after && (before?.at !== after.at || before.text !== after.text);
  });
  // When nothing carries over, a snapshot also clears any removals for free.
  if (changed.length === ids.length) return current;
  const removed = Object.keys(previous).filter((id) => !Object.hasOwn(current, id));
  return [Object.fromEntries(changed.map((id) => [id, current[id]])), removed];
};

/** Numbers what one browser is sent: every report first, then only what changed since. */
export const toFrames = (reports: Stream.Stream<Reports>) =>
  reports.pipe(
    Stream.zipWithPrevious,
    Stream.map(([previous, current]) =>
      Option.isNone(previous) ? current : reportUpdate(previous.value, current),
    ),
    // Without these the browser wouldn't notice that the last change got lost.
    Stream.merge(Stream.tick("20 seconds").pipe(Stream.drop(1), Stream.as(null)), {
      haltStrategy: "left",
    }),
    Stream.zipWithIndex,
  );
