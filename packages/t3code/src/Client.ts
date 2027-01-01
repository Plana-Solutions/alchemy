import * as crypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { isHttpClientError } from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { connect, programConnection, type ShellThread } from "./internal/Connection.ts";
import { toWorkspaceStrategy, type WorkspacePolicy } from "./Workspace.ts";

/** Which agent and model a chat uses, by T3 Code's own ids. */
export interface Model {
  /** The provider's id in T3 Code's settings, such as `claudeAgent` or `codex`. */
  readonly instanceId: string;
  /** The model slug within that provider, such as `claude-sonnet-4-6`. */
  readonly model: string;
}

/** A model one of T3 Code's agents can run now. */
export interface AvailableModel extends Model {
  /** The model's name for people. */
  readonly name: string;
  /** The agent that runs it, as T3 Code's settings name it. */
  readonly provider: string;
  /** Whether it is the one its agent starts with. */
  readonly isDefault: boolean;
}

/**
 * How much an agent may do without asking. T3 Code's own default is
 * `full-access`.
 */
export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface ServerProject {
  /** T3 Code's stable project identifier. */
  readonly id: string;
  /** Display name of the project. */
  readonly title: string;
  /** The project's folder on the machine T3 Code runs on. */
  readonly path: string;
  /** The project's configured default model, or `null` when unset. */
  readonly defaultModel: Model | null;
}

export interface ServerThread {
  /** T3 Code's stable thread identifier. */
  readonly id: string;
  /** Identifier of the {@link ServerProject} owning this thread. */
  readonly projectId: string;
  /** Current thread title. */
  readonly title: string;
  /** Provider instance and model selected for this thread. */
  readonly model: Model;
  /**
   * - `working` while its agent works or is about to, or waits for subagents or
   *   commands it started.
   * - `needs-input` while it waits for a person: to allow something, to answer
   *   a question or to do something the agent can't. What its subagents wait for
   *   counts too.
   */
  readonly status: "idle" | "working" | "needs-input" | "failed";
  /** When its agent finished, also after a stop or a failure. `null` while it is `working`. */
  readonly finishedAt: string | null;
  /** What went wrong, when the status is `failed`. */
  readonly error: string | null;
  /** ISO-8601 timestamp when the thread was created. */
  readonly createdAt: string;
  /** ISO-8601 timestamp of the latest update to the thread. */
  readonly updatedAt: string;
}

export interface ServerMessage {
  /** T3 Code's stable message identifier. */
  readonly id: string;
  /** Sender role of the message. */
  readonly role: "user" | "assistant";
  /** Plain-text content of the message. */
  readonly text: string;
  /** Whether the agent is still writing it. */
  readonly streaming: boolean;
  /** ISO-8601 timestamp when the message was last updated. */
  readonly updatedAt: string;
}

export interface ThreadChange {
  readonly thread: ServerThread;
  /**
   * The chat as this stream last reported it, or `undefined` the first time. That
   * includes every existing chat when the stream starts, and one back from the archive.
   */
  readonly previous: ServerThread | undefined;
}

export interface StartThread {
  /** Defaults to the project root on the connected server. */
  readonly workspace?: Exclude<WorkspacePolicy, { type: "remote" }>;
  /** Identifier of the project in which to create the thread. */
  readonly projectId: string;
  /** The first message to the agent. */
  readonly prompt: string;
  /** @default the start of the prompt, until T3 Code writes a better one */
  readonly title?: string;
  /**
   * @default the project's own, or that of its most recent chat, or the first
   * default among the {@link Client} `models`
   */
  readonly model?: Model;
  /** @default "approval-required" */
  readonly runtimeMode?: RuntimeMode;
}

/** T3 Code refused a request, or couldn't be reached. */
export class ClientError extends Schema.TaggedError<ClientError>()("T3Code.ClientError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * The projects and chats of the T3 Code an app's server program runs beside.
 * Take it while the program starts, but call it from a request handler or
 * `ServerHost.run`. A deploy also evaluates the program, with no T3 Code running.
 *
 * ```typescript
 * const t3 = yield* T3Code.Client;
 * const [project] = yield* t3.projects;
 * const threadId = yield* t3.startThread({
 *   projectId: project.id,
 *   prompt: "Summarize yesterday's commits",
 * });
 * ```
 */
export class Client extends Context.Service<
  Client,
  {
    /** The projects, without archived ones. */
    readonly projects: Effect.Effect<ReadonlyArray<ServerProject>, ClientError>;
    /** The chats, without archived ones and those agents started for themselves. */
    readonly threads: Effect.Effect<ReadonlyArray<ServerThread>, ClientError>;
    /** The models of every agent that is installed and turned on. */
    readonly models: Effect.Effect<ReadonlyArray<AvailableModel>, ClientError>;
    /** Starts a chat in the project's folder and returns its id. */
    readonly startThread: (options: StartThread) => Effect.Effect<string, ClientError>;
    /** Sends a message to a chat. While its agent works, the message waits its turn. */
    readonly sendMessage: (threadId: string, text: string) => Effect.Effect<void, ClientError>;
    /**
     * The end of a chat, oldest message first: about its last ten turns. What an
     * agent sends in passing while it works is left out, so once a chat is idle
     * the last `assistant` message is the answer.
     */
    readonly messages: (
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<ServerMessage>, ClientError>;
    /**
     * Every chat in `threads` as it is now, then each change to one. A new
     * `updatedAt` alone doesn't count, because it moves all the time while an
     * agent works. Lost connections are made again, and a change that happened
     * meanwhile follows. A chat that is archived or deleted is not reported.
     */
    readonly threadChanges: Stream.Stream<ThreadChange, ClientError>;
    /**
     * Waits until a chat is no longer `working` and returns it. It has no time
     * limit of its own, so add an `Effect.timeout` if the agent may take too long.
     */
    readonly waitForThread: (threadId: string) => Effect.Effect<ServerThread, ClientError>;
    /**
     * Asks the agent of a chat to stop, which can take a moment. Messages that
     * wait their turn stay in the chat and are not sent.
     */
    readonly stopThread: (threadId: string) => Effect.Effect<void, ClientError>;
  }
>()("T3Code.Client") {}

interface ShellState {
  readonly threads: Map<string, ShellThread>;
  /** Absent until the first full projection on this connection. */
  readonly hiddenParents?: ReadonlySet<string>;
}

interface Projection {
  /** Undefined replaces the whole list. A single id with no threads removes it. */
  readonly changedId: string | undefined;
  readonly threads: ReadonlyArray<ServerThread>;
}

/** Whether T3 lists the chat itself, not only inside the one it belongs to. */
const isListed = ({ archivedAt, deletedAt, lineage }: ShellThread) =>
  !archivedAt &&
  !deletedAt &&
  !lineage.sideChat &&
  !lineage.workflowStep &&
  lineage.relationshipToParent !== "subagent";

/**
 * Whether the chat goes on by itself. A command left running, such as a
 * development server, counts only while the agent waits for it.
 */
const isWorking = ({ activeRunId, status, pendingBackgroundTasks = [] }: ShellThread) =>
  activeRunId !== null ||
  status === "queued" ||
  status === "waiting" ||
  (status !== "failed" &&
    pendingBackgroundTasks.some(
      ({ kind, awaited }) => awaited === true || (kind !== "command" && kind !== "monitor"),
    ));

/**
 * The chats that wait for a person, by the rules of T3's own sidebar. What a
 * chat inside another one waits for shows on the listed chat above it.
 */
const waitingChats = (
  threads: ReadonlyArray<ShellThread>,
  byId: ReadonlyMap<string, ShellThread> = new Map(threads.map((thread) => [thread.id, thread])),
): ReadonlySet<string> => {
  const waiting = new Set<string>();
  // Only a question for the agent stops at a working parent. Walk each
  // ancestor once per rule, even when many children share the same path.
  let agentPaths: Set<string> | undefined;
  let userPaths: Set<string> | undefined;
  for (const thread of threads) {
    const { lineage, pendingRuntimeRequest: request } = thread;
    const isSubagent = lineage.relationshipToParent === "subagent";
    const acts = thread.pendingBackgroundTasks?.some((task) => task.needsUserAction) ?? false;
    const asks =
      request !== null &&
      request.kind !== "auth_refresh" &&
      // A subagent that has stopped no longer waits for its answer.
      (!isSubagent || thread.activeRunId !== null || request.userOnly === true);
    if (!asks && !acts && !thread.pendingGuestMessageCount) continue;
    waiting.add(thread.id);
    if (isListed(thread)) continue;
    // The agent that started a subagent answers its questions while it works.
    const forAgent = isSubagent && !acts && request?.kind === "user_input" && !request.userOnly;
    // An earlier duplicate can have a different parent from the row in byId.
    // Its walk stops if it returns to that id, so don't share its path.
    const seen =
      byId.size !== threads.length && byId.get(thread.id) !== thread
        ? new Set([thread.id])
        : forAgent
          ? (agentPaths ??= new Set<string>())
          : (userPaths ??= new Set<string>());
    let next = byId.get(lineage.parentThreadId ?? "");
    while (next && !(forAgent && next.activeRunId) && !seen.has(next.id)) {
      seen.add(next.id);
      waiting.add(next.id);
      if (isListed(next)) break;
      next = byId.get(next.lineage.parentThreadId ?? "");
    }
  }
  return waiting;
};

const toServerThreads = (
  threads: ReadonlyArray<ShellThread>,
  byId?: ReadonlyMap<string, ShellThread>,
): ReadonlyArray<ServerThread> => {
  const waiting = waitingChats(threads, byId);
  return threads.filter(isListed).map((thread) => {
    const status = waiting.has(thread.id)
      ? "needs-input"
      : isWorking(thread)
        ? "working"
        : thread.status === "failed"
          ? "failed"
          : "idle";
    return {
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      model: thread.modelSelection,
      status,
      // T3 sets it when the turn ends, but the agent may still wait for a subagent.
      finishedAt: status === "working" ? null : (thread.latestRunCompletedAt ?? null),
      error: status === "failed" ? (thread.lastError ?? null) : null,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
  });
};

// Compare every field except updatedAt without copying each chat twice on reconnect.
const isSame = (a: ServerThread, b: ServerThread) =>
  a.id === b.id &&
  a.projectId === b.projectId &&
  a.title === b.title &&
  a.status === b.status &&
  a.finishedAt === b.finishedAt &&
  a.error === b.error &&
  a.createdAt === b.createdAt &&
  a.model.instanceId === b.model.instanceId &&
  a.model.model === b.model.model;

// Revisit isSame when either the public fields or the decoded model grows.
type AssertNever<T extends never> = T;
type _UncomparedChatFields = AssertNever<
  Exclude<
    keyof Omit<ServerThread, "updatedAt">,
    "id" | "projectId" | "title" | "model" | "status" | "finishedAt" | "error" | "createdAt"
  >
>;
type _UncomparedModelFields = AssertNever<Exclude<keyof Model, "instanceId" | "model">>;
type _UncomparedSelectionFields = AssertNever<
  Exclude<keyof ShellThread["modelSelection"], "instanceId" | "model">
>;

const isMessage = Schema.Literals(["user_message", "assistant_message"]);

/** T3 has some thirty kinds of items in a chat, and new releases add more. */
const History = Schema.Struct({
  projection: Schema.Struct({
    visibleTurnItems: Schema.Array(
      Schema.Struct({
        item: Schema.Union([
          Schema.Struct({
            type: isMessage,
            messageId: Schema.String,
            text: Schema.String,
            streaming: Schema.optional(Schema.Boolean),
            /** `async` when the agent sent it in passing, apart from its answer. */
            delivery: Schema.optional(Schema.String),
            updatedAt: Schema.String,
          }),
          Schema.Struct({
            type: Schema.String.check(Schema.makeFilter((type) => !Schema.is(isMessage)(type))),
          }),
        ]),
      }),
    ),
  }),
});

const toError = (cause: { readonly message: string }) =>
  ClientError.make({ message: cause.message, cause });

const noChat = (threadId: string) =>
  ClientError.make({ message: `No chat has the id ${threadId}` });

const makeClient = <E extends { readonly message: string; readonly _tag: string }, R, Failure>(
  connectionEffect: Effect.Effect<Effect.Success<ReturnType<typeof connect<E, never>>>, Failure, R>,
) =>
  Effect.gen(function* () {
    const connection = yield* connectionEffect;
    const shell = Effect.mapError(connection.shell, toError);
    const call = <A, E extends { readonly message: string }>(
      run: Parameters<typeof connection.call<A, E>>[0],
    ) => Effect.mapError(connection.call(run), toError);

    /**
     * Keep the mutable shell private to one connection. Only emit projected values,
     * since several events can arrive together before the next stage runs.
     */
    const connected = Stream.unwrap(
      Effect.map(connection.open, (client) => client["orchestration.subscribeShell"]({})),
    ).pipe(
      Stream.mapAccum(
        (): ShellState => ({ threads: new Map() }),
        (
          state,
          { kind, snapshot, resolvedRepositoryIdentityRoots, location, ...change },
        ): [ShellState, ReadonlyArray<Projection>] => {
          const { threads, hiddenParents } = state;
          if (kind === "snapshot" && snapshot && resolvedRepositoryIdentityRoots === undefined) {
            threads.clear();
            for (const thread of snapshot.threads) threads.set(thread.id, thread);
          } else {
            const id = change.thread?.id ?? change.threadId;
            if (!kind.startsWith("thread.") || id === undefined) return [state, []];
            const before = threads.get(id);
            const after = location === "active" ? change.thread : undefined;
            if (after) threads.set(id, after);
            else threads.delete(id);

            // Waiting propagates up through hidden chats and stops at the first
            // listed one. Only an independent listed chat can change in isolation.
            if (
              hiddenParents &&
              !hiddenParents.has(id) &&
              (!before || isListed(before)) &&
              (!after || isListed(after))
            ) {
              const listed = after ? toServerThreads([after], threads) : [];
              return [state, [{ changedId: id, threads: listed }]];
            }
          }

          const all = [...threads.values()];
          const parents = new Set<string>();
          for (const thread of all) {
            if (!isListed(thread)) parents.add(thread.lineage.parentThreadId ?? "");
          }
          return [
            { threads, hiddenParents: parents },
            [{ changedId: undefined, threads: toServerThreads(all, threads) }],
          ];
        },
      ),
      Stream.concat(
        Stream.fail({ _tag: "Closed" as const, message: "T3 Code closed the connection" }),
      ),
    );

    /**
     * T3 closes a connection when its token runs out, so losing one is normal.
     * The next one starts with every chat again. What T3 refuses, it would
     * refuse again, except an old token that the launcher is about to renew.
     */
    const listed = connected.pipe(
      Stream.retry(($) =>
        $(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("5 seconds")])).pipe(
          Schedule.while(({ input: error }) => {
            if (!isHttpClientError(error)) {
              return error._tag === "Closed" || error._tag === "RpcClientError";
            }
            const status = error.response?.status ?? 503;
            return status === 401 || status >= 500;
          }),
        ),
      ),
      Stream.mapError(toError),
    );

    const models = Effect.map(
      call((client) => client["server.getConfig"]({})),
      ({ providers }) =>
        providers
          .filter(({ enabled, installed, status }) => enabled && installed && status === "ready")
          .flatMap(({ instanceId, displayName, models }) =>
            models.map(({ slug, name, isDefault }, index) => ({
              instanceId,
              model: slug,
              name,
              provider: displayName ?? instanceId,
              isDefault: isDefault ?? (index === 0 && !models.some((model) => model.isDefault)),
            })),
          ),
    );

    return {
      models,
      projects: Effect.map(shell, ({ projects }) =>
        projects
          .filter(({ archivedAt }) => !archivedAt)
          .map(({ id, title, workspaceRoot, defaultModelSelection }) => ({
            id,
            title,
            path: workspaceRoot,
            defaultModel: defaultModelSelection,
          })),
      ),
      threads: Effect.map(shell, ({ threads }) => toServerThreads(threads)),
      startThread: Effect.fnUntraced(function* ({
        projectId,
        prompt,
        title,
        model,
        runtimeMode,
        workspace,
      }) {
        const workspaceStrategy = toWorkspaceStrategy(workspace ?? { type: "local" });
        if (!workspaceStrategy) {
          return yield* ClientError.make({
            message: "Connect to the remote environment before launching a thread there.",
          });
        }
        let modelSelection = model;
        if (modelSelection == null) {
          const { projects, threads } = yield* shell;
          modelSelection =
            projects.find(({ id }) => id === projectId)?.defaultModelSelection ??
            threads
              .filter((thread) => isListed(thread) && thread.projectId === projectId)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.modelSelection ??
            (yield* models).find(({ isDefault }) => isDefault);
        }
        if (!modelSelection) {
          return yield* ClientError.make({
            message:
              "T3 Code has no agent that is ready to work. Set one up in Settings, under Providers.",
          });
        }
        const { threadId } = yield* call((client, commandId) =>
          client["orchestration.launchThread"]({
            commandId,
            projectId,
            title: title ?? prompt.trim().slice(0, 80),
            generateTitle: title === undefined,
            modelSelection: {
              instanceId: modelSelection.instanceId,
              model: modelSelection.model,
            },
            runtimeMode: runtimeMode ?? "approval-required",
            interactionMode: "default",
            workspaceStrategy,
            initialMessage: { text: prompt, attachments: [] },
          }),
        );
        return threadId;
      }),
      sendMessage: Effect.fnUntraced(function* (threadId, text) {
        const thread = (yield* shell).threads.find(({ id }) => id === threadId);
        if (!thread) return yield* noChat(threadId);
        const messageId = yield* Effect.sync(() => crypto.randomUUID());
        yield* call((client, commandId) =>
          client["orchestration.dispatchCommand"]({
            type: "message.dispatch",
            // What T3 assumes for the first message of `startThread`.
            createdBy: "user",
            creationSource: "web",
            commandId,
            threadId,
            messageId,
            text,
            attachments: [],
            dispatchMode: {
              type: thread.activeRunId ? "queue_after_active" : "start_immediately",
            },
          }),
        );
      }),
      messages: (threadId) =>
        connection
          .request(
            HttpClientRequest.get(
              // Only visible messages are read. Omit duplicate rows and shorten non-message details.
              `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded?compactTurnItems=1&compactItemBodies=1`,
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(History)),
            Effect.scoped,
            Effect.mapError(toError),
            Effect.map(({ projection }) =>
              projection.visibleTurnItems.flatMap(({ item }) =>
                "messageId" in item && item.delivery !== "async"
                  ? [
                      {
                        id: item.messageId,
                        role: item.type === "user_message" ? "user" : "assistant",
                        text: item.text,
                        streaming: item.streaming ?? false,
                        updatedAt: item.updatedAt,
                      } as const,
                    ]
                  : [],
              ),
            ),
          ),
      threadChanges: listed.pipe(
        // Outside what is retried, or every new connection would announce every chat.
        Stream.mapAccum(
          () => new Map<string, ServerThread>(),
          (known, { changedId, threads }) => {
            const next = changedId === undefined ? new Map<string, ServerThread>() : known;
            if (changedId !== undefined && threads.length === 0) next.delete(changedId);
            const changes: ThreadChange[] = [];
            for (const thread of threads) {
              const previous = known.get(thread.id);
              // Keep even timestamp-only changes for the next visible change.
              next.set(thread.id, thread);
              if (!previous || !isSame(previous, thread)) changes.push({ thread, previous });
            }
            return [next, changes];
          },
        ),
      ),
      // On a connection of its own, whose first chats are never older than this call.
      waitForThread: (threadId) =>
        listed.pipe(
          Stream.filter(({ changedId }) => changedId === undefined || changedId === threadId),
          Stream.mapEffect(({ threads }) => {
            const thread = threads.find(({ id }) => id === threadId);
            return thread ? Effect.succeed(thread) : Effect.fail(noChat(threadId));
          }),
          Stream.filter(({ status }) => status !== "working"),
          Stream.runHead,
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  ClientError.make({
                    message: `Connection closed before chat ${threadId} finished`,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
      stopThread: (threadId) =>
        call((client, commandId) =>
          client["orchestration.dispatchCommand"]({ type: "thread.stop", commandId, threadId }),
        ),
    } satisfies Client["Service"];
  });

/** Connects to the T3 Code the launcher started this program beside. */
export const ClientLive = Layer.effect(Client, makeClient(programConnection));

/** Use a trusted T3 server, refreshing its session token on each connection. */
export const remoteClient = (origin: string, token: Effect.Effect<string, ClientError>) =>
  makeClient(connect(origin, token));

const planned = ClientError.make({ message: "T3Code.Client only works while the app runs" });

/** The client while a deploy evaluates the program, when no T3 Code is running. */
export const clientStub = Layer.succeed(Client, {
  projects: Effect.fail(planned),
  threads: Effect.fail(planned),
  models: Effect.fail(planned),
  startThread: () => Effect.fail(planned),
  sendMessage: () => Effect.fail(planned),
  messages: () => Effect.fail(planned),
  threadChanges: Stream.fail(planned),
  waitForThread: () => Effect.fail(planned),
  stopThread: () => Effect.fail(planned),
});
