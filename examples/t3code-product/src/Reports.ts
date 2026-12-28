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
import { PreventSchedulerYield } from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Reports } from "./Api.ts";

const ReportsFile = Schema.fromJsonString(Reports);
// Loading validates the whole map. Each new report is also plain JSON, so
// validate it once and avoid rebuilding every saved row on each write.
const encodeReport = Schema.encodeEffect(Reports.value);
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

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
  // Only combine distinct progress calls already waiting for the writer.
  // Each keeps its own turn if the shared write fails or is interrupted.
  type Group = Map<string, Reports[string]>;
  let waiting: Group = new Map();
  const publishing = new WeakMap<Group, { json: string; base: Reports; next: Reports }>();
  // Even a single save can be interrupted after rename. Mark the old
  // snapshot until a successful publication replaces it.
  const uncertain = new WeakSet<Reports>();
  let staging = `${file}.next`;
  const readSnapshot = Effect.suspend(() => fs.readFileString(file));
  const readGroup = Effect.gen(function* () {
    // One stalled check can fail every waiter after a successful rename.
    // Start the one retry on error or halfway through the read budget,
    // keeping the first read eligible to succeed until the shared deadline.
    const retry = yield* Deferred.make<void>();
    return yield* Effect.race(
      readSnapshot.pipe(Effect.tapError(() => Deferred.succeed(retry, undefined))),
      Deferred.await(retry).pipe(Effect.timeoutOption("125 millis"), Effect.andThen(readSnapshot)),
    );
  });
  const verify = (shared: boolean) =>
    Effect.gen(function* () {
      // An interrupted rename may still run. Remove its source before checking
      // what landed.
      yield* fs.remove(staging, { force: true });
      return yield* (shared ? readGroup : readSnapshot.pipe(Effect.retry({ times: 1 }))).pipe(
        Effect.catchCauseIf(
          (cause) =>
            cause.reasons.length > 0 &&
            cause.reasons.every(
              (reason) => reason._tag === "Fail" && reason.error.reason?._tag === "NotFound",
            ),
          () => Effect.succeed(undefined),
        ),
      );
    }).pipe(Effect.timeout("250 millis"));
  const failedChecks = new WeakMap<Group, Effect.Error<ReturnType<typeof verify>>>();
  const writeGroup = Effect.fnUntraced(function* (current: Reports, group: Group) {
    const size = group.size;
    const next = { ...current, ...Object.fromEntries(group) };
    // Discard this snapshot if a peer cancelled during encoding or writing.
    const json = yield* encodeSnapshot(next);
    yield* fs.writeFileString(staging, json);
    if (group.size !== size) return;
    publishing.set(group, { json, base: current, next });
    yield* fs.rename(staging, file);
    return next;
  });

  const save = Effect.fnUntraced(function* (
    threadId: string,
    text: string,
    at: string,
    source: "progress" | "answer",
  ) {
    yield* loaded;
    const report = yield* encodeReport({ text: text.trim().slice(0, 500), at });
    const preventYield = yield* PreventSchedulerYield;
    const commit = Effect.fnUntraced(function* (current: Reports, group?: Group) {
      // A previous waiter may already have published this exact report.
      if (current[threadId] === report) return Option.none();
      // The writer can be interrupted after rename but before publication.
      // Let the next waiter confirm the exact snapshot before replaying it.
      const pending = group && publishing.get(group);
      if (pending || uncertain.has(current)) {
        // Never overwrite an unreadable snapshot from stale memory. Share a
        // failed check so the remaining peers don't each wait for a timeout.
        const failed = group && failedChecks.get(group);
        if (failed) return yield* Effect.fail(failed);
        const saved = yield* verify(!!pending).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (group) failedChecks.set(group, error);
            }),
          ),
        );
        // Rotate only after verification succeeds. If an interrupted write
        // reopens the old path after removal, a retry can still clean it up.
        staging = `${file}.next.${crypto.randomUUID()}`;
        if (pending && saved === pending.json) return Option.some(pending.next);
        const disk =
          saved === undefined ? undefined : yield* Schema.decodeEffect(ReportsFile)(saved);
        if (group && pending) {
          // A different file can still contain committed rows. Keep previously
          // acknowledged values unless the file confirms their staged update.
          const recovered = { ...disk, ...pending.base };
          for (const id of Object.keys(pending.next)) {
            const staged = pending.next[id];
            if (staged === pending.base[id]) continue;
            const row = disk?.[id];
            if (row && row.at === staged.at && row.text === staged.text) {
              recovered[id] = staged;
            }
          }
          current = recovered;
        } else if (disk) {
          current = { ...current, ...disk };
        }
      }
      if (group && group.size > 1) {
        const saved = yield* writeGroup(current, group).pipe(
          // A cancellation can leave dozens of callers. Restage the smaller
          // group once before falling back to their individual turns.
          Effect.repeat({ times: 1, while: (next) => !next && group.size > 1 }),
          Effect.orElseSucceed(() => {
            publishing.delete(group);
            return undefined;
          }),
          Effect.ensuring(Effect.sync(() => group.clear())),
        );
        if (saved) return Option.some(saved);
      }
      const next = { ...current, [threadId]: report };
      yield* fs.writeFileString(staging, yield* encodeSnapshot(next));
      yield* fs.rename(staging, file);
      if (group && pending) publishing.delete(group);
      return Option.some(next);
    });

    // Register and enter the writer's queue in the same turn. Restore the
    // caller's scheduling policy before preparing or persisting any snapshot.
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        // Never pull a later tool call ahead of an answer or a repeated thread.
        if (source === "answer") {
          waiting = new Map();
          return;
        }
        if (waiting.size >= 64 || waiting.has(threadId)) waiting = new Map();
        waiting.set(threadId, report);
        return waiting;
      }),
      (group) =>
        SubscriptionRef.updateSomeEffect(reports, (current) => {
          if (group === waiting) waiting = new Map();
          return commit(current, group).pipe(
            Effect.provideService(PreventSchedulerYield, preventYield),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                uncertain.add(current);
              }),
            ),
          );
        }),
      (group) =>
        Effect.sync(() => {
          group?.delete(threadId);
        }),
    ).pipe(Effect.provideService(PreventSchedulerYield, true));
  });

  yield* T3Code.tools(
    McpServer.toolkit(Tools).pipe(
      Layer.provide(
        Tools.toLayer({
          report_progress: Effect.fnUntraced(function* ({ text }) {
            const { threadId } = yield* T3Code.Caller;
            if (!threadId) return "Nobody can see this report. Carry on with the task.";
            yield* Effect.orDie(
              save(threadId, text, DateTime.formatIso(yield* DateTime.now), "progress"),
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

  const keepAnswers = t3.threadChanges.pipe(
    Stream.runForEach(({ thread }) =>
      Effect.gen(function* () {
        // Also an answer from while the program restarted, but none twice.
        const known = (yield* SubscriptionRef.get(reports))[thread.id];
        if (!thread.finishedAt || thread.finishedAt <= (known?.at ?? "")) return;
        const answer = (yield* t3.messages(thread.id)).findLast(({ role }) => role === "assistant");
        const text = thread.error ?? answer?.text;
        if (text) yield* save(thread.id, text, thread.finishedAt, "answer");
      }).pipe(Effect.catch((error) => Effect.logWarning("Couldn't save a report", error))),
    ),
  );
  const host = yield* ServerHost;
  yield* host.run(Effect.orDie(Effect.andThen(loaded, keepAnswers)));

  return SubscriptionRef.changes(reports);
});
