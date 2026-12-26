import { Credentials } from "@distilled.cloud/braintrust/Credentials";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { braintrustTraceArgs, type BraintrustSession } from "./internal/args.ts";

export type { BraintrustSession };

export class TraceImportError extends Data.TaggedError("BraintrustTraceImportError")<{
  readonly phase: "start" | "delivery" | "summary";
}> {}

export interface ImportSummary {
  readonly root_span_id: string;
  readonly span_count: number;
}
export interface Attachment {
  readonly running: Effect.Effect<boolean>;
  readonly finish: Effect.Effect<ImportSummary, TraceImportError>;
}

/** One attached bt process per session. Closing the scope flushes pending spans. */
export class AgentRuntime extends Context.Service<
  AgentRuntime,
  {
    readonly attach: (
      session: BraintrustSession,
    ) => Effect.Effect<Attachment, TraceImportError, Scope.Scope>;
  }
>()("Braintrust/AgentRuntime") {}

export interface RuntimeOptions {
  readonly binary: string;
  readonly home: string;
  readonly projectId: string;
  readonly orgName: string;
  readonly plugin: string;
}

/** Run bt with an isolated home and an explicitly provided trace credential. */
export const layer = (options: RuntimeOptions) =>
  Layer.effect(
    AgentRuntime,
    Effect.gen(function* () {
      const credentials = yield* Credentials;
      return AgentRuntime.of({
        attach: Effect.fnUntraced(function* (session) {
          const { apiKey, apiBaseUrl } = yield* credentials;
          const child = yield* Effect.acquireRelease(
            Effect.try({
              try: () =>
                Bun.spawn(
                  [options.binary, ...braintrustTraceArgs(session, { ...options, attach: true })],
                  {
                    cwd: options.home,
                    env: {
                      HOME: options.home,
                      PATH: "/usr/bin:/bin",
                      BRAINTRUST_API_KEY: Redacted.value(apiKey),
                      BRAINTRUST_ORG_NAME: options.orgName,
                      BRAINTRUST_API_URL: apiBaseUrl,
                    },
                    stdin: "ignore",
                    stdout: "pipe",
                    stderr: "ignore",
                  },
                ),
              catch: () => new TraceImportError({ phase: "start" }),
            }),
            (process) => Effect.promise(() => stop(process)),
          );
          const output = new Response(child.stdout).text();
          const finish = Effect.gen(function* () {
            yield* Effect.promise(() => stop(child));
            if (child.exitCode !== 0) return yield* new TraceImportError({ phase: "delivery" });
            return yield* Effect.tryPromise({
              try: async () => {
                const result = JSON.parse(await output).summaries?.find(
                  (row: { session_id: string }) => row.session_id === session.id,
                );
                if (
                  !result?.finalized ||
                  result.destination?.project_id !== options.projectId ||
                  !Number.isSafeInteger(result.span_count) ||
                  result.span_count < 1 ||
                  typeof result.root_span_id !== "string" ||
                  !result.root_span_id
                )
                  throw Error();
                return {
                  root_span_id: result.root_span_id as string,
                  span_count: result.span_count as number,
                };
              },
              catch: () => new TraceImportError({ phase: "summary" }),
            });
          });
          return {
            running: Effect.sync(() => child.exitCode === null && child.signalCode === null),
            finish,
          };
        }),
      });
    }),
  );
async function stop(child: Bun.Subprocess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGINT");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60000);
  try {
    await child.exited;
  } finally {
    clearTimeout(timeout);
  }
}
