import * as UI from "@alchemy.run/t3code/UI";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Api, defaults, type Preferences, type PreferencesChange, type Reports } from "./Api.ts";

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
  const reports = yield* SubscriptionRef.make<Reports>({});
  // Opened again when the program restarts or the connection drops.
  yield* api
    .reports()
    .pipe(
      Effect.flatMap(Stream.runForEach((latest) => SubscriptionRef.set(reports, latest))),
      Effect.ignore,
      Effect.repeat(Schedule.spaced("2 seconds")),
      Effect.forkScoped,
    );
  return {
    /** What each agent last said about its work, as it says it. */
    reports: SubscriptionRef.changes(reports) as Stream.Stream<Reports>,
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
