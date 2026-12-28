import * as UI from "@alchemy.run/t3code/UI";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  Api,
  defaults,
  isReportDelta,
  isReportFrame,
  type Preferences,
  type PreferencesChange,
  type Reports,
} from "./Api.ts";

const make = Effect.gen(function* () {
  const t3 = yield* UI.Client;
  const api = yield* HttpApiClient.make(Api, { baseUrl: UI.apiUrl });
  const preferences = yield* SubscriptionRef.make(defaults);
  const scope = yield* Effect.scope;
  // Each PATCH returns all preferences. Apply its reply before sending the next save.
  const saving = yield* Semaphore.make(1);
  const changes = SubscriptionRef.changes(preferences) as Stream.Stream<Preferences>;
  // Share an in-flight read across reopening views, but never cache a failed read.
  const readPreferences = api.preferences().pipe(Effect.timeout("10 seconds"));
  const recheck = Effect.cachedWithTTL(readPreferences, 0);
  let pending: Effect.Success<typeof recheck> | undefined;
  const checkPreferences = Effect.gen(function* () {
    const read = pending;
    if (!read) return;
    const saved = yield* read;
    yield* SubscriptionRef.updateSome(preferences, () => {
      // A newer save may have settled while the read was in flight.
      if (read !== pending) return Option.none();
      pending = undefined;
      return Option.some(saved);
    });
  });
  // Only the initial value is the defaults object. A save can finish before this read.
  yield* api.preferences().pipe(
    Effect.flatMap((saved) =>
      SubscriptionRef.updateSome(preferences, (current) =>
        current === defaults ? Option.some(saved) : Option.none(),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  // Undefined until the server sends its first snapshot, which can be empty.
  const reports = yield* SubscriptionRef.make<Reports | undefined>(undefined);
  const gap = Symbol("Report sequence gap");
  // The first reader opens the one feed that every later reader shares.
  const wanted = yield* Latch.make();
  // A reader without any reports yet waits less for the first reconnect.
  const reconnect = Schedule.spaced("2 seconds").pipe(
    Schedule.modifyDelay(({ attempt, duration }) =>
      Effect.sync(() =>
        attempt === 1 && SubscriptionRef.getUnsafe(reports) === undefined ? "250 millis" : duration,
      ),
    ),
  );
  // Opened again when the program restarts or the connection drops.
  yield* api.reports({ query: { sequenced: "1" } }).pipe(
    Effect.flatMap((events) =>
      Stream.runForEach(Stream.zipWithIndex(events), ([frame, expected]) => {
        // Older servers ignore the new query and send only full snapshots.
        if (!isReportFrame(frame)) return SubscriptionRef.set(reports, frame);
        const [event, sequence] = frame;
        const missingSnapshot = expected === 0 && (event === null || isReportDelta(event));
        if (sequence !== expected || missingSnapshot) return Effect.fail(gap);
        if (event === null) return Effect.void;
        if (!isReportDelta(event)) return SubscriptionRef.set(reports, event);
        const [changed, removed] = event;
        return SubscriptionRef.update(reports, (current) => {
          const next = { ...current, ...changed };
          for (const id of removed) delete next[id];
          return next;
        });
      }),
    ),
    // Discard the rest of a broken stream and request a fresh snapshot immediately.
    Effect.retry({ times: 1, while: (error) => error === gap }),
    Effect.ignore,
    Effect.repeat(reconnect),
    wanted.whenOpen,
    Effect.forkScoped,
  );
  return {
    /** What each agent last said about its work, as it says it. */
    reports: SubscriptionRef.changes(reports).pipe(
      Stream.filter(Predicate.isNotUndefined),
      // A view that closes right away is interrupted at the yield and opens nothing.
      Stream.onStart(Effect.andThen(Effect.yieldNow, wanted.open)),
    ),
    // A panel can reopen before its stream subscription starts.
    currentReports: () => SubscriptionRef.getUnsafe(reports),
    // A board can reopen before its stream subscription starts.
    currentPreferences: (): Preferences | "checking" =>
      pending ? "checking" : SubscriptionRef.getUnsafe(preferences),
    // An explicit retry can still unblock another view after its button unmounts.
    checkPreferences: checkPreferences.pipe(
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.flatMap(Fiber.join),
    ),
    preferences: Stream.suspend(() => {
      if (!pending) return changes;
      let verified = false;
      return Stream.merge(
        changes,
        checkPreferences.pipe(Effect.ignore, Effect.as("unavailable" as const), Stream.fromEffect),
      ).pipe(
        // Suppress the cached replay on reopen. A confirmed save can unblock
        // the view before the read finishes, even if the read later fails.
        Stream.filter((value) => {
          if (verified) return value !== "unavailable";
          if (value === "unavailable") return pending !== undefined;
          if (pending || value !== SubscriptionRef.getUnsafe(preferences)) return false;
          verified = true;
          return true;
        }),
      );
    }),
    change: (change: PreferencesChange) =>
      saving.withPermit(
        // A canceled PATCH can still commit. Let an active save finish before
        // releasing the permit, but keep waiting edits interruptible.
        api.changePreferences({ payload: change }).pipe(
          Effect.timeout("10 seconds"),
          // A lost response can hide a committed write. Check on the next open.
          Effect.tapError((error) =>
            error._tag === "ReadOnly"
              ? Effect.void
              : Effect.flatMap(recheck, (read) => {
                  pending = read;
                  // Refresh mounted views without consuming the reopen check.
                  // This read can start before the server commits the write.
                  return readPreferences.pipe(
                    Effect.flatMap((saved) =>
                      SubscriptionRef.updateSome(preferences, () =>
                        pending === read ? Option.some(saved) : Option.none(),
                      ),
                    ),
                    Effect.ignore,
                    Effect.forkIn(scope, { startImmediately: true }),
                    Effect.asVoid,
                  );
                }),
          ),
          Effect.flatMap((saved) => {
            pending = undefined;
            return SubscriptionRef.set(preferences, saved);
          }),
          Effect.uninterruptible,
        ),
      ),
    /** Starts a chat with the standing instructions and opens it. */
    startTask: ({ environmentId, projectId }: UI.ProjectRef, task: string) =>
      Effect.gen(function* () {
        const { threadId } = yield* api.startTask({ payload: { projectId, task } });
        const thread = { environmentId, threadId };
        yield* t3.changes.pipe(
          Stream.filter(({ threads }) => threads.some((t) => t.threadId === threadId)),
          Stream.runHead,
          Effect.timeout("10 seconds"),
        );
        yield* t3.openThread(thread);
      }),
  };
});

/** Foreman's own state, shared by its board and its settings. */
export class Desk extends Context.Service<Desk, Effect.Success<typeof make>>()("Foreman/Desk") {
  static readonly layer = Layer.effect(Desk, make);
}
