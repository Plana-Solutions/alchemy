/**
 * Takes an agent's messages to the tools of the app's program. T3 Code hands it
 * to agents as an MCP server on stdin and stdout, the only kind every agent can
 * start, and it passes each message on over HTTP. Every agent session runs one.
 */

import * as http from "node:http";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { THREAD_HEADER, TOOLS_TOKEN_ENV, TOOLS_URL_ENV } from "./AppDirectory.ts";

interface Message {
  /** Missing on a notification, which gets no reply. */
  readonly id?: string | number;
  /** Missing on a reply to the program. */
  readonly method?: string;
  readonly [key: string]: unknown;
}

class PostError extends Data.TaggedError("T3Code.RelayPostError")<{
  readonly refused: boolean;
  readonly cause: unknown;
}> {}

class RelayError extends Data.TaggedError("T3Code.RelayError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** How long a message waits for the program, which may be starting again. */
const PROGRAM_WAIT = Duration.millis(10_000);
const RETRY_DELAY = Duration.millis(200);
const SESSION_HEADER = "mcp-session-id";
const LOST = "Lost the connection to the app. The call may have run.";
const INITIALIZED: Message = { jsonrpc: "2.0", method: "notifications/initialized" };

const MessageFromJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const decodeMessage = (line: string): Option.Option<Message> =>
  Schema.decodeOption(MessageFromJson)(line).pipe(
    Option.filter(
      (record): record is Message =>
        (record.id === undefined ||
          Predicate.isString(record.id) ||
          Predicate.isNumber(record.id)) &&
        (record.method === undefined || Predicate.isString(record.method)),
    ),
  );

const write = (message: object) =>
  Effect.sync(() => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  });

const succeeded = ({ statusCode }: http.IncomingMessage) =>
  statusCode !== undefined && statusCode >= 200 && statusCode < 300;

interface SessionState {
  readonly id: string | undefined;
  readonly changed: Deferred.Deferred<string | undefined>;
}

const main = Effect.gen(function* () {
  const url = yield* Config.String(TOOLS_URL_ENV);
  const token = yield* Config.String(TOOLS_TOKEN_ENV).pipe(Config.withDefault(""));
  // T3 Code gives it to the agent's process, and most agents pass it on.
  const thread = yield* Config.option(Config.String("T3CODE_THREAD_ID"));
  const stdio = yield* Stdio.Stdio;

  /** What the agent opened its session with, to open another after a restart. */
  const initializeRef = yield* Ref.make<Message | undefined>(undefined);
  const initialChanged = yield* Deferred.make<string | undefined>();
  const sessionRef = yield* Ref.make<SessionState>({
    id: undefined,
    changed: initialChanged,
  });
  const renewalLock = yield* Semaphore.make(1);
  const pending = yield* FiberSet.make<void, never>();

  /** Scoped, interruptible POST on a connection of its own, so ECONNREFUSED means nothing was sent. */
  const post = (
    message: Message,
    session: string | undefined,
  ): Effect.Effect<http.IncomingMessage, PostError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.callback<http.IncomingMessage, PostError>((resume) => {
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session && { [SESSION_HEADER]: session }),
          ...(Option.isSome(thread) && { [THREAD_HEADER]: thread.value }),
        };
        const req = http
          .request(url, { method: "POST", agent: false, headers }, (response) => {
            resume(Effect.succeed(response));
          })
          .on("error", (error: NodeJS.ErrnoException) => {
            resume(
              Effect.fail(new PostError({ refused: error.code === "ECONNREFUSED", cause: error })),
            );
          });
        req.end(JSON.stringify(message));
        return Effect.sync(() => {
          req.destroy();
        });
      }),
      (response) =>
        Effect.sync(() => {
          if (!response.destroyed) response.destroy();
        }),
    );

  /** A refused call can retry sooner if another message reopens its session. */
  const waitForRenewal = Effect.fnUntraced(function* (used: string) {
    const state = yield* Ref.get(sessionRef);
    if (state.id !== used) return state.id ?? used;
    const next = yield* Deferred.await(state.changed).pipe(Effect.timeoutOption(RETRY_DELAY));
    return Option.getOrElse(next, () => used) ?? used;
  });

  /** Sends a message again while the program is down, but not a call that may have run. */
  const deliver = Effect.fnUntraced(function* (
    message: Message,
    initialSession: string | undefined,
  ) {
    const usedRef = yield* Ref.make(initialSession);
    const waitedRef = yield* Ref.make(false);

    const attempt = Effect.gen(function* () {
      yield* Ref.set(waitedRef, false);
      const used = yield* Ref.get(usedRef);
      return yield* post(message, used).pipe(
        Effect.map((response) => ({ response, used })),
        Effect.tapError((error) =>
          Effect.gen(function* () {
            if (error.refused && used && message.method === "tools/call") {
              const next = yield* waitForRenewal(used);
              yield* Ref.set(usedRef, next);
              yield* Ref.set(waitedRef, true);
            }
          }),
        ),
      );
    });

    const retrySchedule = Schedule.spaced(RETRY_DELAY).pipe(
      Schedule.modifyDelay(({ duration }) =>
        Ref.get(waitedRef).pipe(Effect.map((waited) => (waited ? Duration.zero : duration))),
      ),
    );

    return yield* attempt.pipe(
      Effect.retry({
        while: (error) => error.refused || message.method !== "tools/call",
        schedule: retrySchedule,
      }),
      Effect.mapError((error) =>
        !error.refused && message.method === "tools/call"
          ? new RelayError({ message: LOST, cause: error.cause })
          : new RelayError({
              message: "The app's server program is not running",
              cause: error.cause,
            }),
      ),
      Effect.timeoutOrElse({
        duration: PROGRAM_WAIT,
        orElse: () => new RelayError({ message: "The app's server program is not running" }),
      }),
    );
  });

  const setSession = Effect.fnUntraced(function* (next: string | undefined, wakePrevious: boolean) {
    const freshChanged = yield* Deferred.make<string | undefined>();
    const previous = yield* Ref.getAndSet(sessionRef, { id: next, changed: freshChanged });
    if (wakePrevious && next && next !== previous.id) {
      // Give the renewing request a head start on a potentially large burst.
      yield* Effect.sleep("2 millis").pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const current = yield* Ref.get(sessionRef);
            if (current.id === next) {
              yield* Deferred.succeed(previous.changed, next);
            }
          }),
        ),
        Effect.forkScoped,
      );
    }
  });

  const start = Effect.fnUntraced(function* (message: Message) {
    const { response } = yield* deliver(message, undefined);
    const header = response.headers[SESSION_HEADER];
    const next = typeof header === "string" ? header : undefined;
    yield* setSession(next, false);
    return { response, session: next };
  });

  /** Opens a session with a program that has started again, once for all that wait. */
  const renew = (lost: string) =>
    renewalLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(sessionRef);
        const initialize = yield* Ref.get(initializeRef);
        if (current.id !== lost || !initialize) return;
        const next = yield* Effect.scoped(
          Effect.gen(function* () {
            const { response: opened } = yield* deliver(initialize, undefined);
            const header = opened.headers[SESSION_HEADER];
            const reopened = typeof header === "string" ? header : undefined;
            const { response } = yield* deliver(INITIALIZED, reopened);
            return succeeded(opened) && succeeded(response) ? reopened : undefined;
          }),
        );
        if (next) {
          yield* setSession(next, true);
        }
        // An edit may have been what restarted it.
        yield* write({ method: "notifications/tools/list_changed" });
      }).pipe(Effect.catchTag("T3Code.RelayError", () => Effect.void)),
    );

  /** Passes a reply on, a message on each line, whether it came as JSON or as events. */
  const reply = (response: http.IncomingMessage) =>
    NodeStream.fromReadable<Uint8Array, RelayError>({
      evaluate: () => response,
      onError: (cause) => new RelayError({ message: LOST, cause }),
    }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) => {
        const json = line.replace(/^data: /, "");
        return /^[{[]/.test(json)
          ? Effect.sync(() => {
              process.stdout.write(`${json}\n`);
            })
          : Effect.void;
      }),
    );

  const handleResponse = Effect.fnUntraced(function* (
    message: Message,
    response: http.IncomingMessage,
  ) {
    const status = response.statusCode ?? 500;
    if (status < 400) return yield* reply(response);
    if (status >= 500 && message.method === "tools/call") {
      return yield* new RelayError({ message: LOST });
    }
    return yield* new RelayError({ message: `The app refused the message (${status})` });
  });

  const handle = Effect.fnUntraced(function* (message: Message) {
    const execute = Effect.gen(function* () {
      if (message.method === "initialize") {
        yield* Ref.set(initializeRef, message);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { response } = yield* start(message);
            yield* handleResponse(message, response);
          }),
        );
        return;
      }

      const initialSession = (yield* Ref.get(sessionRef)).id;
      const needsRenewal = yield* Effect.scoped(
        Effect.gen(function* () {
          const { response, used } = yield* deliver(message, initialSession);
          // It didn't run the message, because it doesn't know the session.
          if (response.statusCode === 404 && used !== undefined) return used;
          yield* handleResponse(message, response);
          return undefined;
        }),
      );
      if (needsRenewal !== undefined) {
        yield* renew(needsRenewal);
        const renewedSession = (yield* Ref.get(sessionRef)).id;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { response } = yield* deliver(message, renewedSession);
            yield* handleResponse(message, response);
          }),
        );
      }
    });

    yield* execute.pipe(
      Effect.catchTag("T3Code.RelayError", (error) => {
        if (message.id === undefined || !message.method) return Effect.void;
        return write({ id: message.id, error: { code: -32000, message: error.message } });
      }),
    );
  });

  const openedRef = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(undefined);

  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        if (line.trim().length === 0) return;
        const parsed = decodeMessage(line);
        if (Option.isNone(parsed)) return;
        const message = parsed.value;
        const gate = yield* Ref.get(openedRef);
        // Calls run side by side, but none before the session is open.
        const fiber = yield* FiberSet.run(
          pending,
          (gate ? Fiber.await(gate).pipe(Effect.asVoid) : Effect.void).pipe(
            Effect.andThen(handle(message)),
          ),
        );
        if (message.method === "initialize" || message.method === "notifications/initialized") {
          yield* Ref.set(openedRef, fiber);
        }
      }),
    ),
  );

  // Drain every in-flight request before exiting on stdin EOF.
  yield* FiberSet.awaitEmpty(pending);
}).pipe(Effect.scoped);

main.pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("Relay stopped", cause),
  ),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
