import * as UI from "@alchemy.run/t3code/UI";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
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
  // The board works on the defaults until the program answers.
  yield* api.preferences().pipe(
    Effect.flatMap((saved) => SubscriptionRef.set(preferences, saved)),
    Effect.ignore,
    Effect.forkScoped,
  );
  const reports = yield* SubscriptionRef.make<Reports>({});
  const gap = Symbol("Report sequence gap");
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
    Effect.repeat(Schedule.spaced("2 seconds")),
    Effect.forkScoped,
  );
  return {
    /** What each agent last said about its work, as it says it. */
    reports: SubscriptionRef.changes(reports) as Stream.Stream<Reports>,
    preferences: SubscriptionRef.changes(preferences) as Stream.Stream<Preferences>,
    change: (change: PreferencesChange) =>
      Effect.flatMap(api.changePreferences({ payload: change }), (saved) =>
        SubscriptionRef.set(preferences, saved),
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
