import { expect, test } from "bun:test";
import * as UI from "@alchemy.run/t3code/UI";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { defaults, type Preferences, type Reports } from "../src/Api.ts";
import { Desk } from "../src/Desk.ts";

const at = "2020-01-01T00:00:00.000Z";
const json = (body: unknown, status = 200) => Effect.succeed(Response.json(body, { status }));

/** Sends the events and stays open, as the program does. */
const events = (...data: ReadonlyArray<unknown>) =>
  new Response(
    new ReadableStream({
      start: (controller) => {
        const text = data.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
        controller.enqueue(new TextEncoder().encode(text));
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

interface Server {
  readonly read?: () => Effect.Effect<Response>;
  readonly change?: () => Effect.Effect<Response>;
  /** Answers each connection for reports in turn. */
  readonly reports?: ReadonlyArray<Response>;
}

const withDesk = <A, E>(
  { read = () => json(defaults), change = () => json(defaults), reports = [] }: Server,
  use: (desk: Desk["Service"], connections: () => number) => Effect.Effect<A, E>,
): Promise<A> => {
  let connections = 0;
  // Handle the same relative URLs as the browser, after the API adds its prefix.
  const http = HttpClient.makeWith(
    (pending) =>
      Effect.flatMap(pending, (request) =>
        Effect.gen(function* () {
          const answer = request.url.endsWith("/reports")
            ? Effect.sync(() => reports[connections++] ?? events([{}, 0]))
            : request.method === "GET"
              ? read()
              : change();
          return HttpClientResponse.fromWeb(request, yield* answer);
        }),
      ),
    Effect.succeed,
  );
  return Effect.gen(function* () {
    return yield* use(yield* Desk, () => connections);
  }).pipe(
    Effect.provide(
      Desk.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.succeed(UI.Client, {} as UI.Client["Service"]),
          ),
        ),
      ),
    ),
    Effect.runPromise,
  );
};

const first = <A>(stream: Stream.Stream<A>, matches: (value: A) => boolean = () => true) =>
  stream.pipe(
    Stream.filter(matches),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    // Shorter than the two seconds before a normal reconnect.
    Effect.timeout("1500 millis"),
  );

const said = (text: string): Reports[string] => ({ text, at });

test("adds what changed to the reports and takes away what is gone", () =>
  withDesk(
    {
      reports: [
        events([{ a: said("a"), b: said("b"), c: said("c") }, 0], [[{ a: said("new") }, ["b"]], 1]),
      ],
    },
    (desk) =>
      Effect.gen(function* () {
        const latest = yield* first(desk.reports, ({ a }) => a?.text === "new");
        expect(latest).toEqual({ a: said("new"), c: said("c") });
      }),
  ));

test.each([
  [
    "a change is missing",
    [
      [{ a: said("a") }, 0],
      [[{ b: said("b") }, []], 2],
    ],
  ],
  [
    "only the last change is missing",
    [
      [{ a: said("a") }, 0],
      [null, 2],
    ],
  ],
  ["the first reports are missing", [[[{ a: said("a") }, []], 0]]],
])("asks for every report again when %s", (_, broken) =>
  withDesk(
    { reports: [events(...broken), events([{ fresh: said("fresh") }, 0])] },
    (desk, connections) =>
      Effect.gen(function* () {
        const latest = yield* first(desk.reports, ({ fresh }) => fresh !== undefined);
        expect(latest).toEqual({ fresh: said("fresh") });
        expect(connections()).toBe(2);
      }),
  ),
);

test("reads the full reports of a program from before", () =>
  withDesk({ reports: [events({ a: said("a") }, { b: said("b") })] }, (desk) =>
    Effect.gen(function* () {
      expect(yield* first(desk.reports, ({ b }) => b !== undefined)).toEqual({ b: said("b") });
    }),
  ));

test("asks for reports once a view reads them, and once for all views", () =>
  withDesk(
    { reports: [events([{ a: said("a") }, 0], [[{ b: said("b") }, []], 1])] },
    (desk, connections) =>
      Effect.gen(function* () {
        yield* first(desk.preferences);
        yield* Effect.sleep("50 millis");
        expect(connections()).toBe(0);
        expect(desk.currentReports()).toBeUndefined();

        const both = first(desk.reports, ({ b }) => b !== undefined);
        const all = { a: said("a"), b: said("b") };
        expect(yield* Effect.all([both, both], { concurrency: "unbounded" })).toEqual([all, all]);
        // Every view has closed. The next one draws what is there without asking again.
        expect(desk.currentReports()).toEqual(all);
        expect(yield* first(desk.reports)).toEqual(all);
        yield* Effect.sleep("50 millis");
        expect(connections()).toBe(1);
      }),
  ));

test("a view that closes right away asks for no reports", () =>
  withDesk({ reports: [events([{ a: said("a") }, 0])] }, (desk, connections) =>
    Effect.gen(function* () {
      const view = Effect.runFork(Stream.runDrain(desk.reports));
      yield* Fiber.interrupt(view);
      yield* Effect.sleep("50 millis");
      expect(connections()).toBe(0);
      // The next view still gets them.
      expect(yield* first(desk.reports)).toEqual({ a: said("a") });
      expect(connections()).toBe(1);
    }),
  ));

test("has no reports until the program answers", () =>
  withDesk({ reports: [events()] }, (desk) =>
    Effect.gen(function* () {
      const waiting = yield* Effect.exit(first(desk.reports).pipe(Effect.timeout("50 millis")));
      expect(waiting._tag).toBe("Failure");
      expect(desk.currentReports()).toBeUndefined();
    }),
  ));

test("soon asks again when the first connection fails", () =>
  withDesk(
    { reports: [new Response(null, { status: 503 }), events([{}, 0])] },
    (desk, connections) =>
      Effect.gen(function* () {
        expect(yield* first(desk.reports)).toEqual({});
        expect(desk.currentReports()).toEqual({});
        expect(connections()).toBe(2);
      }),
  ));

test("a late first read doesn't undo a save", () => {
  const saved: Preferences = { instructions: "saved", showDone: false };
  const late = Deferred.makeUnsafe<void>();
  return withDesk(
    {
      read: () => Effect.andThen(Deferred.await(late), json(defaults)),
      change: () => json(saved),
    },
    (desk) =>
      Effect.gen(function* () {
        yield* desk.change({ showDone: false });
        yield* Deferred.succeed(late, undefined);
        yield* Effect.sleep("50 millis");
        // What a board draws first when it is opened again.
        expect(desk.currentPreferences()).toEqual(saved);
      }),
  );
});

test("sends one save at a time", () => {
  let [active, most, sent] = [0, 0, 0];
  return withDesk(
    {
      change: () =>
        Effect.gen(function* () {
          most = Math.max(most, ++active);
          yield* Effect.sleep("20 millis");
          active--;
          return Response.json({ instructions: String(++sent), showDone: true });
        }),
    },
    (desk) =>
      Effect.gen(function* () {
        yield* Effect.forEach(["a", "b", "c"], (instructions) => desk.change({ instructions }), {
          concurrency: "unbounded",
        });
        expect(most).toBe(1);
        expect(desk.currentPreferences()).toEqual({ instructions: "3", showDone: true });
      }),
  );
});

test("checks what is saved after a save without an answer", () => {
  const stored: Preferences = { instructions: "stored", showDone: false };
  let works = true;
  return withDesk(
    {
      read: () => (works ? json(stored) : Effect.succeed(new Response(null, { status: 503 }))),
      change: () => Effect.succeed(new Response(null, { status: 503 })),
    },
    (desk) =>
      Effect.gen(function* () {
        yield* first(
          desk.preferences,
          (value) => value !== "unavailable" && value.instructions === "stored",
        );
        works = false;
        yield* Effect.flip(desk.change({ showDone: true }));
        expect(desk.currentPreferences()).toBe("checking");
        // A view that opens now shows neither old settings nor the defaults.
        expect(yield* first(desk.preferences as Stream.Stream<unknown>)).toBe("unavailable");
        const open = yield* Effect.forkChild(
          first(desk.preferences as Stream.Stream<unknown>, (value) => value !== "unavailable"),
        );
        yield* Effect.sleep("50 millis");
        works = true;
        yield* desk.checkPreferences;
        expect(yield* Fiber.join(open)).toEqual(stored);
        expect(desk.currentPreferences()).toEqual(stored);
      }),
  );
});
